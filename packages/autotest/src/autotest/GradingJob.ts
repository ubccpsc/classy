import Config, { ConfigKey } from "@common/Config";
import { GitRepository } from "@common/commands/GitRepository";
import Log from "@common/Log";
import { AutoTestResult } from "@common/types/AutoTestTypes";
import { ContainerInput, ContainerState } from "@common/types/ContainerTypes";
import Util from "@common/Util";
import { execFile } from "child_process";
import * as crypto from "crypto";
import * as Docker from "dockerode";
import * as fs from "fs-extra";
import { Writable } from "stream";
import { promisify } from "util";
import { GitHubUrls } from "../github/GitHubUrls";

// execFile is callback-only; this is the await-able form of it. execFile, not exec: the program
// gets its arguments as they are, with no shell to read anything in them as a command.
const execFileAsync = promisify(execFile);

export class GradingJob {
	public readonly record: AutoTestResult;
	public readonly input: ContainerInput;
	public readonly path: string;
	public readonly id: string;
	/** id, plus the ref when there is one; the on-disk run directory. See the constructor. */
	public readonly dirName: string;

	/**
	 * What a commit SHA or a deliverable id must look like to be used as part
	 * of a directory name.
	 *
	 * NOTE: deliberately looser than "40 hex characters". But values become a path
	 * under runs/ and are passed to a shell command in prepare(). Cannot contain
	 * separators, no whitespace, no shell metacharacters, and not a leading dot or dash.
	 */
	private static readonly SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

	private static requireSafeSegment(value: unknown, what: string): void {
		if (typeof value !== "string" || GradingJob.SAFE_SEGMENT.test(value) === false) {
			throw new Error("GradingJob::<init> - invalid " + what + ": " + JSON.stringify(String(value).substring(0, 80)));
		}
	}

	// What one grading run may use. A container already gets one core and a time limit (see run());
	// these bound the rest, so that one submission cannot exhaust the host, which also runs the
	// portal and the database. Fixed for every deliverable for now.
	/** Max Memory, including swap.
	 * #GB * MB * KB * B
	 * */
	public static readonly MAX_MEMORY_BYTES = 2 * 1024 * 1024 * 1024;
	/** Processes and threads (a JVM starts dozens of threads on its own). */
	public static readonly MAX_PIDS = 512;
	/** How much of the container's stdout and stderr is kept in staff/stdio.txt.
	 * #MB * KB * B */
	public static readonly MAX_STDIO_BYTES = 10 * 1024 * 1024;
	/** The files a run may leave in its output directory; a run that leaves more is refused.
	 * #MB * KB * B */
	public static readonly MAX_OUTPUT_BYTES = 100 * 1024 * 1024;

	/**
	 * A file that keeps the first `limit` bytes written to it and drops the rest, saying so once.
	 * What is dropped is still consumed, so the writer (a container's output) is never held up.
	 */
	public static cappedFile(path: string, limit: number): Writable {
		const file = fs.createWriteStream(path);
		let kept = 0;
		let truncated = false;
		return new Writable({
			write(chunk: Buffer, _encoding, done) {
				const room = limit - kept;
				if (chunk.length <= room) {
					kept += chunk.length;
					file.write(chunk, () => done());
				} else if (truncated === false) {
					truncated = true;
					kept = limit;
					file.write(chunk.subarray(0, room));
					file.write("\n[output truncated after the first " + limit + " bytes]\n", () => done());
				} else {
					done();
				}
			},
			final(done) {
				file.end(done);
			},
		});
	}

	/** The total size of the files under a directory, not following links. */
	private static async sizeOf(dir: string): Promise<number> {
		let total = 0;
		for (const name of await fs.readdir(dir)) {
			const stats = await fs.lstat(dir + "/" + name);
			total += stats.isDirectory() ? await GradingJob.sizeOf(dir + "/" + name) : stats.size;
		}
		return total;
	}

