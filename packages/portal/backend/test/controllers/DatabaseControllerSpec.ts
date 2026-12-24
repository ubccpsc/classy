import { expect } from "chai";
import "mocha";

import { DatabaseController } from "@backend/controllers/DatabaseController";
import { PersonKind, RepoStatus } from "@backend/Types";
import Config, { ConfigKey } from "@common/Config";
import Log from "@common/Log";
import { TestHarness } from "@common/TestHarness";

import "@common/GlobalSpec"; // load first

/**
 * This suite seems like a lot of boilerplate, but is crucial to make sure the
 * datastore works correctly in case we need to swap to something else in the
 * future (e.g., not mongo).
 *
 * While all the other tests implicitly hit this, it would be nice to know
 * directly if we have a datastore problem.
 *
 */
describe("DatabaseController", () => {
	let dc: DatabaseController;

	before(async () => {
		await TestHarness.suiteBefore("DatabaseController");
	});

	beforeEach(() => {
		dc = DatabaseController.getInstance();
	});

	after(async () => {
		TestHarness.suiteAfter("DatabaseController");
	});

	it("Should not create the unique id index over a collection that already has duplicate ids.", async () => {
		// createIndex(unique) would fail on such a collection; the guard reports the ids instead and
		// carries on, and the index comes back once the duplicates are gone. Done on the repositories
		// collection, which is empty when this suite starts.
		const coll = await dc.getCollection("repositories");
		const indexNames = async (): Promise<string[]> => (await coll.indexes()).map((idx: any) => idx.name);
		expect(await indexNames(), "setup: the index is normally there").to.include("uniqueId");

		await coll.dropIndex("uniqueId");
		await coll.insertMany([
			{ id: "dupeRepo", delivId: "d0" },
			{ id: "dupeRepo", delivId: "d1" },
		]);
		try {
			await (dc as any).ensureUniqueIdIndexes();
			expect(await indexNames(), "not created over duplicates").to.not.include("uniqueId");
			expect(await coll.countDocuments({ id: "dupeRepo" }), "and nothing is deleted to make room for it").to.equal(2);
		} finally {
			await coll.deleteMany({ id: "dupeRepo" });
		}

		await (dc as any).ensureUniqueIdIndexes();
		expect(await indexNames(), "restored once the duplicates are gone").to.include("uniqueId");
	});

	it("Should return every watermark of one job kind, and only that kind.", async () => {
		await dc.writeJobWatermark({ kind: "kind-a", key: "1", syncedAt: 1 });
		await dc.writeJobWatermark({ kind: "kind-a", key: "2", syncedAt: 2 });
		await dc.writeJobWatermark({ kind: "kind-b", key: "1", syncedAt: 3 });

		const marks = await dc.getJobWatermarks("kind-a");
		expect(marks.map((mark) => mark.key).sort()).to.deep.equal(["1", "2"]);
		expect(marks.every((mark) => mark.kind === "kind-a")).to.equal(true);
		expect(await dc.getJobWatermarks("kind-c")).to.deep.equal([]);
	});

	it("Should index watermarks by the kind and key they are looked up and saved by.", async () => {
		const coll = await dc.getCollection("jobWatermarks");
		const index = (await coll.indexes()).find((i: any) => i.name === "kindKey");
		expect(index, "the kindKey index must exist").to.not.be.undefined;
		expect(index.key).to.deep.equal({ kind: 1, key: 1 });
	});

	function expectEmptyArray(records: any) {
		expect(records).to.not.be.null;
		expect(records).to.be.an("array");
		expect(records).to.have.lengthOf(0);
	}

	it("Should not be able to get an invalid person by id.", async () => {
		const person = await dc.getPerson(TestHarness.INVALIDUSER1.id);
		expect(person).to.be.null;
	});

	it("Should not fail when deleting a null person.", async () => {
		const res = await dc.deletePerson(null);
		expect(res).to.be.false;
	});

	it("Should not be able to get an invalid person by githubId.", async () => {
		const person = await dc.getGitHubPerson(TestHarness.INVALIDUSER1.github);
		expect(person).to.be.null;
	});

	it("Should not be able to get an invalid deliverable by id.", async () => {
		const deliv = await dc.getDeliverable("invalidDelivId");
		expect(deliv).to.be.null;
	});

	it("Should not be able to get an invalid repo by id.", async () => {
		const repo = await dc.getRepository("invalidRepoId");
		expect(repo).to.be.null;
	});

	it("Should not fail when deleting a null repository.", async () => {
		const res = await dc.deleteRepository(null);
		expect(res).to.be.false;
	});

	it("Should not be able to get an invalid team by id.", async () => {
		const team = await dc.getTeam("invalidTeamId");
		expect(team).to.be.null;
	});

	it("Should not fail when deleting a null team.", async () => {
		const res = await dc.deleteTeam(null);
		expect(res).to.be.false;
	});

	it("Should not be able to get an invalid auth by personId.", async () => {
		const auth = await dc.getAuth(TestHarness.INVALIDUSER1.id);
		expect(auth).to.be.null;
	});

	it("Should not fail when deleting a null auth.", async () => {
		const res = await dc.deleteAuth(null);
		expect(res).to.be.false;
	});

	it("Should not be able to get an invalid result.", async () => {
		const result = await dc.getResult("invalidDeliv", "invalidRepo", "invalidSHA" + Date.now(), null);
		expect(result).to.be.null;
	});

	it("Should not be able to get an invalid result URL.", async () => {
		const result = await dc.getResultFromURL("invalidURL" + Date.now(), TestHarness.DELIVID0);
		expect(result).to.be.null;
	});

	it("Should not be able to get an invalid grade.", async () => {
		const grade = await dc.getGrade(TestHarness.INVALIDUSER1.id, "invalidDeliv");
		expect(grade).to.be.null;
	});

	it("Should not be able to get a course record when it has not been stored.", async () => {
		const cr = await dc.getCourseRecord();
		expect(cr).to.be.null;
	});

	it("Should be able to get a list of repositories when there are none.", async () => {
		const repos = await dc.getRepositories();
		expectEmptyArray(repos);
	});

	it("Should be able to get a list of deliverables when there are none.", async () => {
		const delivs = await dc.getDeliverables();
		expectEmptyArray(delivs);
	});

	it("Should be able to get a list of grades when there are none.", async () => {
		const grades = await dc.getGrades();
		expectEmptyArray(grades);
	});

	it("Should be able to get a list of teams when there are none.", async () => {
		const teams = await dc.getTeams();
		expect(teams).to.have.lengthOf(3); // default teams: "admin", "staff", "students"
		// expectEmptyArray(teams);
	});

	it("Should be able to get a list of people when there are none.", async () => {
		const people = await dc.getPeople();
		expectEmptyArray(people);
	});

	it("Should be able to get a list of results when there are none.", async () => {
		const results = await dc.getAllResults();
		expectEmptyArray(results);
	});

	it("Should be able to get a list of feedback when there are none.", async () => {
		const results = await dc.getLatestFeedbackGiven("c1", "project_team123", "standard");
		expectEmptyArray(results);
	});

	it("Should be able to get a list teams for a person who is invalid.", async () => {
		const teams = await dc.getTeamsForPerson(TestHarness.INVALIDUSER1.id);
		expectEmptyArray(teams);
	});

	it("Should be able to get a list repositories for a person who is invalid.", async () => {
		const teams = await dc.getRepositoriesForPerson(TestHarness.INVALIDUSER1.id);
		expectEmptyArray(teams);
	});

	// write new course record
	it("Should be able to write a course record.", async () => {
		const cr = TestHarness.createCourseRecord();
		const res = await dc.writeCourseRecord(cr);
		expect(res).to.be.true;
	});

	// read course record
	it("Should be able to read a course record.", async () => {
		const courseId = Config.getInstance().getProp(ConfigKey.name);

		const res = await dc.getCourseRecord();
		Log.test(JSON.stringify(res));
		expect(res).to.not.be.null;
		expect(res.id).to.equal(courseId);
	});

	// update course record
	it("Should be able to update the course record.", async () => {
		const courseId = Config.getInstance().getProp(ConfigKey.name);

		let res = await dc.getCourseRecord();
		expect(res.id).to.equal(courseId);
		expect(res.defaultDeliverableId).to.be.null;
		expect((res.custom as any).foo).to.be.undefined;

		(res.custom as any).foo = true;
		res.defaultDeliverableId = TestHarness.DELIVID0;
		const worked = await dc.writeCourseRecord(res);
		expect(worked).to.be.true;

		res = await dc.getCourseRecord();
		expect(res.id).to.equal(courseId);
		expect(res.defaultDeliverableId).to.equal(TestHarness.DELIVID0);
		expect((res.custom as any).foo).to.be.true;
	});

	// write new deliverable
	it("Should be able to write a deliverable.", async () => {
		const record = TestHarness.createDeliverable(TestHarness.DELIVID0);
		const res = await dc.writeDeliverable(record);
		expect(res).to.be.true;
	});

	// read deliverable
	it("Should be able to read a deliverable.", async () => {
		const res = await dc.getDeliverable(TestHarness.DELIVID0);
		Log.test(JSON.stringify(res));
		expect(res).to.not.be.null;
		expect(res.id).to.equal(TestHarness.DELIVID0);
	});

	// update deliverable
	it("Should be able to update a deliverable.", async () => {
		let res = await dc.getDeliverable(TestHarness.DELIVID0);
		expect(res).to.not.be.null;
		expect(res.id).to.equal(TestHarness.DELIVID0);
		expect(res.visibleToStudents).to.be.true;
		expect((res.custom as any).foo).to.be.undefined;

		(res.custom as any).foo = true;
		res.visibleToStudents = false;
		const worked = await dc.writeDeliverable(res);
		expect(worked).to.be.true;

		res = await dc.getDeliverable(TestHarness.DELIVID0);
		expect(res).to.not.be.null;
		expect(res.id).to.equal(TestHarness.DELIVID0);
		expect(res.visibleToStudents).to.be.false;
		expect((res.custom as any).foo).to.be.true;
	});

	// write new person
	it("Should be able to write a person.", async () => {
		const record = TestHarness.createPerson(TestHarness.USER1.id, TestHarness.USER1.csId, TestHarness.USER1.github, PersonKind.STUDENT);
		const res = await dc.writePerson(record);
		expect(res).to.be.true;
	});

	// read person
	it("Should be able to read a person.", async () => {
		const res = await dc.getPerson(TestHarness.USER1.id);
		Log.test(JSON.stringify(res));
		expect(res).to.not.be.null;
		expect(res.id).to.equal(TestHarness.USER1.id);
	});

	// delete person
	it("Should be able to delete a person.", async () => {
		let res = await dc.getPerson(TestHarness.USER1.id);
		expect(res).to.not.be.null;
		expect(res.id).to.equal(TestHarness.USER1.id);

		const worked = await dc.deletePerson(res);
		expect(worked).to.be.true;

		// verify they are deleted
		res = await dc.getPerson(TestHarness.USER1.id);
		expect(res).to.be.null;
	});

	// update person
	it("Should be able to update a person.", async () => {
		// get the person in there
		const record = TestHarness.createPerson(TestHarness.USER1.id, TestHarness.USER1.csId, TestHarness.USER1.github, PersonKind.STUDENT);
		await dc.writePerson(record);

		let res = await dc.getPerson(TestHarness.USER1.id);
		expect(res).to.not.be.null;
		expect(res.id).to.equal(TestHarness.USER1.id);
		expect(res.githubId).to.equal(TestHarness.USER1.github);
		expect((res.custom as any).foo).to.be.undefined;

		(res.custom as any).foo = true;
		res.githubId = "newGHid";
		const worked = await dc.writePerson(res);
		expect(worked).to.be.true;

		res = await dc.getPerson(TestHarness.USER1.id);
		expect(res).to.not.be.null;
		expect(res.id).to.equal(TestHarness.USER1.id);
		expect(res.githubId).to.equal("newGHid");
		expect((res.custom as any).foo).to.be.true;
	});

	// write new team
	it("Should be able to write a team.", async () => {
		// prep
		const p2 = TestHarness.createPerson(TestHarness.USER2.id, TestHarness.USER2.csId, TestHarness.USER2.github, PersonKind.STUDENT);
		let res = await dc.writePerson(p2);
		expect(res).to.be.true;

		const team = await TestHarness.createTeam(TestHarness.TEAMNAME1, TestHarness.DELIVID0, [TestHarness.USER1.id, TestHarness.USER2.id]);
		res = await dc.writeTeam(team);
		expect(res).to.be.true;
	});

	// read team
	it("Should be able to read a team.", async () => {
		const res = await dc.getTeam(TestHarness.TEAMNAME1);
		Log.test(JSON.stringify(res));
		expect(res).to.not.be.null;
		expect(res.id).to.equal(TestHarness.TEAMNAME1);
	});

	// delete team
	it("Should be able to delete a team.", async () => {
		let res = await dc.getTeam(TestHarness.TEAMNAME1);
		expect(res).to.not.be.null;
		expect(res.id).to.equal(TestHarness.TEAMNAME1);

		const worked = await dc.deleteTeam(res);
		expect(worked).to.be.true;

		// verify they are deleted
		res = await dc.getTeam(TestHarness.TEAMNAME1);
		expect(res).to.be.null;
	});

	// update team
	it("Should be able to update a team.", async () => {
		// get the person in there
		const team = await TestHarness.createTeam(TestHarness.TEAMNAME1, TestHarness.DELIVID0, [TestHarness.USER1.id, TestHarness.USER2.id]);
		await dc.writeTeam(team);

		let res = await dc.getTeam(TestHarness.TEAMNAME1);
		expect(res).to.not.be.null;
		expect(res.id).to.equal(TestHarness.TEAMNAME1);
		expect(res.URL).to.equal(null);
		expect((res.custom as any).foo).to.be.undefined;

		(res.custom as any).foo = true;
		res.URL = "newURL";
		const worked = await dc.writeTeam(res);
		expect(worked).to.be.true;

		res = await dc.getTeam(TestHarness.TEAMNAME1);
		expect(res).to.not.be.null;
		expect(res.id).to.equal(TestHarness.TEAMNAME1);
		expect(res.URL).to.equal("newURL");
		expect((res.custom as any).foo).to.be.true;
	});

	// write new repo
	it("Should be able to write a repository.", async () => {
		// prep
		// const p2 = Test.createPerson(Test.USER2.id, Test.USER2.csId, Test.USER2.github, "student");
		// let res = await dbc.writePerson(p2);
		// expect(res).to.be.true;

		const repo = await TestHarness.createRepository(TestHarness.REPONAME1, TestHarness.DELIVID0, TestHarness.TEAMNAME1);
		const worked = await dc.writeRepository(repo);
		expect(worked).to.be.true;
	});

	// read repo
	it("Should be able to read a repository.", async () => {
		const res = await dc.getRepository(TestHarness.REPONAME1);
		Log.test(JSON.stringify(res));
		expect(res).to.not.be.null;
		expect(res.id).to.equal(TestHarness.REPONAME1);
	});

	// delete repo
	it("Should be able to delete a repository.", async () => {
		let res = await dc.getRepository(TestHarness.REPONAME1);
		expect(res).to.not.be.null;
		expect(res.id).to.equal(TestHarness.REPONAME1);

		const worked = await dc.deleteRepository(res);
		expect(worked).to.be.true;

		// verify they are deleted
		res = await dc.getRepository(TestHarness.REPONAME1);
		expect(res).to.be.null;
	});

	// update repository
	it("Should be able to update a repository.", async () => {
		// get the team in there
		const repo = await TestHarness.createRepository(TestHarness.REPONAME1, TestHarness.DELIVID0, TestHarness.TEAMNAME1);
		await dc.writeRepository(repo);

		let res = await dc.getRepository(TestHarness.REPONAME1);
		expect(res).to.not.be.null;
		expect(res.id).to.equal(TestHarness.REPONAME1);
		expect(res.URL).to.equal(null);
		expect(res.gitHubStatus).to.equal(RepoStatus.NOT_CREATED);
		expect((res.custom as any).foo).to.be.undefined;

		(res.custom as any).foo = true;
		res.URL = "newURL";
		const worked = await dc.writeRepository(res);
		expect(worked).to.be.true;

		res = await dc.getRepository(TestHarness.REPONAME1);
		expect(res).to.not.be.null;
		expect(res.id).to.equal(TestHarness.REPONAME1);
		expect(res.URL).to.equal("newURL");
		expect((res.custom as any).foo).to.be.true;
	});

	// write & read result
	it("Should refuse to clear data unless the instance is the test configuration.", async () => {
		// the ConfigKey.name is the only thing keeping the db from being erased
		const config = Config.getInstance();
		const originalName = config.getProp(ConfigKey.name);

		// seed something we can prove survived
		const person = TestHarness.createPerson("clearDataGuard_" + Date.now(), "csid", "githubid", PersonKind.STUDENT);
		await dc.writePerson(person);
		expect(await dc.getPerson(person.id), "fixture person was not written").to.not.be.null;

		let ex: Error = null;
		try {
			config.setProp(ConfigKey.name, "cs310"); // a real course name, i.e. NOT classytest
			await dc.clearData();
		} catch (err) {
			ex = err;
		} finally {
			// restore before asserting; leaving this wrong would let a later suite wipe the wrong db
			config.setProp(ConfigKey.name, originalName);
		}

		expect(ex, "clearData did not throw for a non-test configuration").to.not.be.null;
		expect(ex.message).to.contain("can only be called on test configurations");

		// nothing was deleted before it threw
		expect(await dc.getPerson(person.id), "clearData deleted data despite refusing to run").to.not.be.null;
		expect(config.getProp(ConfigKey.name), "config name was not restored").to.equal(originalName);
	});

	it("Should still write a grade whose person does not exist, but warn about it.", async () => {
		const grade = TestHarness.createGrade("personThatDoesNotExist_" + Date.now(), TestHarness.DELIVID0, 50);
		const worked = await dc.writeGrade(grade);
		expect(worked, "grade for an unknown person was silently dropped").to.be.true;

		const read = await dc.getGrade(grade.personId, grade.delivId);
		expect(read, "grade was not readable after write").to.not.be.null;
		expect(read.personId).to.equal(grade.personId);
	});

	it("Should be able to write and read a result.", async () => {
		// this test seems like it is tangling a lot of things together, but the backend implementation
		// for most of these convenience methods defer to one another so this is a reasonable sanity check.

		let res = await dc.getAllResults();
		expect(res).to.have.lengthOf(0);

		res = await dc.getResultsForRepo(TestHarness.REPONAME1);
		expect(res).to.have.lengthOf(0);

		res = await dc.getResultsForDeliverable(TestHarness.DELIVID0);
		expect(res).to.have.lengthOf(0);

		res = await dc.getBestResults(TestHarness.DELIVID0);
		expect(res).to.have.lengthOf(0);

		// add a record
		const newRes = await TestHarness.createResult(TestHarness.DELIVID0, TestHarness.REPONAME1, [TestHarness.USER1.id], 70);
		await dc.writeResult(newRes);

		// make sure it can be found
		res = await dc.getAllResults();
		expect(res).to.have.lengthOf(1);

		res = await dc.getResultsForRepo(TestHarness.REPONAME1);
		expect(res).to.have.lengthOf(1);

		res = await dc.getBestResults(TestHarness.DELIVID0);
		expect(res).to.have.lengthOf(1);

		res = await dc.getResultsForDeliverable(TestHarness.DELIVID0);
		expect(res).to.have.lengthOf(1);

		// inspect result to make sure it is reasonable
		expect(res[0].delivId).to.equal(TestHarness.DELIVID0);
		expect(res[0].repoId).to.equal(TestHarness.REPONAME1);
		expect(res[0].output.report.scoreOverall).to.equal(70);
		const url = res[0].commitURL;
		const sha = res[0].commitSHA;

		let singleRes = await dc.getResultFromURL(url, TestHarness.DELIVID0);
		expect(singleRes).to.not.be.null;
		expect(singleRes.commitSHA).to.equal(sha);

		singleRes = await dc.getResult(TestHarness.DELIVID0, TestHarness.REPONAME1, sha, null);
		expect(singleRes).to.not.be.null;
		expect(singleRes.commitSHA).to.equal(sha);
	});

	// write new grade

	// read existing course record
	// read existing deliverable
	// read existing person
	// read existing team
	// read existing repo
	// read existing result
	// read existing grade

	// write existing course record
	// write existing deliverable
	// write existing person
	// write existing team
	// write existing repo
	// write existing result
	// write existing grade

	// repos for person with existing person
	// teams for person with existing person

	// delete existing auth
	// delete existing repo
	// delete existing team
	// delete existing person
});
