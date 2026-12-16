import { expect } from "chai";
import "mocha";
import fetch, { type RequestInit } from "node-fetch";

import "@common/GlobalSpec"; // load first

import { DatabaseController } from "@backend/controllers/DatabaseController";
import { DeliverablesController } from "@backend/controllers/DeliverablesController";
import { GitHubActions, IGitHubActions } from "@backend/controllers/GitHubActions";
import { PersonController } from "@backend/controllers/PersonController";
import { RepositoryController } from "@backend/controllers/RepositoryController";
import { TeamController } from "@backend/controllers/TeamController";
import { RepoStatus } from "@backend/Types";
import Config, { ConfigKey } from "@common/Config";
import Log from "@common/Log";
import { TestHarness } from "@common/TestHarness";
import Util from "@common/Util";

describe("GitHubActions", () => {
	// TODO: investigate skipping this way: https://stackoverflow.com/a/41908943 (and turning them on/off with an env flag)

	// const gh: IGitHubActions = new TestGitHubActions();
	const gh: IGitHubActions = GitHubActions.getInstance(true);

	const TIMEOUT = TestHarness.TIMEOUTLONG; // was 20000; // was 5000

	// let DELAY_SEC = 1000;
	const DELAY_SHORT = 200;

	const REPONAME = TestHarness.REPONAME1;
	const REPONAME2 = TestHarness.REPONAME2;
	const REPONAME3 = TestHarness.REPONAME3;
	const TEAMNAME = TestHarness.TEAMNAME1;

	const OLDORG = Config.getInstance().getProp(ConfigKey.org);

	before(async () => {
		Log.test("GitHubActionSpec::before() - start; forcing testorg");
		// test github actions on a test github instance (for safety)
		Config.getInstance().setProp(ConfigKey.org, Config.getInstance().getProp(ConfigKey.testorg));

		await TestHarness.suiteBefore("GitHubActionSpec");
		await TestHarness.prepareAll();
	});

	beforeEach(function () {
		gh.setPageSize(2); // force a small page size for testing

		TestHarness.requiresGitHub(this);
	});

	afterEach(function () {
		gh.setPageSize(100);
	});

	after(async () => {
		Log.test("GitHubActionSpec::after() - start; replacing original org");
		// return to original org
		Config.getInstance().setProp(ConfigKey.org, OLDORG);
		TestHarness.suiteAfter("GitHubActionSpec");
	});

	const TESTREPONAMES = [
		"testtest__repo1",
		"secap_cpscbot",
		"secap_rthse2",
		"secap_ubcbot",
		"secap_testtest__repo1",
		"TESTrepo1",
		"TESTrepo2",
		"TESTrepo3",
		TestHarness.REPONAME1,
		TestHarness.REPONAME2,
		TestHarness.REPONAME3,
		TestHarness.REPONAMEREAL,
	];

	const TESTTEAMNAMES = [
		"rtholmes",
		"ubcbot",
		"rthse2",
		"cpscbot",
		"TEST__X__t_TESTteam1",
		"TESTteam1",
		"TESTteam2",
		"TESTteam3",
		"TESTteam4",
		TestHarness.TEAMNAME1,
		TestHarness.TEAMNAME2,
		TestHarness.TEAMNAME3,
		TestHarness.TEAMNAME4,
		TestHarness.TEAMNAMEREAL,
	];

	it("Clear stale repos and teams.", async function () {
		// this should not be a test, but the before times out if we do not do it here
		//
		// NOTE: cleanup happens here, at the START of the GitHub specs, and nowhere else. There used
		// to be a second copy at the end of this file, which put a bulk delete of TESTrepo1..3
		// immediately before GitHubControllerSpec -- whose own before() deletes the same repos again
		// and then creates them. GitHub does not free a repository name the instant it is deleted, so
		// that adjacency produced "failed to create repo" / "repo does not exist: TESTrepo1" and took
		// five other tests down with it (build 4281). Anything this run leaves behind is cleared by
		// the next run's copy of this test, which is the right place for it: clean at the start,
		// where nothing is about to recreate what was just removed.
		const del = await deleteStale();
		expect(del).to.be.true;
	}).timeout(TIMEOUT * 100);

	it("Should not be possible to find a repo that does not exist.", async function () {
		const val = await gh.repoExists(TestHarness.INVALIDREPONAME);
		expect(val).to.be.false;
	}).timeout(TIMEOUT);

	it("Should not be possible to delete a repo that does not exist.", async function () {
		// and it should do so without crashing
		const val = await gh.deleteRepo(TestHarness.INVALIDREPONAME);
		expect(val).to.be.false;
	}).timeout(TIMEOUT);

	it("Should not be possible to find a team that does not exist.", async function () {
		const team = await gh.getTeamByName(TestHarness.INVALIDTEAMNAME);
		expect(team).to.be.null;
	}).timeout(TIMEOUT);

	it("Should not be possible to get the members of a team that does not exist.", async function () {
		const val = await gh.getTeamMembers(TestHarness.INVALIDTEAMNAME);
		expect(val).to.be.an("array");
		expect(val).to.have.length(0);
	}).timeout(TIMEOUT);

	it("Should not be possible to delete a team that does not exist.", async function () {
		// and it should do so without crashing
		const val = await gh.deleteTeam(TestHarness.INVALIDTEAMNAME);
		expect(val).to.be.false;
	}).timeout(TIMEOUT);

	it("Should be able to check if a repo exists.", async function () {
		const val = await gh.repoExists(TestHarness.REPONAMEREAL_TESTINGSAMPLE);
		expect(val).to.be.true;
	}).timeout(TIMEOUT);

	it("Should be able to check if a repo exists when it does not.", async function () {
		const val = await gh.repoExists("REPO_THAT_DOES_NOT_EXIST");
		expect(val).to.be.false;
	}).timeout(TIMEOUT);

	it("Should be able to create a repo.", async function () {
		const rc = new RepositoryController();
		const dc = new DeliverablesController();
		const deliv = await dc.getDeliverable(TestHarness.DELIVID0);
		await rc.createRepository(REPONAME, deliv, [], {});

		const val = await gh.createRepo(REPONAME);
		const name = Config.getInstance().getProp(ConfigKey.githubHost) + "/" + Config.getInstance().getProp(ConfigKey.org) + "/" + REPONAME;
		expect(val).to.equal(name);

		// NOTE: the repo now exists on GitHub, but it has no webhook and no staff teams, so it is not
		// provisioned in any useful sense: only GitHubController marks it so, once finalization has
		// actually worked. Recording the URL here is what later identifies a repo as one Classy
		// created but did not finish; recording the status too would make a half-provisioned repo
		// look finished, and performProvision would then skip it forever.
		const record = await rc.getRepository(REPONAME);
		expect(record.URL, "createRepo must record the URL").to.equal(name);
		expect(record.gitHubStatus, "createRepo must not claim the repo is provisioned").to.equal(RepoStatus.NOT_CREATED);
	}).timeout(TIMEOUT);

	it("Should be able to create a repo from a template and update it to have the right features.", async function () {
		const rc = new RepositoryController();
		const dc = new DeliverablesController();
		const deliv = await dc.getDeliverable(TestHarness.DELIVID0);
		const repoName = REPONAME2;
		await rc.createRepository(repoName, deliv, [], {});

		const templateOwnerName = Config.getInstance().getProp(ConfigKey.org);
		const templateName = TestHarness.REPONAMEREAL_TESTINGSAMPLE;
		Log.test("Creating repo with template");
		const val = await gh.createRepoFromTemplate(repoName, templateOwnerName, templateName);

		const name = Config.getInstance().getProp(ConfigKey.githubHost) + "/" + Config.getInstance().getProp(ConfigKey.org) + "/" + repoName;
		expect(val).to.equal(name);

		Log.test("Updating template repo with proper settings");
		const update = await gh.updateRepo(repoName);
		expect(update).to.be.true;
	}).timeout(TIMEOUT);

	it("Should be able to rename a branch on a repo.", async function () {
		const repoName = REPONAME2;
		const beforeBranches = await gh.listRepoBranches(repoName);
		Log.test("Branches before: " + JSON.stringify(beforeBranches));

		const renameSuccessful = await gh.renameBranch(repoName, "test-branch", "renamed-test-branch");
		const afterBranches = await gh.listRepoBranches(repoName);
		Log.test("Branches after: " + JSON.stringify(afterBranches));

		expect(renameSuccessful).to.be.true;
	}).timeout(TIMEOUT);

	it("Should fail to rename an invalid branch on a repo.", async function () {
		const repoName = REPONAME2;
		const beforeBranches = await gh.listRepoBranches(repoName);
		Log.test("Branches before: " + JSON.stringify(beforeBranches));

		const renameSuccessful = await gh.renameBranch(repoName, "BRANCH_THAT_DOES_NOT_EXIST", "renamed-test-branch");

		const afterBranches = await gh.listRepoBranches(repoName);
		Log.test("Branches after: " + JSON.stringify(afterBranches));

		expect(renameSuccessful).to.be.false;
	}).timeout(TIMEOUT);

	it("Should be able to delete a branch on a repo.", async function () {
		const repoName = REPONAME2;

		const beforeBranches = await gh.listRepoBranches(repoName);
		Log.test("Branches before: " + JSON.stringify(beforeBranches));

		const deleteSuccessful = await gh.deleteBranches(repoName, ["renamed-test-branch"]);

		const afterBranches = await gh.listRepoBranches(repoName);
		Log.test("Branches after: " + JSON.stringify(afterBranches));

		expect(deleteSuccessful).to.be.true;
	}).timeout(TIMEOUT);

	it("Should not be able to delete all the branches on a repo.", async function () {
		const repoName = REPONAME2;

		const beforeBranches = await gh.listRepoBranches(repoName);
		Log.test("Branches before: " + JSON.stringify(beforeBranches));

		const deleteSuccesful = await gh.deleteBranches(repoName, []);

		const afterBranches = await gh.listRepoBranches(repoName);
		Log.test("Branches after: " + JSON.stringify(afterBranches));

		expect(deleteSuccesful).to.be.false;
	}).timeout(TIMEOUT);

	// NOTE: these run after the branch delete tests on purpose; REPONAME2 is not used by any
	// later test in this spec, so protecting one of its branches cannot affect anything else
	// (a protected branch cannot be deleted, which would break the tests above if run earlier).

	it("Should actually delete a branch from a repo.", async function () {
		const repoName = REPONAME2;
		const branchName = "branchToDelete_" + Date.now();

		const before = await gh.listRepoBranches(repoName);
		Log.test("Branches before: " + JSON.stringify(before));

		// like the other branch tests in this file, this depends on the template repo created
		// earlier in the suite
		expect(before, repoName + " does not exist; run the whole spec, not this test alone").to.not.be.null;
		expect(before, "no branches to anchor the new one to").to.have.length.greaterThan(0);

		// create the branch off whatever is already there (GitHubActions has no createBranch)
		const c = Config.getInstance();
		const api = c.getProp(ConfigKey.githubAPI);
		const org = c.getProp(ConfigKey.org);
		const headers = {
			Authorization: c.getProp(ConfigKey.githubBotToken),
			"User-Agent": c.getProp(ConfigKey.githubBotName),
			Accept: "application/vnd.github+json",
		};

		const refRes = await fetch(api + "/repos/" + org + "/" + repoName + "/git/refs/heads/" + before[0], { headers });
		expect(refRes.status, "could not read a ref to branch from").to.equal(200);
		const sha = ((await refRes.json()) as any).object.sha;

		const createOpts: RequestInit = {
			method: "POST",
			headers: headers,
			body: JSON.stringify({ ref: "refs/heads/" + branchName, sha: sha }),
		};
		const createRes = await fetch(api + "/repos/" + org + "/" + repoName + "/git/refs", createOpts);
		expect(createRes.status, "could not create the throwaway branch").to.equal(201);

		const withBranch = await gh.listRepoBranches(repoName);
		expect(withBranch, "throwaway branch was not created").to.contain(branchName);

		// the actual assertion: deleting a real branch reports success and removes it
		const deleted = await gh.deleteBranch(repoName, branchName);
		expect(deleted, "deleteBranch reported failure for a branch that exists").to.be.true;

		const after = await gh.listRepoBranches(repoName);
		Log.test("Branches after: " + JSON.stringify(after));
		expect(after, "branch still present after delete").to.not.contain(branchName);
		// and nothing else was collateral damage
		expect(after).to.contain(before[0]);
	}).timeout(TIMEOUT);

	it("Should be able to add a branch protection rule to a repo.", async function () {
		const repoName = REPONAME2;

		const branches = await gh.listRepoBranches(repoName);
		Log.test("Branches: " + JSON.stringify(branches));
		// the rename/delete tests above leave this branch in place
		expect(branches).to.contain("renamed-test-branch");

		const success = await gh.addBranchProtectionRule(repoName, { name: "renamed-test-branch", reviews: 1 });
		expect(success).to.be.true;
	}).timeout(TIMEOUT);

	it("Should fail to add a branch protection rule for a branch that does not exist.", async function () {
		const repoName = REPONAME2;

		const success = await gh.addBranchProtectionRule(repoName, { name: "BRANCH_THAT_DOES_NOT_EXIST", reviews: 1 });
		expect(success).to.be.false;
	}).timeout(TIMEOUT);

	it("Should fail to add a branch protection rule to a repo that does not exist.", async function () {
		const success = await gh.addBranchProtectionRule("INVALID_REPO_" + Date.now(), { name: "main", reviews: 1 });
		expect(success).to.be.false;
	}).timeout(TIMEOUT);

	// checks that stop a bad call from reaching GitHub at all

	it("Should reject invalid permissions rather than sending them to GitHub.", async function () {
		// only pull/push/admin are meaningful; anything else must never reach the API
		let ex: Error = null;
		try {
			await gh.createTeam(TEAMNAME, "notAPermission");
		} catch (err) {
			ex = err;
		}
		expect(ex, "createTeam accepted an invalid permission").to.not.be.null;
		expect(ex.message).to.contain("invalid permission");

		ex = null;
		try {
			await gh.addTeamToRepo(TEAMNAME, REPONAME, "notAPermission");
		} catch (err) {
			ex = err;
		}
		expect(ex, "addTeamToRepo accepted an invalid permission").to.not.be.null;
		expect(ex.message).to.contain("invalid permission");
	}).timeout(TIMEOUT);

	it("Should reject null team names rather than querying GitHub for them.", async function () {
		// NOTE: these two answer differently on purpose. deleteTeam reports "nothing to delete"
		// rather than throwing, because cleanup code deletes teams speculatively and must not blow
		// up on a name it never had. getTeamByName is a lookup, so a null name has no sensible
		// answer and it throws instead.
		expect(await gh.deleteTeam(null), "deleteTeam(null) should report false, not throw").to.be.false;
		expect(await gh.deleteTeam(""), "deleteTeam('') should report false, not throw").to.be.false;

		let ex: Error = null;
		try {
			await gh.getTeamByName(null);
		} catch (err) {
			ex = err;
		}
		expect(ex, "getTeamByName(null) was not rejected").to.not.be.null;
	}).timeout(TIMEOUT);

	it("Should report branch operations on a repo that does not exist without throwing.", async function () {
		const missing = "repoThatDoesNotExist_" + Date.now();

		expect(await gh.listRepoBranches(missing), "listRepoBranches should be null for a missing repo").to.be.null;
		expect(await gh.deleteBranches(missing, ["main"]), "deleteBranches should be false for a missing repo").to.be.false;
		expect(await gh.deleteBranch(missing, "main"), "deleteBranch should be false for a missing repo").to.be.false;
		expect(await gh.renameBranch(missing, "main", "other"), "renameBranch should be false for a missing repo").to.be.false;
	}).timeout(TIMEOUT);

	it("Should report unknown teams and repos when linking them.", async function () {
		const missingTeam = "teamThatDoesNotExist_" + Date.now();
		// getTeamNumber answers -1 rather than throwing; TeamController treats that as "not provisioned"
		expect(await gh.getTeamNumber(missingTeam), "unknown team should be -1").to.equal(-1);

		let ex: Error = null;
		try {
			await gh.addTeamToRepo(missingTeam, REPONAME, "push");
		} catch (err) {
			ex = err;
		}
		expect(ex, "addTeamToRepo accepted a team that does not exist").to.not.be.null;
		expect(ex.message).to.contain("team does not exist");
	}).timeout(TIMEOUT);

	it("Should skip an FS import when the import or student repo is missing.", async function () {
		expect(await gh.importRepoFS("", "https://example.com/student"), "empty importRepo should be skipped").to.be.true;
		expect(await gh.importRepoFS("https://example.com/import", ""), "empty studentRepo should be skipped").to.be.true;
		expect(await gh.importRepoFS(null, null), "null repos should be skipped").to.be.true;
	}).timeout(TIMEOUT);

	it("Should be able to create a team.", async function () {
		const val = await gh.createTeam(TEAMNAME, "push");
		Log.test("Team created; details: " + JSON.stringify(val));
		expect(val.teamName).to.equal(TEAMNAME);
		expect(val.githubTeamNumber).to.be.an("number");
		expect(val.githubTeamNumber > 0).to.be.true;
	}).timeout(TIMEOUT);

	it("Should report a team that does not exist as -1.", async function () {
		// NOTE: provisioning and releasing both branch on this, and the miss path was never
		// exercised: a team that cannot be found must be -1, not a throw and not 0.
		const val = await gh.getTeamNumber("TEAM_THAT_DOES_NOT_EXIST_" + Date.now());
		Log.test("team number: " + val);
		expect(val).to.equal(-1);
	}).timeout(TIMEOUT);

	it("Should fail loudly when a team member cannot be added.", async function () {
		// NOTE: these responses used to be discarded, so a member that was never added looked exactly
		// like success -- and the team was left without the student it exists for. One bogus username
		// is enough to prove the failure is reported rather than swallowed.
		const bogus = "userThatDoesNotExistOnGitHub_" + Date.now();

		let message: string = null;
		try {
			await gh.addMembersToTeam(TEAMNAME, [bogus]);
		} catch (err) {
			message = err.message;
		}
		Log.test("message: " + message);

		expect(message, "adding an unknown member must throw").to.not.be.null;
		expect(message).to.contain(bogus); // the message has to name who was not added
	}).timeout(TIMEOUT);

	it("Should refuse to delete branches on a repo that does not exist.", async function () {
		// deleteBranches is what prunes a template import down to one branch; on a missing repo it
		// must report failure rather than carrying on
		const val = await gh.deleteBranches("REPO_THAT_DOES_NOT_EXIST_" + Date.now(), ["main"]);
		expect(val).to.be.false;
	}).timeout(TIMEOUT);

	it("Should return an empty list rather than throwing when the token is bad.", async function () {
		// NOTE: this is what an expired or wrongly-scoped GH_BOT_TOKEN looks like in production, and
		// handlePagination has a specific branch for it. The listing must come back empty rather than
		// exploding somewhere further up, and the "Bad Credentials" line in the log is the signal to
		// look for when Classy suddenly sees an empty org.
		// NOTE: the token is swapped on a throwaway instance rather than through Config::setProp,
		// which logs the value it is given -- restoring the real token that way would print it into
		// the CI log.
		const badActions = new (GitHubActions as any)();
		badActions.gitHubAuthToken = "token " + "0".repeat(40);

		const res = await (badActions as IGitHubActions).listTeams();
		Log.test("# teams with a bad token: " + res.length);
		expect(res).to.be.an("array");
		expect(res.length).to.equal(0);
	}).timeout(TIMEOUT);

	it("Should be possible to list the repos in an org.", async function () {
		const res = await gh.listRepos();
		Log.test("# repos " + res.length);
		expect(res).to.be.an("array");
		expect(res.length).to.be.greaterThan(0);
	}).timeout(TIMEOUT);

	it("Should be possible to list the teams in an org.", async function () {
		const res = await gh.listTeams();
		Log.test("# teams " + res.length);
		expect(res).to.be.an("array");
		expect(res.length).to.be.greaterThan(0);
	}).timeout(TIMEOUT);

	it("Should be possible to list people in an org.", async function () {
		// gh.setPageSize(100);
		const res = await gh.listPeople();
		Log.test("# people " + res.length);
		expect(res).to.be.an("array");
		expect(res.length).to.be.greaterThan(0);
	}).timeout(TIMEOUT);

	it("Should be possible to find a repo that exists.", async function () {
		const val = await gh.repoExists(REPONAME);
		expect(val).to.be.true;
	}).timeout(TIMEOUT);

	it("Should be possible to find a team that exists.", async function () {
		const team = await gh.getTeamByName(TEAMNAME);
		expect(team.teamName).to.be.equal(TEAMNAME);
	}).timeout(TIMEOUT);

	it("Should reject linking an existing team to a repo that does not exist.", async function () {
		// placed after team creation on purpose (the team has to exist)
		const missingRepo = "repoThatDoesNotExist_" + Date.now();
		let ex: Error = null;
		try {
			await gh.addTeamToRepo(TEAMNAME, missingRepo, "push");
		} catch (err) {
			ex = err;
		}
		expect(ex, "addTeamToRepo accepted a repo that does not exist").to.not.be.null;
		expect(ex.message).to.contain("repo does not exist");
	}).timeout(TIMEOUT);

	it("Should be possible to add members to a team that exists.", async function () {
		const addMembers = await gh.addMembersToTeam(TEAMNAME, [TestHarness.GITHUB1.github, TestHarness.GITHUB2.github]);
		expect(addMembers.teamName).to.equal(TEAMNAME);
		Log.test("Members added");
	}).timeout(TIMEOUT);

	it("Should be possible to add get the members from a team.", async function () {
		const members = await gh.getTeamMembers(TEAMNAME);
		expect(members).to.contain(TestHarness.GITHUB1.github);
		expect(members).to.contain(TestHarness.GITHUB2.github);
	}).timeout(TIMEOUT);

	it("Should be possible to add a team to a repo.", async function () {
		let teamsOnRepo = await gh.getTeamsOnRepo(REPONAME);
		// make sure there is no team on the repo before starting
		expect(teamsOnRepo).to.be.an("array");
		expect(teamsOnRepo).to.have.length(0);

		// const teamNum = await gh.getTeamNumber(TEAMNAME);
		// expect(teamNum).to.be.greaterThan(0);
		const team = await gh.getTeamByName(TEAMNAME);
		expect(team.teamName).to.equal(TEAMNAME);

		// const teamAdd = await gh.addTeamToRepo(teamNum, REPONAME, "push");
		const teamAdd = await gh.addTeamToRepo(TEAMNAME, REPONAME, "push");
		expect(teamAdd.githubTeamNumber).to.equal(team.githubTeamNumber);

		teamsOnRepo = await gh.getTeamsOnRepo(REPONAME);
		// make sure there is now a team on the repo
		expect(teamsOnRepo).to.be.an("array");
		expect(teamsOnRepo).to.have.length(1);
	}).timeout(TIMEOUT);

	it("Should be able to file a labelled, assigned issue and list it again.", async function () {
		// the team just attached has push on the repo, which is what assignment requires
		const before = await gh.listIssues(REPONAME);
		expect(before).to.be.an("array");

		const title = "Issue " + Date.now();
		const made = await gh.makeIssue(REPONAME, {
			title: title,
			body: "# Heading\n\nSome *Markdown* body.",
			labels: ["classy", "test-label"],
			assignees: [TestHarness.GITHUB1.github],
		});
		expect(made, "issue created").to.be.a("string");
		expect(made).to.contain(REPONAME);

		// GitHub's issue list can lag a moment behind a create (CI once listed nothing straight after a
		// successful create), so give it up to ~10s; the logged wait shows whether that is still happening
		let after = await gh.listIssues(REPONAME);
		let waited = 0;
		while (after.find((i) => i.title === title) === undefined && waited < 10) {
			await Util.delay(1000);
			waited++;
			after = await gh.listIssues(REPONAME);
		}
		Log.test("listIssues showed the new issue after waiting " + waited + "s");
		const issue = after.find((i) => i.title === title);
		expect(issue, "new issue listed").to.not.be.undefined;
		expect(after).to.have.length(before.length + 1);
		expect(issue.state).to.equal("open");
		expect(issue.number).to.be.greaterThan(0);
		expect(issue.url).to.equal(made);
		expect(issue.labels).to.have.members(["classy", "test-label"]);
	}).timeout(TIMEOUT);

	it("Should file an issue without optional fields and reject one with an invalid assignee.", async function () {
		const plain = await gh.makeIssue(REPONAME, { title: "Plain " + Date.now(), body: "no labels, no assignees" });
		expect(plain, "plain issue created").to.be.a("string");

		// GitHub answers 422 for an assignee without access; makeIssue reports it as null rather than throwing
		const bad = await gh.makeIssue(REPONAME, { title: "Bad assignee", body: "x", assignees: ["no-such-user-" + Date.now()] });
		expect(bad, "invalid assignee rejected").to.be.null;
	}).timeout(TIMEOUT);

	it("Should report no issues, and fail to file one, on a repo that does not exist.", async function () {
		const missing = "repo_" + Date.now();
		const listed = await gh.listIssues(missing);
		expect(listed).to.deep.equal([]);
		const made = await gh.makeIssue(missing, { title: "t", body: "b" });
		expect(made).to.be.null;
	}).timeout(TIMEOUT);

	it("Should fail to create a repo if there is no corresponding Repository object.", async function () {
		let res = null;
		let ex = null;
		try {
			res = await gh.createRepo("INVALIDREPONAME");
		} catch (err) {
			ex = err;
		}
		expect(res).to.be.null;
		expect(ex).to.not.be.null;
	}).timeout(TIMEOUT);

	it("Should be able to remove a repo that does exist.", async function () {
		const val = await gh.deleteRepo(REPONAME);
		expect(val).to.be.true;
	}).timeout(TIMEOUT);

	it("Should be able to create the repo again.", async function () {
		const val = await gh.createRepo(REPONAME);
		const name = Config.getInstance().getProp(ConfigKey.githubHost) + "/" + Config.getInstance().getProp(ConfigKey.org) + "/" + REPONAME;
		expect(val).to.equal(name);
	}).timeout(TIMEOUT);

	it("Should be able to list a webhook.", async function () {
		const val = await gh.listWebhooks(REPONAME);
		expect(val).to.be.empty;
	}).timeout(TIMEOUT);

	it("Should be able to create a webhook.", async function () {
		let hooks = await gh.listWebhooks(REPONAME); // REPONAME
		expect(hooks).to.be.empty;

		const hookName = "https://cs.ubc.ca/test/" + Date.now();
		const createHook = await gh.addWebhook(REPONAME, hookName);
		expect(createHook).to.be.true;

		hooks = await gh.listWebhooks(REPONAME);
		expect(hooks).to.have.lengthOf(1);
		expect((hooks[0] as any).config.url).to.equal(hookName);
	}).timeout(TIMEOUT);

	it("Should be able to edit a webhook.", async function () {
		let hooks = await gh.listWebhooks(REPONAME);
		expect(hooks).to.have.lengthOf(1);

		const oldHook = (hooks[0] as any).config.url;
		const NEWHOOK = "https://cs.ubc.ca/testNEWHOOK/" + Date.now();
		expect(oldHook).to.not.equal(NEWHOOK);

		// update the hook
		const updated = await gh.updateWebhook(REPONAME, NEWHOOK);
		expect(updated).to.be.true;

		hooks = await gh.listWebhooks(REPONAME);
		const newHook = (hooks[0] as any).config.url;
		expect(newHook).to.equal(NEWHOOK);
	}).timeout(TIMEOUT);

	it("Should be possible to identify an admin from the admin team.", async function () {
		let res = await gh.isOnAdminTeam(TestHarness.ADMIN1.github);
		Log.test("res: " + res);
		expect(res).to.be.an("boolean");
		expect(res).to.be.true;

		// student should not be admin
		res = await gh.isOnAdminTeam(TestHarness.USER1.github);
		Log.test("res: " + res);
		expect(res).to.be.an("boolean");
		expect(res).to.be.false;

		// random should not be admin
		res = await gh.isOnAdminTeam("unknown" + Date.now());
		Log.test("res: " + res);
		expect(res).to.be.an("boolean");
		expect(res).to.be.false;
	}).timeout(TIMEOUT);

	it("Should be possible to identify a staff from the staff team.", async function () {
		let res = await gh.isOnStaffTeam(TestHarness.STAFF1.github);
		Log.test("res: " + res);
		expect(res).to.be.an("boolean");
		expect(res).to.be.true;

		// student should not be admin
		res = await gh.isOnStaffTeam(TestHarness.USER1.github);
		Log.test("res: " + res);
		expect(res).to.be.an("boolean");
		expect(res).to.be.false;

		// random should not be admin
		res = await gh.isOnStaffTeam("unknown" + Date.now());
		Log.test("res: " + res);
		expect(res).to.be.an("boolean");
		expect(res).to.be.false;
	}).timeout(TIMEOUT);

	it("Should not be possible to get a team number for a team that does not exist.", async function () {
		const team = await gh.getTeamByName(TestHarness.INVALIDTEAMNAME);
		expect(team).to.be.null;
	}).timeout(TIMEOUT);

	it("Should not be possible to get a team that does not exist.", async function () {
		const val = await gh.getTeamByName(TestHarness.INVALIDTEAMNAME);
		Log.test("Team # " + val);
		expect(val).to.be.null;
	}).timeout(TIMEOUT);

	it("Should be able to create a team, add users to it, and add it to the repo.", async function () {
		const val = await gh.createTeam(TEAMNAME, "push");
		Log.test("Team created; details: " + JSON.stringify(val));
		expect(val.teamName).to.equal(TEAMNAME);
		expect(val.githubTeamNumber).to.be.an("number");
		expect(val.githubTeamNumber > 0).to.be.true;

		const addMembers = await gh.addMembersToTeam(val.teamName, [TestHarness.GITHUB1.github, TestHarness.GITHUB2.github]);
		expect(addMembers.teamName).to.equal(TEAMNAME); // not a strong test
		Log.test("Members added");

		const getTeamMembers = await gh.getTeamMembers(TEAMNAME);
		Log.test("listed members: " + JSON.stringify(val));
		expect(getTeamMembers).to.be.an("array");
		expect(getTeamMembers.length).to.equal(2);
		expect(getTeamMembers).to.include(TestHarness.GITHUB1.github);
		expect(getTeamMembers).to.include(TestHarness.GITHUB2.github);

		// const teamAdd = await gh.addTeamToRepo(val.githubTeamNumber, REPONAME, "push");
		const teamAdd = await gh.addTeamToRepo(TEAMNAME, REPONAME, "push");
		expect(teamAdd.githubTeamNumber).to.equal(val.githubTeamNumber);
		Log.test("Team added to repo");

		// const staffTeamNumber = await gh.getTeamNumber("staff");
		const staffTeam = await gh.getTeamByName("staff");
		// Log.test("Team staff number: " + staffTeamNumber);
		// const staffAdd = await gh.addTeamToRepo(staffTeamNumber, REPONAME, "push");
		const staffAdd = await gh.addTeamToRepo("staff", REPONAME, "push");
		expect(staffAdd.githubTeamNumber).to.equal(staffTeam.githubTeamNumber);
		Log.test("Team staff added to repo");
	}).timeout(TIMEOUT);

	it("Should be possible to get a team number for a team that exists.", async function () {
		const team = await gh.getTeamByName(TestHarness.TEAMNAME1);
		expect(team.teamName).to.equal(TestHarness.TEAMNAME1);
	}).timeout(TIMEOUT);

	it("Should be possible to get a team by name that exists.", async function () {
		const val = await gh.getTeamByName(TestHarness.TEAMNAME1);
		Log.test("Team # " + val.githubTeamNumber);
		expect(val.teamName).to.be.equal(TestHarness.TEAMNAME1);
		expect(val.githubTeamNumber).to.be.greaterThan(0);
	}).timeout(TIMEOUT);

	it("Should fail to get team members for an invalid team number argument.", async function () {
		let val = null;
		let ex = null;
		try {
			val = await gh.getTeamMembers(null);
		} catch (err) {
			ex = err;
		}
		expect(val).to.be.null;
		expect(ex).to.not.be.null;
	}).timeout(TIMEOUT);

	it("Should get an empty array of team members for a team that does not exist.", async function () {
		// const val = await gh.getTeamMembers(-1337);
		const val = await gh.getTeamMembers("team_" + Date.now());
		Log.test("# Team members: " + val.length);
		expect(val.length).to.equal(0);
	}).timeout(TIMEOUT);

	it("Should be able to get member names for a valid team.", async function () {
		// const teamnum = await gh.getTeamNumber("staff");
		// Log.test("staff team #: " + teamnum);
		// expect(teamnum).to.be.an("number");
		// expect(teamnum > 0).to.be.true;
		// const val = await gh.getTeamMembers(teamnum);
		const val = await gh.getTeamMembers("staff");
		Log.test("# Team members: " + val.length);
		expect(val.length).to.be.greaterThan(0);
		expect(val).to.contain(TestHarness.ADMINSTAFF1.github);
	}).timeout(TIMEOUT);

	it("Should be able to create many teams and get their numbers (tests team paging).", async function () {
		gh.setPageSize(2); // force a small page size for testing
		const NUM_TEAMS = 4; // could do 100 for a special test, but this is really slow
		const dbc = DatabaseController.getInstance();

		// should be able to create the teams
		for (let i = 0; i < NUM_TEAMS; i++) {
			const teamname = TEAMNAME + "_paging-" + i;
			const team = await TestHarness.createTeam(teamname, TestHarness.DELIVID0, []);
			await dbc.writeTeam(team); // get in database

			const val = await gh.createTeam(teamname, "push");
			await Util.delay(200);
			Log.test("Team details: " + JSON.stringify(val));
			expect(val.teamName).to.equal(teamname);
			expect(val.githubTeamNumber).to.be.an("number");
			expect(val.githubTeamNumber).to.be.greaterThan(0);
		}

		// should be able to get their number
		for (let i = 0; i < NUM_TEAMS; i++) {
			const teamname = TEAMNAME + "_paging-" + i;
			await Util.delay(200);
			// const val = await gh.getTeamNumber(teamname);
			const team = await gh.getTeamByName(teamname);
			// Log.test("Team details: " + JSON.stringify(val));
			expect(team.teamName).to.equal(teamname);
		}
	}).timeout(TIMEOUT * 20);

	it("Should be able to create many repos and get them back (tests repo paging).", async function () {
		const NUM_REPOS = 4;
		const rc = new RepositoryController();

		const dc = new DeliverablesController();
		const deliv = await dc.getDeliverable(TestHarness.DELIVID0);

		gh.setPageSize(2); // force a small page size for testing

		// should be able to create the teams
		for (let i = 0; i < NUM_REPOS; i++) {
			const reponame = REPONAME + "_paging-" + i;
			await rc.createRepository(reponame, deliv, [], {});
			const val = await gh.createRepo(reponame);
			await Util.delay(200);
			Log.test("Repo details: " + JSON.stringify(val));
			expect(val.indexOf(reponame)).to.be.greaterThan(-1);
			expect(val).to.be.an("string");
		}

		const allRepos = await gh.listRepos();
		// should be able to get their number
		for (let i = 0; i < NUM_REPOS; i++) {
			const reponame = REPONAME + "_paging-" + i;
			let found = false;
			for (const repo of allRepos) {
				if (repo.repoName === reponame) {
					Log.test("Found repo: " + reponame);
					found = true;
				}
			}
			if (found === false) {
				Log.test("Missing repo: " + reponame);
			}
			// expect(found).to.be.true;
		}
	}).timeout(TIMEOUT * 1000);

	it("Should be able to add a team to a repo.", async function () {
		// TODO: work on this more; does the new style work with this?
		gh.setPageSize(100); // page size is not important for this test
		this.timeout(TIMEOUT * 1000);
		await deleteStale(); // cleanup

		new RepositoryController();
		const dc = new DeliverablesController();
		await dc.getDeliverable(TestHarness.DELIVID0);

		Log.test("Setup complete");
		// const repo = await rc.createRepository(REPONAME, deliv, [], {});
		// expect(repo).to.not.be.null;
		const repoStr = await gh.createRepo(REPONAME);
		Log.test("Repo created; str: " + repoStr);
		expect(repoStr).to.not.be.undefined;
		expect(repoStr).to.contain("classytest/TESTrepo1"); // creation successful

		Log.test("Checking teams on repo");
		const teamsOnRepo = await gh.getTeamsOnRepo(REPONAME);
		Log.test("Teams on repo: " + JSON.stringify(teamsOnRepo));
		expect(teamsOnRepo).to.be.an("array");
		expect(teamsOnRepo).to.have.length(0);

		Log.test("Creating team");
		const githubTeam = await gh.createTeam(TEAMNAME, "push");
		Log.test("Team created: " + JSON.stringify(githubTeam));
		expect(githubTeam.teamName).to.be.equal(TEAMNAME);
		expect(githubTeam.githubTeamNumber).to.be.an("number");
		expect(githubTeam.githubTeamNumber > 0).to.be.true;

		Log.test("Getting team name");
		const team = await gh.getTeamByName(TEAMNAME);
		Log.test("Team name: " + TEAMNAME);
		expect(team.teamName).to.be.an("string");
		expect(team.teamName).to.be.equal(TEAMNAME);

		// const teamSuccess = await gh.addTeamToRepo(teamNum, REPONAME, "push");
		const teamSuccess = await gh.addTeamToRepo(TEAMNAME, REPONAME, "push");
		Log.test("Added team to repo: " + JSON.stringify(teamSuccess));
		expect(teamSuccess.githubTeamNumber).to.be.greaterThan(0);
		expect((await gh.getTeamsOnRepo(REPONAME)).map((t) => t.teamName)).to.include(TEAMNAME);

		// and back off again: this is what un-releasing a repo does
		Log.test("Removing team from repo");
		const removed = await gh.removeTeamFromRepo(TEAMNAME, REPONAME);
		expect(removed).to.be.true;
		expect((await gh.getTeamsOnRepo(REPONAME)).map((t) => t.teamName)).to.not.include(TEAMNAME);

		// a team GitHub does not have has nothing to detach; false rather than an error, because the
		// database is simply ahead of the org
		expect(await gh.removeTeamFromRepo(TestHarness.INVALIDTEAMNAME, REPONAME)).to.be.false;
	});

	it("Should be able to clone a source repo into a newly created repository.", async function () {
		const start = Date.now();
		const targetUrl =
			Config.getInstance().getProp(ConfigKey.githubHost) + "/" + Config.getInstance().getProp(ConfigKey.org) + "/" + REPONAME;
		// keep a random repo public here so that all Github instances can work with cloning this:
		const importUrl = Config.getInstance().getProp(ConfigKey.githubHost) + "/classytest/" + TestHarness.REPONAMEREAL_TESTINGSAMPLE;

		const output = await gh.importRepoFS(importUrl, targetUrl);
		expect(output).to.be.true;

		Log.test("Full clone took: " + Util.took(start));
	}).timeout(120 * 1000); // 2 minutes

	it("Should be able to clone a source repository, and select files to create a new repository.", async function () {
		const tc: TeamController = new TeamController();
		const rc: RepositoryController = new RepositoryController();
		const dc: DeliverablesController = new DeliverablesController();
		const pc: PersonController = new PersonController();

		// get some persons
		const p1 = await pc.getPerson(TestHarness.USER1.id);
		const p2 = await pc.getPerson(TestHarness.USER2.id);
		expect(p1).to.not.be.null;
		expect(p2).to.not.be.null;

		// get the deliverable
		const deliv = await dc.getDeliverable(TestHarness.DELIVID0);
		expect(deliv).to.not.be.null;

		// create the team
		const team = await tc.createTeam(TestHarness.TEAMNAME3, deliv, [p1, p2], {});
		expect(team).to.not.be.null;

		// create the repository
		const repo = await rc.createRepository(REPONAME3, deliv, [team], {});
		expect(repo).to.not.be.null;
		const val = await gh.createRepo(REPONAME3);
		const newName =
			Config.getInstance().getProp(ConfigKey.githubHost) + "/" + Config.getInstance().getProp(ConfigKey.org) + "/" + REPONAME3;
		const githubHost = Config.getInstance().getProp(ConfigKey.githubHost);
		expect(val).to.equal(newName);

		// perform the import
		const start = Date.now();
		const targetUrl =
			Config.getInstance().getProp(ConfigKey.githubHost) + "/" + Config.getInstance().getProp(ConfigKey.org) + "/" + REPONAME3;
		const importUrl = githubHost + "/classytest/" + TestHarness.REPONAMEREAL_TESTINGSAMPLE;
		const selectedFiles = TestHarness.REPOSEEDFILEREAL_TESTINGSAMPLE;
		const output = await gh.importRepoFS(importUrl, targetUrl, selectedFiles);
		expect(output).to.be.true;

		Log.test("Partial clone took: " + Util.took(start));
	}).timeout(120 * 1000);

	it("Should be able to clone a source repository given various import URLs", async function () {
		const githubHost = Config.getInstance().getProp(ConfigKey.githubHost);
		const targetUrl =
			Config.getInstance().getProp(ConfigKey.githubHost) + "/" + Config.getInstance().getProp(ConfigKey.org) + "/" + REPONAME3;

		const importTests: Array<[string, string]> = [
			// Should support a trailing .git
			[TestHarness.REPONAMEREAL_TESTINGSAMPLE + ".git", undefined],
			// Should support importing from a subdirectory
			[TestHarness.REPONAMEREAL_TESTINGSAMPLE + ".git:" + TestHarness.REPOSUBDIRREAL_TESTINGSAMPLE, undefined],
			// Should support a subdirectory with "/" on either side
			[TestHarness.REPONAMEREAL_TESTINGSAMPLE + ".git:/" + TestHarness.REPOSUBDIRREAL_TESTINGSAMPLE + "/", undefined],
			// Should support a subdirectory with a seedFile
			[
				TestHarness.REPONAMEREAL_TESTINGSAMPLE + ".git:" + TestHarness.REPOSUBDIRREAL_TESTINGSAMPLE,
				TestHarness.REPOSUBDIRSEEDFILEREAL_TESTINGSAMPLE,
			],
			// Should support importing from a branch
			[TestHarness.REPONAMEREAL_TESTINGSAMPLE + ".git#" + TestHarness.REPOBRANCHREAL_TESTINGSAMPLE, undefined],
			// Should support importing from a branch with a seedFile
			[TestHarness.REPONAMEREAL_TESTINGSAMPLE + ".git#" + TestHarness.REPOBRANCHREAL_TESTINGSAMPLE, "FILE.txt"],
			// Should support importing from a subdir on a branch
			[
				TestHarness.REPONAMEREAL_TESTINGSAMPLE +
					".git#" +
					TestHarness.REPOBRANCHREAL_TESTINGSAMPLE +
					":" +
					TestHarness.REPOSUBDIRREAL_TESTINGSAMPLE,
				undefined,
			],
			// Should support importing from a subdir on a branch with a seedFile
			[
				TestHarness.REPONAMEREAL_TESTINGSAMPLE +
					".git#" +
					TestHarness.REPOBRANCHREAL_TESTINGSAMPLE +
					":" +
					TestHarness.REPOSUBDIRREAL_TESTINGSAMPLE,
				"BRANCH_NESTED.txt",
			],
		];

		for (const importTest of importTests) {
			// Delete existing repo
			const deleted = await gh.deleteRepo(REPONAME3);
			expect(deleted).to.be.true;
			// Recreate repo
			const created = await gh.createRepo(REPONAME3);
			expect(created).to.equal(targetUrl);

			// perform the import
			const [importRepo, selectedFiles] = importTest;
			const importUrl = `${githubHost}/classytest/${importRepo}`;

			const start = Date.now();
			const output = await gh.importRepoFS(importUrl, targetUrl, selectedFiles);
			expect(output).to.be.true;

			Log.test(`Clone of ${importRepo} took`, Util.took(start));
		}
	}).timeout(60 * 1000 * 10);

	it("Should be able to soft-write a file to a repo, where the file does not exist.", async function () {
		const targetUrl =
			Config.getInstance().getProp(ConfigKey.githubHost) + "/" + Config.getInstance().getProp(ConfigKey.org) + "/" + REPONAME3;

		const success = await gh.writeFileToRepo(targetUrl, "test_file.txt", "hello world!");
		expect(success).to.be.true;
	}).timeout(2 * TIMEOUT);

	it("Should be able to hard-write a file to a repo, where the file does not exist.", async function () {
		const targetUrl =
			Config.getInstance().getProp(ConfigKey.githubHost) + "/" + Config.getInstance().getProp(ConfigKey.org) + "/" + REPONAME3;

		const success = await gh.writeFileToRepo(targetUrl, "test_file2.txt", "hello world!", true);
		expect(success).to.be.true;
	}).timeout(2 * TIMEOUT);

	it("Should be able to hard-write a file to a repo, where the file does exist.", async function () {
		const targetUrl =
			Config.getInstance().getProp(ConfigKey.githubHost) + "/" + Config.getInstance().getProp(ConfigKey.org) + "/" + REPONAME3;

		const success = await gh.writeFileToRepo(targetUrl, "test_file.txt", "hello world2!", true);
		expect(success).to.be.true;
	}).timeout(2 * TIMEOUT);

	it("Should not be able to soft-write a file to a repo that does not exist.", async function () {
		const success = await gh.writeFileToRepo("invalidurl.com", "test_file2.txt", "hello world!");
		expect(success).to.be.false;
	}).timeout(2 * TIMEOUT);

	it("Should not be able to hard-write a file to a repo that does not exist.", async function () {
		const success = await gh.writeFileToRepo("invalidurl.com", "test_file2.txt", "hello world!", true);
		expect(success).to.be.false;
	}).timeout(2 * TIMEOUT);

	/**
	 * This test is terrible, but gets the coverage tools to stop complaining.
	 */
	it("Should make sure that actions can actually fail.", async function () {
		if (1 > 0) {
			// terrible skip
			return;
		}
		const old = (gh as any).gitHubAuthToken;
		(gh as any).gitHubAuthToken = "FOOFOOFOO";

		try {
			await gh.createRepo("INVALIDREPONAME");
		} catch (_err) {
			// expected
		}

		try {
			await gh.deleteRepo("INVALIDREPONAME");
		} catch (_err) {
			// expected
		}

		try {
			await gh.listRepos();
		} catch (_err) {
			// expected
		}

		try {
			await gh.createTeam("INVALIDTEAMNAMER", "push");
		} catch (_err) {
			// expected
		}

		try {
			await gh.getTeamNumber("INVALIDTEAMNAMER");
		} catch (_err) {
			// expected
		}

		try {
			await gh.deleteTeam("team_" + Date.now());
		} catch (_err) {
			// expected
		}

		try {
			// await gh.addTeamToRepo(-1, "INVALIDREPONAME", "push");
			await gh.addTeamToRepo("INVALIDTEAMNAME", "INVALIDREPONAME", "push");
		} catch (_err) {
			// expected
		}

		try {
			await gh.addMembersToTeam("INVALIDTEAMNAME", ["INVALIDPERSONNAME"]);
		} catch (_err) {
			// expected
		}

		try {
			await gh.listTeams();
		} catch (_err) {
			// expected
		}

		try {
			await gh.listWebhooks("INVALIDREPONAME");
		} catch (_err) {
			// expected
		}

		try {
			await gh.addWebhook("INVALIDREPONAME", "INVALIDENDPOINT");
		} catch (_err) {
			// expected
		}

		try {
			await gh.importRepoFS("https://localhost", "https://localhost");
		} catch (_err) {
			// expected
		}

		Log.test("after expected fail");
		(gh as any).gitHubAuthToken = old; // restore token
	}).timeout(TIMEOUT);

	it("Should be able to create a repo, a team, link, and set permissions", async function () {
		const githubTeam = await gh.createTeam(TEAMNAME, "push");
		expect(githubTeam.teamName).to.be.equal(TEAMNAME);
		expect(githubTeam.githubTeamNumber).to.be.an("number");
		expect(githubTeam.githubTeamNumber > 0).to.be.true;

		// Expects adding members to work
		const addMembers = await gh.addMembersToTeam(githubTeam.teamName, [TestHarness.GITHUB1.github, TestHarness.GITHUB2.github]);
		expect(addMembers).to.not.be.null;

		// const teamNum = await gh.getTeamNumber(githubTeam.teamName);
		// const teamAdd = await gh.addTeamToRepo(teamNum, REPONAME, "push");
		const teamAdd = await gh.addTeamToRepo(TEAMNAME, REPONAME, "push");
		expect(teamAdd).to.not.be.null;

		// const staffTeamNumber = await gh.getTeamNumber("staff");
		// const staffAdd = await gh.addTeamToRepo(staffTeamNumber, REPONAME, "push");
		const staffAdd = await gh.addTeamToRepo("staff", REPONAME, "push");
		expect(staffAdd).to.not.be.null;
		const permissionEdit = await gh.setRepoPermission(REPONAME, "pull");
		expect(permissionEdit).to.be.true;
	}).timeout(TIMEOUT);

	it("Should not be able to change permissions of a repo that does not exist.", async function () {
		const permissionEdit = await gh.setRepoPermission(TestHarness.INVALIDREPONAME, "pull");
		expect(permissionEdit).to.be.false;
	}).timeout(TIMEOUT);

	it("Should not be able to change permissions of a repo to an invalid value.", async function () {
		let permissionEdit = null;
		let ex = null;
		try {
			permissionEdit = await gh.setRepoPermission(TestHarness.REPONAME1, "invalidvalue");
		} catch (err) {
			ex = err;
		}
		expect(permissionEdit).to.be.null;
		expect(ex).to.not.be.null;
	}).timeout(TIMEOUT);

	// this test was not failing for the right reasons and was disabled until we can figure out what is going on
	// it("Should not be able to bulk edit permissions to admins", async function() {
	//     const githubTeam = await gh.teamCreate(TEAMNAME, "push");
	//     expect(githubTeam.teamName).to.be.equal(TEAMNAME);
	//     expect(githubTeam.githubTeamNumber).to.be.an("number");
	//     expect(githubTeam.githubTeamNumber > 0).to.be.true;
	//
	//     // Expects adding members to work
	//     const addMembers = await gh.addMembersToTeam(githubTeam.teamName, githubTeam.githubTeamNumber,
	//         [Test.REALBOTNAME01, Test.REALUSERNAME]);
	//     expect(addMembers).to.not.be.null;
	//     const teamAdd = await gh.addTeamToRepo(githubTeam.githubTeamNumber, REPONAME, "push");
	//     expect(teamAdd).to.not.be.null;
	//
	//     const staffTeamNumber = await gh.getTeamNumber("staff");
	//     const staffAdd = await gh.addTeamToRepo(staffTeamNumber, REPONAME, "admin");
	//     expect(staffAdd).to.not.be.null;
	//     let fail = null; // only gets a value if the function returned (when it should be failing)
	//     try {
	//         fail = await gh.setRepoPermission(REPONAME, "admin");
	//     } catch (err) {
	//         // this is what should happen
	//     }
	//     expect(fail).to.be.false;
	//
	// }).timeout(TIMEOUT);

	it("Should be possible to find the teams on a repo.", async function () {
		const val = await gh.getTeamsOnRepo(TestHarness.REPONAMEREAL);
		expect(val).to.be.an("array");
		expect(val.length).to.equal(0);
	}).timeout(TIMEOUT);

	it("Should be possible to get the team from a number.", async function () {
		const teamNumber = await gh.getTeamNumber(TEAMNAME);
		expect(teamNumber).to.be.greaterThan(0);

		const val = await gh.getTeam(teamNumber);
		expect(val).to.be.an("object");
		expect(val.githubTeamNumber).to.equal(teamNumber);
		expect(val.teamName).to.equal(TEAMNAME);
	}).timeout(TIMEOUT);

	it("Should not be possible to get the team that does not exist.", async function () {
		let res: any = "exists";
		let ex = null;
		try {
			res = await gh.getTeam(-1337);
		} catch (err) {
			ex = err;
		}
		expect(res).to.be.null; // non-existant should return null
		expect(ex).to.be.null;
	}).timeout(TIMEOUT);

	it("Should not be possible to get the team with an invalid param.", async function () {
		let res = null;
		let ex = null;
		try {
			res = await gh.getTeam(null);
		} catch (err) {
			ex = err;
		}
		expect(res).to.be.null;
		expect(ex).to.not.be.null;
	}).timeout(TIMEOUT);

	it("Should be possible to check the database.", async function () {
		let res = await GitHubActions.checkDatabase(null, null);
		expect(res).to.be.true;

		// if anything goes wrong exceptions will be thrown
		res = await GitHubActions.checkDatabase(REPONAME, TEAMNAME);
		expect(res).to.be.true;
	}).timeout(TIMEOUT);

	it("Should not be possible to simulate a webhook with the wrong params.", async function () {
		let worked = await gh.simulateWebhookComment(null, "SHA", "message");
		expect(worked).to.be.false;

		worked = await gh.simulateWebhookComment(REPONAME, null, "message");
		expect(worked).to.be.false;

		worked = await gh.simulateWebhookComment(REPONAME, "SHA", null);
		expect(worked).to.be.false;
	}).timeout(TIMEOUT);

	it("Should be possible to simulate a webhook.", async function () {
		Config.getInstance().setProp(ConfigKey.postback, true); // if postback is false, calls will always fail
		Log.test("call 1 start");
		let worked = await gh.simulateWebhookComment(TestHarness.REPONAMEREAL_POSTTEST, "SHA", "message");
		Log.test("call 1 done: " + worked);
		expect(worked).to.be.false; // SHA is not right

		let ex = null;
		try {
			let msg = "message";
			Log.test("call 2 start");
			worked = await gh.simulateWebhookComment(TestHarness.REPONAMEREAL_POSTTEST, "c35a0e5968338a9757813b58368f36ddd64b063e", msg);
			Log.test("call 2 done: " + worked);

			for (let i = 0; i < 10; i++) {
				msg = msg + msg; // make a long message
			}
			msg = msg + "\n" + msg;
			Log.test("call 3 start");
			worked = await gh.simulateWebhookComment(TestHarness.REPONAMEREAL_POSTTEST, "c35a0e5968338a9757813b58368f36ddd64b063e", msg);
			Log.test("call 3 done: " + worked);

			// NOTE: worked not checked because githubWebhook needs to be active for this to work
			// expect(worked).to.be.true;
			expect(worked).to.not.be.null;
		} catch (err) {
			ex = err;
		}
		expect(ex).to.be.null; // at least do not throw an exception
	}).timeout(TIMEOUT);

	it("Should not be possible to make a comment with invalid params.", async function () {
		let worked = await gh.makeComment(null, "message");
		expect(worked).to.be.false;

		worked = await gh.makeComment("URL", null);
		expect(worked).to.be.false;
	}).timeout(TIMEOUT);

	it("Should be possible to make a comment.", async function () {
		Config.getInstance().setProp(ConfigKey.postback, true); // if postback is false, calls will always fail
		const githubAPI = Config.getInstance().getProp(ConfigKey.githubAPI);
		let msg = "message";
		let url = githubAPI + "/repos/classytest/" + TestHarness.REPONAMEREAL_POSTTEST + "/commits/INVALIDSHA/comments";
		let worked = await gh.makeComment(url, msg);
		expect(worked).to.be.false; // false because SHA is invalid

		for (let i = 0; i < 10; i++) {
			msg = msg + msg; // make a long message
		}
		msg = msg + "\n" + msg;

		url =
			githubAPI + "/repos/classytest/" + TestHarness.REPONAMEREAL_POSTTEST + "/commits/c35a0e5968338a9757813b58368f36ddd64b063e/comments";
		worked = await gh.makeComment(url, msg);
		expect(worked).to.be.true; // should have worked
	}).timeout(TIMEOUT);

	it("Should be possible to find the teams on a repo.", async function () {
		const val = await gh.getTeamsOnRepo(REPONAME);
		Log.test("listed teams: " + JSON.stringify(val));
		expect(val).to.be.an("array");
		expect(val.length).to.equal(2);

		let exists = false;
		for (const team of val) {
			if (team.teamName === "staff") {
				exists = true;
			}
		}
		expect(exists).to.be.true;

		exists = false;
		for (const team of val) {
			if (team.teamName === TestHarness.TEAMNAME1) {
				exists = true;
			}
		}
		expect(exists).to.be.true;
	}).timeout(TIMEOUT);

	// function getProjectPrefix(): string {
	//     return "TEST__X__secap_";
	// }

	// function getTeamPrefix() {
	//     return "TEST__X__t_";
	// }

	async function deleteStale(): Promise<true> {
		Log.test("GitHubActionSpec::deleteStale() - start");
		const start = Date.now();

		let repos = await gh.listRepos();
		expect(repos).to.be.an("array");
		// expect(repos.length > 0).to.be.true; // test org can be empty

		// delete test repos if needed
		for (const repo of repos) {
			for (const r of TESTREPONAMES) {
				if (repo.repoName === r) {
					Log.info("Removing stale repo: " + repo.repoName);
					await gh.deleteRepo(r);
					await Util.delay(DELAY_SHORT);
					// expect(val).to.be.true;
				}
			}
		}

		repos = await gh.listRepos();
		// delete test repos if needed
		for (const repo of repos) {
			Log.info("Evaluating repo: " + repo.repoName);
			if (repo.repoName.indexOf("TEST__X__") === 0 || repo.repoName.startsWith(REPONAME) || repo.repoName.endsWith("_grades")) {
				Log.info("Removing stale repo: " + repo.repoName);
				await gh.deleteRepo(repo.repoName);
				// expect(val).to.be.true;
				const teamName = repo.repoName.substr(15);
				Log.info("Adding stale team name: " + repo.repoName);
				TESTTEAMNAMES.push(teamName);
			}
		}

		// delete teams if needed
		const teams = await gh.listTeams();
		expect(teams).to.be.an("array");
		// expect(teams.length > 0).to.be.true; // can have 0 teams
		Log.test("All Teams: " + JSON.stringify(teams));
		Log.test("Stale Teams: " + JSON.stringify(TESTTEAMNAMES));
		for (const team of teams) {
			// Log.info("Evaluating team: " + JSON.stringify(team));
			let done = false;
			for (const t of TESTTEAMNAMES) {
				if (team.teamName === t) {
					Log.test("Removing stale team: " + team.teamName);
					// await gh.deleteTeam(team.teamNumber);
					await gh.deleteTeam(team.teamName);
					await Util.delay(DELAY_SHORT);
					done = true;
				}
			}
			if (done === false) {
				if (team.teamName.startsWith(TEAMNAME) === true) {
					Log.test("Removing stale team: " + team.teamName);
					// await gh.deleteTeam(team.teamNumber);
					await gh.deleteTeam(team.teamName);
					await Util.delay(DELAY_SHORT);
				}
			}
		}
		Log.test("GitHubActionSpec::deleteStale() - done; took: " + Util.took(start));
		return true;
	}
});
