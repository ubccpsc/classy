import { GradingJob } from "@autotest/autotest/GradingJob";
import AutoTestRouteHandler from "@autotest/server/AutoTestRouteHandler";
import Config, { ConfigKey } from "@common/Config";
import { TestHarness } from "@common/TestHarness";
import { ContainerInput, ContainerState, GradeReport } from "@common/types/ContainerTypes";
import { expect } from "chai";
import { execFileSync } from "child_process";
import * as Docker from "dockerode";
import * as fs from "fs-extra";
import * as http from "http";
import { TestData } from "./TestData";

class ContainerMock extends Docker.Container {
	public timer: any;
	public waitTime: number = 0;
	private resolveWait: any;
	// private isRunning: boolean = false;
	// private isWaiting: boolean = false;

	public start(options?: {}): Promise<any> {
		return null;
	}

	public stop(options?: {}): Promise<any> {
		clearTimeout(this.timer);
		this.resolveWait({ StatusCode: 0 });
		return Promise.resolve({ StatusCode: 0 });
	}

	public wait(): Promise<any> {
		return new Promise<any>((resolve) => {
			if (this.waitTime <= 0) {
				resolve({ StatusCode: 0 });
			} else {
				this.resolveWait = resolve;
				this.timer = setTimeout(() => {
					resolve({ StatusCode: 0 });
				}, this.waitTime * 1000);
			}
		});
	}
}