	public constructor(containerInput: ContainerInput) {
		this.input = containerInput;
		GradingJob.requireSafeSegment(this.input?.target?.commitSHA, "commit SHA");
		// NOTE: an absent deliverable id is tolerated.
		// If one is present it has to be a plain identifier.
		if (typeof this.input.target.delivId !== "undefined" && this.input.target.delivId !== null) {
			GradingJob.requireSafeSegment(this.input.target.delivId, "deliverable id");
		}
		this.id = this.input.target.commitSHA + "-" + this.input.target.delivId;
		// NOTE: the run directory is keyed on the ref as well as the id, but the id is NOT.
		// The queue admits one job per (commit, deliv, ref), so the same SHA pushed to two refs
		// yields two concurrent jobs, which must not share a directory (each would delete the
		// other's report). The id is left alone deliberately: it is the container's EXEC_ID and
		// the record's graderTaskId, and graders may parse it.
		this.dirName = this.id + GradingJob.refSuffix(this.input.target.ref);
		this.path = Config.getInstance().getProp(ConfigKey.persistDir) + "/runs/" + this.dirName;

		// Populate record with default values in case the commit fails
		// spectacularly, or is timed out by Docker itself
		this.record = {
			delivId: this.input.target.delivId,
			repoId: this.input.target.repoId,
			commitURL: this.input.target.commitURL,
			commitSHA: this.input.target.commitSHA,
			input: this.input,
			output: {
				timestamp: Date.now(),
				report: {
					scoreOverall: 0,
					scoreCover: null,
					scoreTest: null,
					feedback: "Unable to grade commit; please make another commit and try again.",
					passNames: [],
					skipNames: [],
					failNames: [],
					errorNames: [],
					result: ContainerState.FAIL,
					attachments: [],
					custom: {},
				},
				postbackOnComplete: true,
				custom: {},
				state: ContainerState.FAIL,
				graderTaskId: this.id,
			},
		};
	}

	/**
	 * A filesystem-safe, collision-free suffix for a ref.
	 *
	 * Refs arrive as "refs/heads/<branch>" and the branch half is student-controlled, so this
	 * cannot be used as a path segment directly: slashes would nest (or escape) the run
	 * directory, and a long branch name would blow the path length. The readable part is
	 * sanitized and truncated for debugging; the hash is what actually guarantees two different
	 * refs get two different directories, since sanitizing alone would collide "a/b" with "a_b".
	 *
	 * Returns "" when there is no ref (ContainerInput.target.ref is optional -- comment-triggered
	 * jobs have none), which preserves the previous directory name for those.
	 */
	private static refSuffix(ref: string | undefined): string {
		if (typeof ref !== "string" || ref.length === 0) {
			return "";
		}
		const readable = ref.replace(/[^A-Za-z0-9._-]/g, "_").substring(0, 24);
		const digest = crypto.createHash("sha1").update(ref).digest("hex").substring(0, 8);
		return "-" + readable + "-" + digest;
	}

	public async prepare(): Promise<void> {
		try {
			Log.trace("GradingJob::prepare() - start: " + this.id);

			// NOTE: confirmed before anything touches the disk or the network.
			if (GitHubUrls.isCloneUrl(this.input.target.cloneURL) === false) {
				throw new Error("clone URL is not on the configured GitHub host: " + String(this.input.target.cloneURL).substring(0, 120));
			}

			await fs.emptyDir(this.path);
			await Promise.all([fs.mkdirp(this.path + "/staff"), fs.mkdirp(this.path + "/student"), fs.mkdirp(this.path + "/admin")]);
			const repo = new GitRepository(this.path + "/assn");
			const token = Config.getInstance().getProp(ConfigKey.githubBotToken).replace("token ", "");
			const url = this.input.target.cloneURL.replace("://", `://${token}@`);
			await repo.clone(url);
			// git saves the clone URL, token included, in .git/config, and this directory is mounted
			// into the grading container where student code runs; the token was only for the clone
			await repo.setOriginUrl(this.input.target.cloneURL);
			await repo.checkout(this.input.target.commitSHA);

			// Change the permissions so that the grading container can read the files.
			const user = Config.getInstance().getProp(ConfigKey.dockerUid);
			try {
				await execFileAsync("chown", ["-R", String(user), this.path]);
			} catch (error) {
				Log.error("GradingJob::prepare() - Failed to change owner. " + error);
				throw error;
			}
		} catch (err) {
			const msg = "GradingJob::prepare() - ERROR: " + err.message;
			Log.error(msg);
			throw Error(msg);
		}
		Log.trace("GradingJob::prepare() - done: " + this.id);
	}

