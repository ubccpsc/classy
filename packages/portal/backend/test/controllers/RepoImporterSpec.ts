import { expect } from "chai";
import { execFileSync } from "child_process";
import * as fs from "fs-extra";
import "mocha";

import { RepoImporter } from "@backend/controllers/RepoImporter";
import Config, { ConfigKey } from "@common/Config";
import Log from "@common/Log";
import { TestHarness } from "@common/TestHarness";

import "@common/GlobalSpec"; // load first

/**
 * RepoImporter runs git with the bot token embedded in the remote URL, so a failed command's
 * error message carries the token. The log line inside the importer was redacted, but the error
 * itself was rethrown as-is and logged twice more upstream, unredacted. These tests drive a
 * clone that fails immediately (a closed local port, so no DNS and nothing left behind) and
 * check what escapes.
 */
describe("RepoImporter", function () {
	const bareToken = "ghp_FAKE_TOKEN_FOR_THIS_TEST_0123456789";
	const configToken = "token " + bareToken;
	const unreachable = "https://localhost:1/does-not-exist.git";

	before(async function () {
		await TestHarness.suiteBefore("RepoImporter");
	});

	after(function () {
		TestHarness.suiteAfter("RepoImporter");
	});

	it("Should not leak the token in the error it throws when a git command fails", async function () {
		const importer = new RepoImporter(unreachable, "https://localhost:1/student.git", configToken);

		let err: Error = null;
		try {
			await importer.import();
		} catch (e) {
			err = e;
		}
		Log.test("thrown: " + err?.message);

		expect(err, "the clone cannot succeed, so import() must reject").to.not.be.null;
		expect(err.message, "the failed command should still be named").to.contain("git clone");
		expect(err.message).to.contain("<REDACTED>");
		expect(err.message).to.not.contain(bareToken);
		expect(err.message).to.not.contain(configToken);
	}).timeout(TestHarness.TIMEOUT);

	/**
	 * The branch and path come from a deliverable's Import URL, which an admin types in. They are
	 * handed to git and cp as arguments; nothing in them may run as a command of its own.
	 */
	describe("the branch and path from an import URL", function () {
		const root = Config.getInstance().getProp(ConfigKey.persistDir) + "/repoImporterSpec";
		const seed = root + "/seed";
		const marker = root + "/marker";
		const git = (...args: string[]): string => execFileSync("git", args, { encoding: "utf8" }).trim();
		// the steps are private; they are driven directly so that no GitHub is needed
		const importer = new RepoImporter(unreachable, "https://localhost:1/student.git", configToken) as any;

		beforeEach(async function () {
			// a seed repository with a branch, and files in a subdirectory
			await fs.emptyDir(root);
			git("init", "-q", seed);
			await fs.outputFile(seed + "/starter/a.txt", "a");
			await fs.outputFile(seed + "/starter/b.txt", "b");
			git("-C", seed, "add", ".");
			git("-C", seed, "-c", "user.name=test", "-c", "user.email=test@example.test", "commit", "-q", "-m", "first");
			git("-C", seed, "branch", "other");
		});

		after(async function () {
			await fs.remove(root);
		});

		it("Should check out the branch it is given.", async function () {
			await importer.checkout(seed, "other");

			expect(git("-C", seed, "rev-parse", "--abbrev-ref", "HEAD")).to.equal("other");
		});

		it("Should not run anything else that is in the branch name.", async function () {
			let err: Error = null;
			try {
				await importer.checkout(seed, "other; touch " + marker);
			} catch (e) {
				err = e;
			}

			expect(err, "there is no such branch").to.not.be.null;
			expect(await fs.pathExists(marker), "the rest of the name must not have run").to.be.false;
		});

		it("Should copy the files a path selects, wildcards included.", async function () {
			await fs.mkdirp(root + "/dest");

			await importer.moveFiles(seed, "starter/*", root + "/dest");

			expect((await fs.readdir(root + "/dest")).sort()).to.deep.equal(["a.txt", "b.txt"]);
		});

		it("Should not run anything else that is in the path, or copy from outside the seed.", async function () {
			await fs.mkdirp(root + "/dest");
			await fs.outputFile(root + "/outside.txt", "not part of the seed");

			// the last one: a space must not turn one path into two, the second read from anywhere
			const paths = ["starter/*; touch " + marker, "$(touch " + marker + ")", "../outside.txt", "starter/a.txt " + root + "/outside.txt"];
			for (const path of paths) {
				let err: Error = null;
				try {
					await importer.moveFiles(seed, path, root + "/dest");
				} catch (e) {
					err = e;
				}
				expect(err, path).to.not.be.null;
			}

			expect(await fs.pathExists(marker), "nothing in a path may run").to.be.false;
			expect(await fs.pathExists(root + "/dest/outside.txt")).to.be.false;
		});
	});
});