describe("GradingJob", function () {
	const containerMaxExecTime = 0.1; // seconds

	describe("#clampMaxExecTime", function () {
		// Regression: runContainer used to arm its kill timer only `if (maxExecTime > 0)`, so a 0,
		// negative, or NaN from the deliverable form meant a hung container held its slot forever.
		it("Should pass a positive timeout through unchanged.", function () {
			expect(GradingJob.clampMaxExecTime(60)).to.equal(60);
			expect(GradingJob.clampMaxExecTime(0.1)).to.equal(0.1); // the value the runContainer tests use
		});

		it("Should fall back to the default for anything that cannot arm a timer.", function () {
			for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, undefined, null, "300"]) {
				expect(GradingJob.clampMaxExecTime(bad), "input: " + String(bad)).to.equal(GradingJob.DEFAULT_MAX_EXEC_TIME);
			}
		});
	});

	/**
	 * The SHA and deliverable id become a directory name and reach a shell command, and the clone
	 * URL has the bot token added to it. All three arrive from outside (a webhook, or a record
	 * built from one), so the job checks them itself rather than relying on whoever built it.
	 */
	describe("#untrustedInput", function () {
		function inputWith(change: (input: ContainerInput) => void): ContainerInput {
			const input = JSON.parse(JSON.stringify(TestData.inputRecordA)) as ContainerInput;
			change(input);
			return input;
		}

		it("Should refuse a commit SHA that is not a plain identifier.", function () {
			for (const sha of [
				"../../../../tmp/x",
				"abc/def",
				"abc; touch x",
				"abc$(id)",
				"abc def",
				"-rf",
				".",
				"..",
				"",
				null,
				undefined,
				42,
			]) {
				expect(() => new GradingJob(inputWith((i) => ((i.target as any).commitSHA = sha))), "sha: " + String(sha)).to.throw(/commit SHA/);
			}
		});

		it("Should refuse a deliverable id that is not a plain identifier.", function () {
			for (const delivId of ["../d1", "d1/x", "d1; touch x", "d 1", "", ".", "..", "-d1", 7, {}]) {
				expect(() => new GradingJob(inputWith((i) => ((i.target as any).delivId = delivId))), "delivId: " + String(delivId)).to.throw(
					/deliverable id/
				);
			}
		});

		it("Should tolerate a target with no deliverable id at all.", function () {
			// some stored and test-built targets have none; the id has always ended "-undefined" for
			// those, which is a safe path segment, and refusing them would stop those jobs running
			for (const absent of [undefined, null] as any[]) {
				const job = new GradingJob(inputWith((i) => ((i.target as any).delivId = absent)));
				expect(job.dirName).to.not.contain("/");
			}
		});

		it("Should accept the identifiers real jobs carry.", function () {
			for (const sha of ["bbe3980fff47b7d6a921e9f89c6727bea639589c", "abc", "runspec1765500000000123"]) {
				for (const delivId of ["d1", "Lab07", "la13-16", "project_v2.1"]) {
					const job = new GradingJob(
						inputWith((i) => {
							i.target.commitSHA = sha;
							i.target.delivId = delivId;
						})
					);
					expect(job.id).to.equal(sha + "-" + delivId);
				}
			}
		});

		it("Should refuse to clone from anywhere but the configured GitHub host.", async function () {
			// prepare() adds the bot token to the clone URL, so the host must be ours
			const host: string = Config.getInstance().getProp(ConfigKey.githubHost);
			const elsewhere = [
				"https://elsewhere.invalid/someorg/d1_project9999.git",
				host + ".elsewhere.invalid/someorg/d1_project9999.git",
				host.replace("https://", "https://elsewhere.invalid@") + "/someorg/d1_project9999.git",
				host.replace("https://", "http://") + "/someorg/d1_project9999.git",
				"git@elsewhere.invalid:someorg/d1_project9999.git",
			];
			for (const cloneURL of elsewhere) {
				const job = new GradingJob(
					inputWith((i) => {
						i.target.cloneURL = cloneURL;
						i.target.commitSHA = "cloneguard" + Date.now() + Math.floor(Math.random() * 100000);
					})
				);
				let msg: string = null;
				try {
					await job.prepare();
				} catch (err) {
					msg = err.message;
				}
				expect(msg, cloneURL).to.match(/configured GitHub host/);
			}
		}).timeout(60000);
	});

	/**
	 * prepare() clones with the bot token in the URL, and the clone is then mounted into the
	 * grading container, where student code runs. Nothing it leaves there may contain the token.
	 *
	 * The real prepare() and real git: the configured GitHub host is pointed at a loopback server
	 * publishing a local repository over git's plain ("dumb") HTTP protocol, which is static files.
	 */
	describe("#prepare", function () {
		const config = Config.getInstance();
		const root = config.getProp(ConfigKey.persistDir) + "/prepareSpecHost";
		const realHost = config.getProp(ConfigKey.githubHost);
		const realUid = config.getProp(ConfigKey.dockerUid);
		let server: http.Server;
		let sha: string;
		let jobPath: string = null;

		const git = (...args: string[]): string => execFileSync("git", args, { encoding: "utf8" }).trim();

		before(async function () {
			// a repository with one commit, published as <host>/classytest/prepareSpec.git
			const work = root + "/work";
			const published = root + "/classytest/prepareSpec.git";
			await fs.emptyDir(root);
			git("init", "-q", work);
			git("-C", work, "-c", "user.name=test", "-c", "user.email=test@example.test", "commit", "-q", "--allow-empty", "-m", "first");
			sha = git("-C", work, "rev-parse", "HEAD");
			git("clone", "-q", "--bare", work, published);
			git("-C", published, "update-server-info");

			server = http.createServer((req, res) => {
				fs.createReadStream(root + req.url.split("?")[0])
					.on("error", () => res.writeHead(404).end())
					.pipe(res);
			});
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			config.setProp(ConfigKey.githubHost, "http://127.0.0.1:" + (server.address() as any).port);
			// prepare() hands the run directory to this uid; the current user is the one that can
			config.setProp(ConfigKey.dockerUid, String(process.getuid()));
		});

		after(async function () {
			config.setProp(ConfigKey.githubHost, realHost);
			config.setProp(ConfigKey.dockerUid, realUid);
			await new Promise((resolve) => server.close(resolve));
			await fs.remove(root);
			if (jobPath !== null) {
				await fs.remove(jobPath);
			}
		});

		/** Every file under dir, recursively. */
		async function filesUnder(dir: string): Promise<string[]> {
			const out: string[] = [];
			for (const name of await fs.readdir(dir)) {
				const full = dir + "/" + name;
				if ((await fs.lstat(full)).isDirectory()) {
					out.push(...(await filesUnder(full)));
				} else {
					out.push(full);
				}
			}
			return out;
		}

		it("Should leave no copy of the bot token in the clone it hands to the container.", async function () {
			const input = JSON.parse(JSON.stringify(TestData.inputRecordA)) as ContainerInput;
			input.target.commitSHA = sha;
			input.target.cloneURL = config.getProp(ConfigKey.githubHost) + "/classytest/prepareSpec.git";
			const job = new GradingJob(input);
			jobPath = job.path;

			await job.prepare();

			const token: string = config.getProp(ConfigKey.githubBotToken).replace("token ", "");
			expect(token.length, "setup: a bot token is configured").to.be.greaterThan(0);
			const files = await filesUnder(job.path + "/assn");
			expect(files, "setup: the clone has a .git/config").to.include(job.path + "/assn/.git/config");
			for (const file of files) {
				// NOTE: never print the contents; on CI they would hold the real token
				const holdsToken = (await fs.readFile(file, "utf8")).includes(token);
				expect(holdsToken, "the bot token is in " + file.substring(job.path.length)).to.be.false;
			}
			// graders that look at the remote still see where the code came from
			expect(git("-C", job.path + "/assn", "remote", "get-url", "origin")).to.equal(input.target.cloneURL);
		});

		it("Should hand the run directory over without running the configured user id as a command.", async function () {
			const input = JSON.parse(JSON.stringify(TestData.inputRecordA)) as ContainerInput;
			input.target.commitSHA = sha;
			input.target.cloneURL = config.getProp(ConfigKey.githubHost) + "/classytest/prepareSpec.git";
			const job = new GradingJob(input);
			jobPath = job.path;
			const marker = root + "/marker";
			config.setProp(ConfigKey.dockerUid, process.getuid() + " " + job.path + "; touch " + marker + "; true");

			let err: Error = null;
			try {
				await job.prepare();
			} catch (e) {
				err = e;
			} finally {
				config.setProp(ConfigKey.dockerUid, String(process.getuid()));
			}

			expect(err, "that is not a user id, so the hand-over must fail").to.not.be.null;
			expect(await fs.pathExists(marker), "nothing in the value may run").to.be.false;
		});
	});

	describe("#runDirectory", function () {
		function jobFor(ref: string | undefined): GradingJob {
			const input = JSON.parse(JSON.stringify(TestData.inputRecordA)) as ContainerInput;
			input.target.ref = ref;
			return new GradingJob(input);
		}

		it("Should give two refs on the same commit separate run directories.", function () {
			// Regression: the queue admits one job per (commit, deliv, ref) -- Queue.indexOf and
			// AutoTest.isCommitExecuting both include ref -- so the same SHA pushed to two refs runs
			// twice, concurrently. Both jobs used to resolve to one directory and cross-delete each
			// other's report.json (emptyDir in prepare, removeSync of /assn in run).
			const a = jobFor("refs/heads/main");
			const b = jobFor("refs/heads/feature");

			// the id is the container's EXEC_ID and the record's graderTaskId: deliberately unchanged
			expect(a.id).to.equal(b.id);
			expect(a.path).to.not.equal(b.path);
		});

		it("Should keep a student-authored ref inside the runs directory.", function () {
			// branch names are student-controlled, so the ref must never introduce a path separator
			const job = jobFor("refs/heads/../../../etc/passwd");

			expect(job.dirName).to.not.contain("/");
			expect(job.dirName).to.not.contain("\\");
			expect(job.path).to.contain("/runs/" + job.dirName);
		});

		it("Should separate refs that differ only in punctuation.", function () {
			// sanitizing alone would map both of these to the same string; the hash is what
			// actually keeps them apart
			const a = jobFor("refs/heads/a/b");
			const b = jobFor("refs/heads/a_b");

			expect(a.path).to.not.equal(b.path);
		});

		it("Should use the bare id when there is no ref.", function () {
			// ContainerInput.target.ref is optional; comment-triggered jobs have none
			const job = jobFor(undefined);

			expect(job.dirName).to.equal(job.id);
		});
	});

	describe("#runContainer", function () {
		let container: ContainerMock;

		beforeEach(function () {
			container = new ContainerMock(null, "test-container");
		});

		it("Should return the exit code for the container.", async function () {
			let result: any;
			try {
				result = await GradingJob.runContainer(container, containerMaxExecTime);
			} catch (err) {
				result = err;
			} finally {
				expect(result).to.equal(0);
			}
		});

		it("Should return -1 if the container is stopped.", async function () {
			container.waitTime = containerMaxExecTime + 0.05;
			let result: any;
			try {
				result = await GradingJob.runContainer(container, containerMaxExecTime);
			} catch (err) {
				result = err;
			} finally {
				expect(result).to.equal(-1);
			}
		});
	});

	/**
	 * run() turns a container exit code and a report file into what the student sees.
	 *
	 * The branching here is the whole point of the function and none of it was covered: the file
	 * sat at 40%, with runDirectory and runContainer tested and run() and prepare() not. Every
	 * branch below decides a message a student reads and whether it is posted back at all, and
	 * they are reached by a container crashing, hanging, or producing nothing -- which is to say,
	 * routinely.
	 *
	 * Docker is faked rather than stubbed at the socket: run() only needs createContainer, and
	 * the container only needs the five methods it calls.
	 */
	describe("#run", function () {
		/**
		 * A container that exits with a chosen code, optionally after a delay so the maxExecTime
		 * timer in runContainer fires first.
		 */
		class FakeContainer {
			public modem = { demuxStream: (): void => undefined };
			private resolveWait: any = null;
			private timer: any = null;

			public constructor(
				private readonly statusCode: number,
				private readonly waitMs: number = 0
			) {}

			public async start(): Promise<any> {
				return null;
			}

			public async update(): Promise<any> {
				return null;
			}

			public async attach(): Promise<any> {
				return { on: (): void => undefined, pipe: (): void => undefined };
			}

			public async stop(): Promise<any> {
				// runContainer's timeout path stops the container; the pending wait must settle
				clearTimeout(this.timer);
				if (this.resolveWait !== null) {
					this.resolveWait({ StatusCode: this.statusCode });
				}
				return { StatusCode: this.statusCode };
			}

			public wait(): Promise<any> {
				return new Promise<any>((resolve) => {
					if (this.waitMs <= 0) {
						resolve({ StatusCode: this.statusCode });
					} else {
						this.resolveWait = resolve;
						this.timer = setTimeout(() => resolve({ StatusCode: this.statusCode }), this.waitMs);
					}
				});
			}
		}

		function dockerReturning(container: any): any {
			return { createContainer: async (): Promise<any> => container };
		}

		/**
		 * A job with its run directory prepared the way prepare() would leave it, minus the clone:
		 * run() writes staff/stdio.txt and reads staff/report.json.
		 */
		async function jobWith(report: any | null, maxExecTime: number = 0): Promise<GradingJob> {
			const input = JSON.parse(JSON.stringify(TestData.inputRecordA)) as ContainerInput;
			input.containerConfig.maxExecTime = maxExecTime;
			// a distinct SHA per job keeps the run directories from colliding between tests
			input.target.commitSHA = "runspec" + Date.now() + Math.floor(Math.random() * 100000);

			const job = new GradingJob(input);
			await fs.emptyDir(job.path);
			await fs.mkdirp(job.path + "/staff");
			await fs.mkdirp(job.path + "/assn");
			if (report !== null) {
				await fs.writeJson(job.path + "/staff/report.json", report);
			}
			return job;
		}

		const goodReport: GradeReport = {
			scoreOverall: 80,
			scoreCover: null,
			scoreTest: null,
			feedback: "8/10 passed.",
			passNames: [],
			skipNames: [],
			failNames: [],
			errorNames: [],
			result: ContainerState.SUCCESS,
			attachments: [],
			custom: {},
		};

		afterEach(async function () {
			// leave nothing behind in persist/runs
			for (const dir of created) {
				await fs.remove(dir);
			}
			created = [];
		});

		let created: string[] = [];

		it("Should report SUCCESS and read the report when the container exits 0.", async function () {
			const job = await jobWith(goodReport);
			created.push(job.path);

			const result = await job.run(dockerReturning(new FakeContainer(0)) as any);

			expect(result.output.state).to.equal(ContainerState.SUCCESS);
			expect(result.output.report.feedback, "the container's own feedback must survive").to.equal("8/10 passed.");
			expect(result.output.postbackOnComplete, "a clean exit posts nothing back on its own").to.be.false;
		});

		it("Should post back when the container exits non-zero but still produced a report.", async function () {
			// the documented "free feedback" path: a container signals "tell the student" by
			// exiting non-zero while still writing a report
			const job = await jobWith(goodReport);
			created.push(job.path);

			const result = await job.run(dockerReturning(new FakeContainer(3)) as any);

			expect(result.output.state).to.equal(ContainerState.SUCCESS);
			expect(result.output.postbackOnComplete).to.be.true;
			expect(result.output.report.feedback).to.equal("8/10 passed.");
		});

		it("Should report FAIL and always post back when the container exits -10.", async function () {
			const job = await jobWith(goodReport);
			created.push(job.path);

			const result = await job.run(dockerReturning(new FakeContainer(-10)) as any);

			expect(result.output.state).to.equal(ContainerState.FAIL);
			expect(result.output.report.result).to.equal(ContainerState.FAIL);
			expect(result.output.postbackOnComplete, "a failed container must always tell the student").to.be.true;
			expect(result.output.report.feedback).to.contain("Container failed");
		});

		it("Should report TIMEOUT with the slow-code explanation when the container overruns.", async function () {
			// maxExecTime is in seconds; the container outlasts it, so runContainer stops it and
			// returns -1. This is the message students see most often when their code hangs.
			const job = await jobWith(goodReport, 0.05);
			created.push(job.path);

			const result = await job.run(dockerReturning(new FakeContainer(0, 400)) as any);

			expect(result.output.state).to.equal(ContainerState.TIMEOUT);
			expect(result.output.report.result).to.equal(ContainerState.TIMEOUT);
			expect(result.output.postbackOnComplete).to.be.true;
			expect(result.output.report.feedback, "the timeout message must say why").to.contain("allotted time");
		});

		it("Should report NO_REPORT when the container exits cleanly but writes nothing.", async function () {
			// the container ran, said nothing, and the student would otherwise get the constructor's
			// default feedback with no explanation
			const job = await jobWith(null);
			created.push(job.path);

			const result = await job.run(dockerReturning(new FakeContainer(0)) as any);

			expect(result.output.state).to.equal(ContainerState.NO_REPORT);
			expect(result.output.report.result).to.equal(ContainerState.NO_REPORT);
			expect(result.output.report.feedback).to.contain("Make a new commit");
		});

		it("Should remove the cloned assignment directory when it is done.", async function () {
			// the clone is the largest thing on disk and there is one per run; leaving them fills
			// the volume mid-term
			const job = await jobWith(goodReport);
			created.push(job.path);
			expect(await fs.pathExists(job.path + "/assn"), "setup").to.be.true;

			await job.run(dockerReturning(new FakeContainer(0)) as any);

			expect(await fs.pathExists(job.path + "/assn"), "the clone must not be left behind").to.be.false;
		});

		it("Should limit the memory and the number of processes a container may use.", async function () {
			const job = await jobWith(goodReport);
			created.push(job.path);
			let options: any = null;
			const docker = {
				createContainer: async (opts: any): Promise<any> => {
					options = opts;
					return new FakeContainer(0);
				},
			};

			await job.run(docker as any);

			expect(options.HostConfig.Memory).to.equal(2 * 1024 * 1024 * 1024);
			// swap counts against the same limit, or the memory limit only moves the problem to disk
			expect(options.HostConfig.MemorySwap).to.equal(options.HostConfig.Memory);
			expect(options.HostConfig.PidsLimit).to.equal(512);
		});

		it("Should refuse a run that leaves too much output on disk.", async function () {
			const job = await jobWith(goodReport);
			created.push(job.path);
			await fs.mkdirp(job.path + "/student");
			// a sparse file: over the limit in size without writing that much in a test
			await fs.writeFile(job.path + "/student/big.bin", "");
			await fs.truncate(job.path + "/student/big.bin", GradingJob.MAX_OUTPUT_BYTES + 1);

			const result = await job.run(dockerReturning(new FakeContainer(0)) as any);

			expect(result.output.state).to.equal(ContainerState.FAIL);
			expect(result.output.report.feedback).to.contain("too much output");
			expect(result.output.report.scoreOverall, "the oversized run's own report must not count").to.equal(0);
			expect(result.output.postbackOnComplete, "the student must be told").to.be.true;
			expect(await fs.pathExists(job.path + "/student/big.bin"), "the output must not be kept").to.be.false;
			expect(await fs.pathExists(job.path + "/staff/stdio.txt"), "the container log stays for staff").to.be.true;
		});

		/**
		 * The same run with nothing faked: a real container is created, limited, attached to,
		 * waited on and stopped through the Docker library. Every test above would still pass if
		 * that library stopped doing any of those things.
		 */
		describe("with a real container", function () {
			const IMAGE = "classy-test-grader";
			const hostDir = Config.getInstance().getProp(ConfigKey.hostDir);
			let builtImage = false;
			let createdNetwork = false;

			before(function () {
				TestHarness.requiresDocker(this);
				this.timeout(TestHarness.TIMEOUTLONG);

				// a grader that says what it was limited to and exits 3, or hangs when asked to
				const dir = fs.mkdtempSync(Config.getInstance().getProp(ConfigKey.persistDir) + "/grader-image-");
				const script = [
					'if [ "$ASSIGNMENT" = "hang" ]; then trap "exit 0" TERM; sleep 600 & wait; fi',
					"echo written to stdout",
					"echo written to stderr >&2",
					'echo "memory $(cat /sys/fs/cgroup/memory.max)"',
					'echo "pids $(cat /sys/fs/cgroup/pids.max)"',
					'echo "cpu $(cat /sys/fs/cgroup/cpu.max)"',
					"exit 3",
				];
				fs.writeFileSync(dir + "/Dockerfile", "FROM alpine:3.24\nCMD " + script.join("; ") + "\n");
				execFileSync("docker", ["build", "--quiet", "--tag", IMAGE, dir]);
				builtImage = true;
				fs.removeSync(dir);

				try {
					execFileSync("docker", ["network", "inspect", "grading_net"], { stdio: "ignore" });
				} catch (_err) {
					execFileSync("docker", ["network", "create", "grading_net"]);
					createdNetwork = true;
				}
				// the daemon mounts the run directory by its path on the host, which in a test is
				// the path this process uses
				Config.getInstance().setProp(ConfigKey.hostDir, Config.getInstance().getProp(ConfigKey.persistDir));
			});

			after(function () {
				Config.getInstance().setProp(ConfigKey.hostDir, hostDir);
				if (createdNetwork === true) {
					execFileSync("docker", ["network", "rm", "grading_net"]);
				}
				if (builtImage === true) {
					execFileSync("docker", ["image", "rm", IMAGE]);
				}
			});

			async function realJob(delivId: string, maxExecTime: number): Promise<GradingJob> {
				const input = JSON.parse(JSON.stringify(TestData.inputRecordA)) as ContainerInput;
				input.target.commitSHA = "realspec" + Date.now() + Math.floor(Math.random() * 100000);
				input.target.delivId = delivId;
				input.containerConfig.dockerImage = IMAGE;
				input.containerConfig.maxExecTime = maxExecTime;

				const job = new GradingJob(input);
				await fs.emptyDir(job.path);
				await fs.mkdirp(job.path + "/staff");
				await fs.mkdirp(job.path + "/assn");
				await fs.writeJson(job.path + "/staff/report.json", goodReport);
				created.push(job.path);
				return job;
			}

			it("Should run the grader under its limits, keep what it prints, and act on its exit code.", async function () {
				const job = await realJob("d0", 60);

				const result = await job.run(AutoTestRouteHandler.getDocker());

				const stdio = fs.readFileSync(job.path + "/staff/stdio.txt", "utf8").split("\n");
				expect(stdio).to.include("written to stdout");
				expect(stdio).to.include("written to stderr");
				expect(stdio, "the memory limit, in bytes").to.include("memory " + GradingJob.MAX_MEMORY_BYTES);
				expect(stdio, "the process limit").to.include("pids " + GradingJob.MAX_PIDS);
				expect(stdio, "one core: the whole of each 100ms period").to.include("cpu 100000 100000");
				// the grader exited 3: a report was there to read, and a non-zero exit posts it back
				expect(result.output.state).to.equal(ContainerState.SUCCESS);
				expect(result.output.postbackOnComplete).to.be.true;
			}).timeout(TestHarness.TIMEOUTLONG);

			it("Should stop a grader that runs past its time limit.", async function () {
				const job = await realJob("hang", 2);

				const result = await job.run(AutoTestRouteHandler.getDocker());

				expect(result.output.state).to.equal(ContainerState.TIMEOUT);
				const running = execFileSync("docker", ["ps", "--quiet", "--filter", "ancestor=" + IMAGE])
					.toString()
					.trim();
				expect(running, "the container must be gone, not left running").to.equal("");
			}).timeout(TestHarness.TIMEOUTLONG);
		});
	});

	describe("#cappedFile", function () {
		const file = Config.getInstance().getProp(ConfigKey.persistDir) + "/cappedFileSpec.txt";

		afterEach(async function () {
			await fs.remove(file);
		});

		async function written(chunks: string[], limit: number): Promise<string> {
			const out = GradingJob.cappedFile(file, limit);
			for (const chunk of chunks) {
				out.write(chunk);
			}
			await new Promise<void>((resolve) => out.end(resolve));
			return fs.readFile(file, "utf8");
		}

		it("Should keep everything when the output is under the limit.", async function () {
			expect(await written(["abc", "def"], 10)).to.equal("abcdef");
		});

		it("Should keep the start of the output, drop the rest, and say so once.", async function () {
			const content = await written(["abcdef", "ghijkl", "mnopqr"], 10);

			expect(content.startsWith("abcdefghij")).to.be.true;
			expect(content).to.not.contain("kl");
			expect(content).to.not.contain("mnopqr");
			expect(content.split("output truncated").length, "one notice").to.equal(2);
		});
	});
});