	public async run(docker: Docker): Promise<AutoTestResult> {
		Log.info("GradingJob::run() - start; repo: " + this?.input?.target?.repoId + "; id: " + this.id);
		// must match this.path's directory, or the bind mounts below point at the wrong run
		const hostDir = Config.getInstance().getProp(ConfigKey.hostDir) + "/runs/" + this.dirName;

		const container = await docker.createContainer({
			User: Config.getInstance().getProp(ConfigKey.dockerUid),
			Image: this.input.containerConfig.dockerImage,
			Env: [`ASSIGNMENT=${this.input.target.delivId}`, `EXEC_ID=${this.id}`, `INPUT=${JSON.stringify(this.input)}`],
			HostConfig: {
				AutoRemove: true,
				Binds: [`${hostDir}/assn:/assn`, `${hostDir}:/output`],
				ExtraHosts: [Config.getInstance().getProp(ConfigKey.hostsAllow)],
				NetworkMode: "grading_net",
				Memory: GradingJob.MAX_MEMORY_BYTES,
				MemorySwap: GradingJob.MAX_MEMORY_BYTES, // the total of memory and swap, so: no swap on top
				PidsLimit: GradingJob.MAX_PIDS,
			},
		});
		Log.trace("GradingJob::run() - created: " + this.id);
		const JOB_CORES = 1000000000; // 1 core
		await container.update({ NanoCpus: JOB_CORES }); // restrict each job to JOB_CORES cores (for more reliable scaling)
		Log.trace("GradingJob::run() - updated: " + this.id);
		const maxExecTime = this.input.containerConfig.maxExecTime;

		const stdio = GradingJob.cappedFile(this.path + "/staff/stdio.txt", GradingJob.MAX_STDIO_BYTES);
		const stream = await container.attach({ stream: true, stdout: true, stderr: true });
		container.modem.demuxStream(stream, stdio, stdio);

		const exitCode = await GradingJob.runContainer(container, maxExecTime);
		Log.trace("GradingJob::run() - container complete: " + this.id + "; exit code: " + exitCode);

		// NOTE: at this point, out just contains default values
		const out = this.record.output;
		out.timestamp = Date.now(); // update TS to when job actually finished

		// The clone is not output (and is removed below); everything else the container left is.
		let outputBytes = 0;
		for (const dir of ["staff", "student", "admin"]) {
			if ((await fs.pathExists(this.path + "/" + dir)) === true) {
				outputBytes += await GradingJob.sizeOf(this.path + "/" + dir);
			}
		}
		const tooMuchOutput = outputBytes > GradingJob.MAX_OUTPUT_BYTES;
		if (tooMuchOutput === true) {
			// nothing the run wrote is kept or believed, its report included; only the container's
			// log stays, which is already capped, so staff can see what happened
			Log.warn("GradingJob::run() - too much output; id: " + this.id + "; bytes: " + outputBytes);
			await Promise.all([fs.emptyDir(this.path + "/student"), fs.emptyDir(this.path + "/admin")]);
			for (const name of await fs.readdir(this.path + "/staff")) {
				if (name !== "stdio.txt") {
					await fs.remove(this.path + "/staff/" + name);
				}
			}
		}

		let reportRead = false;
		try {
			const REPORT_PATH = this.path + "/staff/report.json";
			const reportExists = await fs.pathExists(REPORT_PATH);
			if (reportExists === true) {
				out.report = await fs.readJson(REPORT_PATH);
				reportRead = true;
			}
		} catch (err) {
			Log.warn("GradingJob::run() - Problem reading report: " + err.message);
		}

		if (tooMuchOutput === true) {
			const limitMB = GradingJob.MAX_OUTPUT_BYTES / (1024 * 1024);
			out.report.feedback =
				"Grading **`#" +
				this.input.target.delivId +
				"`** produced too much output (more than " +
				limitMB +
				" MB of files), so it was not graded.";
			out.report.result = ContainerState.FAIL;

			out.state = ContainerState.FAIL;
			out.postbackOnComplete = true; // always say why there is no grade
		} else if (exitCode === -10) {
			const msg = "Container failed for `" + this.input.target.delivId + "`.";
			out.report.feedback = msg;
			out.report.result = ContainerState.FAIL;

			out.state = ContainerState.FAIL;
			out.postbackOnComplete = true; // always send fail feedback
		} else if (exitCode === -1) {
			let msg = "Container did not complete for **`#" + this.input.target.delivId + "`** in the allotted time. ";
			msg += "This likely means that _our_ tests exposed a slow or non-terminating path in _your_ implementation. ";
			msg += "You should augment your tests; a comprehensive local suite will uncover the problem.";

			out.report.feedback = msg;
			out.report.result = ContainerState.TIMEOUT;

			out.state = ContainerState.TIMEOUT;
			out.postbackOnComplete = true; // always send timeout feedback
		} else if (reportRead === false) {
			Log.warn(
				"GradingJob::run() - No grading report for repo: " +
					this.input.target.repoId +
					"; delivId: " +
					this.input.target.delivId +
					"; SHA: " +
					Util.shaHuman(this.input.target.commitSHA)
			);
			out.report.feedback = "Failed to read grade report for **`#" + this.input.target.delivId + "`**. Make a new commit and try again.";
			out.report.result = ContainerState.NO_REPORT;
			out.state = ContainerState.NO_REPORT;
		} else {
			// handle SUCCESS cases last

			// Always postback feedback if the container does not
			// exit with a 0 code; makes it easy for a container
			// to provide 'free' feedback for many exit codes
			out.postbackOnComplete = exitCode !== 0;

			// NOTE: this just means the GradingJob exited successfully,
			// not that the execution within the container was a success
			out.state = ContainerState.SUCCESS;
		}

		try {
			// NOTE: this might not happen if docker was restarted while the job was running
			await fs.removeSync(this.path + "/assn");
		} catch (err) {
			// do not want to fail for this; report and continue
			Log.warn("GradingJob::run() - Problem removing /assn: " + err.message);
		}

		// report extra details about non-successful jobs
		if (out.state !== ContainerState.SUCCESS || (reportRead === true && out.report.result !== ContainerState.SUCCESS)) {
			const msg =
				"GradingJob::run() - after; repo: " +
				this.input.target.repoId +
				"; delivId: " +
				this.input.target.delivId +
				"; sha: " +
				Util.shaHuman(this.input.target.commitSHA) +
				"; exitCode: " +
				exitCode +
				"; cState: " +
				out.state;
			if (reportRead === true) {
				// only makes sense if there was a report to read
				Log.info(msg + "; rState: " + out.report.result);
			} else {
				Log.info(msg + "; reportRead: " + reportRead);
			}
		}

		Log.info("GradingJob::run() - done: " + this.id + "; code: " + exitCode);
		return this.record;
	}

	/** Seconds a grading container may run when the deliverable does not say, or says something unusable. */
	public static readonly DEFAULT_MAX_EXEC_TIME = 300;

	/**
	 * The timeout runContainer will actually use for a configured maxExecTime.
	 * Positive finite numbers pass through; anything else falls back to DEFAULT_MAX_EXEC_TIME.
	 */
	public static clampMaxExecTime(maxExecTime: unknown): number {
		if (typeof maxExecTime === "number" && Number.isFinite(maxExecTime) === true && maxExecTime > 0) {
			return maxExecTime;
		}
		Log.warn("GradingJob::clampMaxExecTime( " + String(maxExecTime) + " ) - unusable; using " + GradingJob.DEFAULT_MAX_EXEC_TIME + "s");
		return GradingJob.DEFAULT_MAX_EXEC_TIME;
	}

	public static async runContainer(container: Docker.Container, maxExecTime: number): Promise<number> {
		let result: any;
		let timer: any;
		let timedOut: boolean = false;

		await container.start();

		// NOTE: this timer is the only thing that stops a hung container, and maxExecTime arrives from
		// the deliverable form. A 0, a negative, or a NaN used to skip the timer entirely; a job whose
		// container never exited then held its slot until the process restarted -- and was re-queued
		// on restart. Clamp rather than trust (DeliverablesController also rejects these on save).
		const effectiveMaxExecTime = GradingJob.clampMaxExecTime(maxExecTime);
		// Set a timer to kill the container if it does not finish in the allotted time
		timer = setTimeout(async () => {
			timedOut = true;
			await container.stop();
		}, effectiveMaxExecTime * 1000);

		try {
			result = await container.wait();
		} catch (err) {
			throw err;
		} finally {
			clearTimeout(timer);
		}

		return timedOut ? -1 : result.StatusCode;
	}
}
