import { expect } from "chai";
import * as fs from "fs-extra";
import "mocha";

import { DatabaseController } from "@backend/controllers/DatabaseController";
import { DeliverablesController } from "@backend/controllers/DeliverablesController";
import { RepositoryController } from "@backend/controllers/RepositoryController";
import BackendServer from "@backend/server/BackendServer";
import { AuditLabel, RepoStatus } from "@backend/Types";
import Config, { ConfigKey } from "@common/Config";
import Log from "@common/Log";
import { TestHarness } from "@common/TestHarness";
import { ConfigTransportPayload, Payload, TeamFormationTransport } from "@common/types/PortalTypes";
import type * as http from "http";
import { get as httpGet } from "http";
import request from "supertest";

describe("General Routes", function () {
	let app: http.Server = null; // fastify exposes the raw Node server; supertest attaches to that

	let server: BackendServer = null;

	let ADMINRESOURCEPATH: string = null;
	let STAFFRESOURCEPATH: string = null;
	let STUDENTRESOURCEPATH: string = null;

	before(async () => {
		Log.test("GeneralRoutes::before - start");
		await TestHarness.suiteBefore("General Routes");
		await TestHarness.prepareAll();

		// add files for getResource
		// NOTE: if this fails in local testing, ensure your HOST_DIR and PERSIST_DIR are set appropriately
		const pDir = Config.getInstance().getProp(ConfigKey.persistDir);
		fs.ensureDirSync(pDir);

		ADMINRESOURCEPATH = pDir + "/runs/TESTID/admin/";
		STAFFRESOURCEPATH = pDir + "/runs/TESTID/staff/";
		STUDENTRESOURCEPATH = pDir + "/runs/TESTID/student/";

		fs.ensureDirSync(ADMINRESOURCEPATH);
		fs.ensureDirSync(STAFFRESOURCEPATH);
		fs.ensureDirSync(STUDENTRESOURCEPATH);

		let fName = ADMINRESOURCEPATH + "file.json";
		Log.test("GeneralRoutes::before - Creating file: " + fName);
		fs.outputJsonSync(fName, { for: "admin" });
		fName = STAFFRESOURCEPATH + "file.json";
		Log.test("GeneralRoutes::before - Creating file: " + fName);
		fs.outputJsonSync(fName, { for: "staff" });
		fName = STUDENTRESOURCEPATH + "file.json";
		Log.test("GeneralRoutes::before - Creating file: " + fName);
		fs.outputJsonSync(fName, { for: "student" });
		// TESTID is a run of a commit in REPONAME1, which USER1 is on (and USER3 is not)
		await DatabaseController.getInstance().writeResult(
			TestHarness.createResult(TestHarness.DELIVID0, TestHarness.REPONAME1, [TestHarness.USER1.id], 50, "TESTID")
		);

		// NOTE: need to start up server WITHOUT HTTPS for testing or strange errors crop up
		DatabaseController.getInstance(); // just get this done at the start
		server = new BackendServer(false);
		try {
			await server.start(); // .then(function() {
			Log.test("GeneralRoutes::before - server started");
			app = server.getServer();
		} catch (err) {
			Log.test("GeneralRoutes::before - server might already be started: " + err);
		}
	});

	after(function () {
		Log.test("GeneralRoutes::after - start");
		TestHarness.suiteAfter("General Routes");
		return server.stop();
	});

	it("Should be able to get config details", async function () {
		let response = null;
		let body: ConfigTransportPayload;
		const url = "/portal/config";
		try {
			response = await request(app).get(url);
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response.status + " -> " + JSON.stringify(body));
		const dc = new DeliverablesController();
		const studentsFormTeamDelivIds = (await dc.getAllDeliverables()).filter((d) => d.teamStudentsForm === true).map((d) => d.id);
		expect(response.status).to.equal(200);
		expect(body.success).to.not.be.undefined;
		expect(body.success.org).to.not.be.undefined;
		expect(body.success.org).to.equal(Config.getInstance().getProp(ConfigKey.org)); // valid .org usage
		expect(body.success.name).to.equal(Config.getInstance().getProp(ConfigKey.name));
		expect(body.success.githubHost).to.equal(Config.getInstance().getProp(ConfigKey.githubHost));
		expect(body.success.studentsFormTeamDelivIds.length).to.equal(4);
		expect(body.success.studentsFormTeamDelivIds).to.eql(studentsFormTeamDelivIds);
	});

	it("Should be able to get a person.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: Payload;
		const url = "/portal/person";
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(body.success).to.not.be.undefined;
		expect(body.success.id).to.equal(TestHarness.USER1.id);
		expect(body.success.githubId).to.equal(TestHarness.USER1.github);
	});

	it("Should not be able to get a person without the right token.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: Payload;
		const url = "/portal/person";
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", TestHarness.FAKETOKEN);
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body.success).to.be.undefined;
		expect(body.failure).to.not.be.undefined;
	});

	it("Should be able to get a released grade for a user.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		// prepare deliverables
		let deliv = TestHarness.getDeliverable(TestHarness.DELIVID1);
		deliv.gradesReleased = true;
		await dc.writeDeliverable(deliv);
		deliv = TestHarness.getDeliverable(TestHarness.DELIVID2);
		deliv.gradesReleased = true;
		await dc.writeDeliverable(deliv);

		let response = null;
		let body: Payload;
		const url = "/portal/grades";
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(body.success).to.not.be.undefined;
		expect(body.success.length).to.equal(2);
		expect(body.success[0].delivId).to.equal(TestHarness.DELIVID1);
		expect(body.success[0].score).to.equal(100);
		expect(body.success[1].delivId).to.equal(TestHarness.DELIVID2);
		expect(body.success[1].score).to.equal(null);
	});

	it("Should not be able to get get grades without a valid token.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: Payload;
		const url = "/portal/grades";
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", "INVALIDTOKEN");
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body.success).to.be.undefined;
		expect(body.failure).to.not.be.undefined;
		expect(body.failure.message).to.equal("Invalid credentials");
	});

	it("Should not be able to get get grades without aany tokens.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: Payload;
		const url = "/portal/grades";
		try {
			Log.test("Making request");
			response = await request(app).get(url);
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body.success).to.be.undefined;
		expect(body.failure).to.not.be.undefined;
		expect(body.failure.message).to.equal("Invalid credentials");
	});

	it("Users who have not logged in should be handled gracefully.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: Payload;
		const url = "/portal/resource/ID/student/GUID/bar/baz.txt";
		try {
			Log.test("Making request");
			response = await request(app).get(url);
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body) + "; location: " + response.headers.location);
		expect(response.status).to.equal(302); // user should be redirected to the login page

		const location = response.headers.location;
		expect(location, "no Location header on the resource redirect").to.not.be.undefined;
		expect(location).to.contain(Config.getInstance().getProp(ConfigKey.publichostname));
		expect(location, "redirect dropped the ?ref= pointer back to the resource").to.contain("?ref=");
		expect(location).to.contain("/ID/student/GUID/bar/baz.txt");
	});

	it("Invalid students should not be able to get student resources.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: Payload;
		const url = "/portal/resource/ID/student/GUID/bar/baz.txt";
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", "INVLALIDTOKEN");
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(401);
	});

	it("Students should not be able to get admin resources.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: Payload;
		const url = "/portal/resource/ID/admin/GUID/bar/baz.txt";
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(401);
	});

	it("Students should not be able to get staff resources.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: Payload;
		const url = "/portal/resource/ID/staff/GUID/bar/baz.txt";
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(401);
	});

	it("Valid student should not be able to get get a resource that does not exist.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: Payload;
		// a run of USER1's own repository (see before), so what is missing is the file
		const url = "/portal/resource/TESTID/student/NONEXISTENT/FILE.txt";
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(404);

		// the page explains the likely cause (an archived run) and how to get a new report; the
		// lstat error it used to send, with the server's filesystem path in it, is not shown
		expect(response.headers["content-type"]).to.contain("text/html");
		expect(response.text).to.contain("Report not found");
		expect(response.text).to.contain("archived");
		expect(response.text).to.contain("fresh report");
		expect(response.text).to.contain("/TESTID/student/NONEXISTENT/FILE.txt");
		expect(response.text).to.not.contain("ENOENT");
		expect(response.text).to.not.contain(Config.getInstance().getProp(ConfigKey.persistDir));
	});

	it("Student should be able to get get a student resource.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: any;
		const url = "/portal/resource/TESTID/student/file.json";
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
			Log.test("Response received: " + response.text);
			body = JSON.parse(response.text); // test files are json
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body) + "; headers: " + JSON.stringify(response.headers));
		expect(response.status).to.equal(200);
		expect(body.for).to.not.be.undefined;
		expect(body.for).to.equal("student");

		// NOTE: this branch is rs.pipe(res) -- the file is streamed, not buffered. That matters for
		// the large artifacts AutoTest produces, so assert the transfer is chunked rather than
		// content-length delimited. A REST layer that buffers the whole file would still return the
		// right bytes and pass every assertion above.
		expect(response.headers["transfer-encoding"], "resource file was not streamed").to.equal("chunked");
		// the frontend fetches these from the browser, so the CORS header has to survive the pipe
		expect(response.headers["access-control-allow-origin"]).to.equal("*");
	});

	it("Students should not be able to get the student resources of another repository's run.", async function () {
		// TESTID graded a commit of REPONAME1 (see before); USER3 is a student on another team
		await DatabaseController.getInstance().writeAuth({ personId: TestHarness.USER3.id, token: "user3token" });

		const url = "/portal/resource/TESTID/student/file.json";
		const response = await request(app).get(url).set("user", TestHarness.USER3.id).set("token", "user3token");
		expect(response.status).to.equal(401);
	});

	it("Admins should be able to get the student resources of any run.", async function () {
		// ADMIN1 is on no team, so this is allowed by role, not by ownership
		const auth = await DatabaseController.getInstance().getAuth(TestHarness.ADMIN1.id);
		const response = await request(app)
			.get("/portal/resource/TESTID/student/file.json")
			.set("user", auth.personId)
			.set("token", auth.token);
		expect(response.status).to.equal(200);
		expect(JSON.parse(response.text).for).to.equal("student");
	});

	it("Student should be able to get get a student resource directory.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: any;
		const url = "/portal/resource/TESTID/student/";
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
			Log.test("Response received: " + response.text);
			body = response.text; // directory representation is html
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);

		expect(response.headers["content-type"], "directory listing must be served as html").to.contain("text/html");
		expect(response.headers["content-length"], "directory listing must declare its length").to.not.be.undefined;
		expect(body, "directory listing body was empty").to.be.a("string").with.length.greaterThan(0);
	});

	it("Should list file names in a directory as text, not as markup.", async function () {
		// student code names the files in its output, and a name must show as a name: neither one
		// may become an element of the page or end the link's attribute
		const names = ["<img src=x onerror=alert(1)>.txt", 'x" onmouseover="alert(1).txt'];
		for (const name of names) {
			fs.outputFileSync(STUDENTRESOURCEPATH + name, "x");
		}
		try {
			const auth = await DatabaseController.getInstance().getAuth(TestHarness.USER1.id);
			const response = await request(app).get("/portal/resource/TESTID/student/").set("user", auth.personId).set("token", auth.token);

			expect(response.status).to.equal(200);
			expect(response.text, "a file name became an element").to.not.contain("<img");
			expect(response.text, "a file name closed the link's attribute").to.not.contain('" onmouseover="');
			expect(response.text, "the names are still listed").to.contain("&lt;img src=x onerror=alert(1)&gt;.txt");
			expect(response.text).to.contain("x&quot; onmouseover=&quot;alert(1).txt");
		} finally {
			for (const name of names) {
				fs.removeSync(STUDENTRESOURCEPATH + name);
			}
		}
	});

	it("Should serve run output so that nothing in it can run as a page of the portal.", async function () {
		// student code writes these files, and they are served from the portal's own origin with no
		// content type, so a browser renders one that looks like HTML as a page
		const file = STUDENTRESOURCEPATH + "looks-like-a-page.txt";
		fs.outputFileSync(file, "<script>alert(1)</script>");
		try {
			const auth = await DatabaseController.getInstance().getAuth(TestHarness.USER1.id);
			for (const url of ["/portal/resource/TESTID/student/looks-like-a-page.txt", "/portal/resource/TESTID/student/"]) {
				const response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
				const policy: string = response.headers["content-security-policy"] ?? "";
				expect(response.status, url).to.equal(200);
				expect(policy, url).to.match(/\bsandbox\b/);
				expect(policy, url).to.not.contain("allow-scripts");
			}
		} finally {
			fs.removeSync(file);
		}
	});

	it("Admin should be able to get get an admin resource.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.ADMIN1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: any;
		const url = "/portal/resource/TESTID/admin/file.json";
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
			Log.test("Response received: " + response.text);
			body = JSON.parse(response.text); // test files are json
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(body.for).to.not.be.undefined;
		expect(body.for).to.equal("admin");
	});

	/**
	 * Run directories are written by student code in the grading container, and the portal reads
	 * them with its own permissions. A link planted there, or a `..` in the address, must not
	 * reach anything but the file the path literally names.
	 */
	describe("resource paths", function () {
		const SECRET = "not for students";
		let secretFile: string;

		before(function () {
			// outside runs/, where the portal's .env, the database files and backups live
			secretFile = Config.getInstance().getProp(ConfigKey.persistDir) + "/resourcePathsSpecSecret.txt";
			fs.outputFileSync(secretFile, SECRET);
			fs.ensureSymlinkSync(secretFile, STUDENTRESOURCEPATH + "outside.txt");
			fs.ensureSymlinkSync(STAFFRESOURCEPATH + "file.json", STUDENTRESOURCEPATH + "staffcopy.json");
		});

		after(function () {
			fs.removeSync(STUDENTRESOURCEPATH + "outside.txt");
			fs.removeSync(STUDENTRESOURCEPATH + "staffcopy.json");
			fs.removeSync(secretFile);
		});

		/**
		 * GET a resource as a student, with the path sent exactly as written: supertest would tidy
		 * '..' out of it first, and an attacker's client would not.
		 */
		async function studentGet(resource: string): Promise<{ status: number; text: string }> {
			const auth = await DatabaseController.getInstance().getAuth(TestHarness.USER1.id);
			const options = {
				port: (app.address() as any).port,
				path: "/portal/resource" + resource,
				headers: { user: auth.personId, token: auth.token },
			};
			return new Promise((resolve, reject) => {
				httpGet(options, (res) => {
					let text = "";
					res.on("data", (chunk) => (text += chunk));
					res.on("end", () => resolve({ status: res.statusCode, text: text }));
				}).on("error", reject);
			});
		}

		it("Should not follow a link in student output to a file outside the runs directory.", async function () {
			const response = await studentGet("/TESTID/student/outside.txt");
			expect(response.text).to.not.contain(SECRET);
			expect(response.status).to.equal(404);
		});

		it("Should not follow a link in student output to staff output.", async function () {
			// a check that only kept reads inside runs/ would pass the test above, but not this one
			const response = await studentGet("/TESTID/student/staffcopy.json");
			expect(response.text).to.not.contain('"staff"');
			expect(response.status).to.equal(404);
		});

		it("Should judge a path with '..' by where it leads, not by the folder it passes through.", async function () {
			const response = await studentGet("/TESTID/student/../staff/file.json");
			expect(response.text).to.not.contain('"staff"');
			expect(response.status).to.equal(401);
		});
	});

	// it.only("Staff should be able to get get a staff resource.", async function() {
	//     const dc: DatabaseController = DatabaseController.getInstance();
	//
	//     // get user
	//     const auth = await dc.getAuth(Test.STAFF1.id);
	//     expect(auth).to.not.be.null;
	//
	//     let response = null;
	//     let body: any;
	//     const url = "/portal/resource/TESTID/staff/file.json";
	//     try {
	//         Log.test("Making request");
	//         response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
	//         Log.test("Response received: " + response.text);
	//         body = JSON.parse(response.text); // test files are json
	//     } catch (err) {
	//         Log.test("ERROR: " + err);
	//     }
	//
	//     Log.test(response.status + " -> " + JSON.stringify(body));
	//     expect(response.status).to.equal(200);
	//     expect(body.for).to.not.be.undefined;
	//     expect(body.for).to.equal("staff");
	// });

	//
	// it("Should be able to get get an admin resource.", async function() {
	//     const dc: DatabaseController = DatabaseController.getInstance();
	//
	//     // get user
	//     const auth = await dc.getAuth(Test.ADMIN1.id);
	//     expect(auth).to.not.be.null;
	//
	//     let response = null;
	//     let body: Payload;
	//     const url = "/portal/resource/ID/admin/GUID/bar/admin.txt"; // TODO: make this a real url an admin can access
	//     try {
	//         Log.test("Making request");
	//         response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
	//         Log.test("Response received");
	//         body = response.body;
	//     } catch (err) {
	//         Log.test("ERROR: " + err);
	//     }
	//
	//     Log.test(response.status + " -> " + JSON.stringify(body));
	//     expect(response.status).to.equal(200);
	//     // TODO: expect something about body
	// });

	it("Should be able to get get the teams for a user.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: Payload;
		const url = "/portal/teams";
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(body.success).to.not.be.undefined;
		expect(body.success.length).to.equal(2);
		expect(body.success[0].delivId).to.equal(TestHarness.DELIVID0);
		expect(body.success[0].id).to.equal(TestHarness.TEAMNAME1);
	});

	it("Should not be able to get get teams without a valid token.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: Payload;
		const url = "/portal/teams";
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", "INVALIDTOKEN");
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body.success).to.be.undefined;
		expect(body.failure).to.not.be.undefined;
		expect(body.failure.message).to.equal("Invalid credentials");
	});

	it("Should not be able to form a team with an unregistered GitHub id.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		const teamReq: TeamFormationTransport = {
			delivId: TestHarness.DELIVID0,
			githubIds: [TestHarness.USER1.github, "githubIdNotInThisCourse_" + Date.now()],
		};
		const response = await request(app).post("/portal/team").send(teamReq).set({ user: auth.personId, token: auth.token });
		const body: Payload = response.body;
		Log.test("unregistered id: " + response.status + " -> " + JSON.stringify(body));

		expect(response.status).to.equal(400);
		expect(body.success).to.be.undefined;
		expect(body.failure).to.not.be.undefined;

		// the message names the offending id so the student can correct it
		expect(body.failure.message).to.contain("not associated with student registered in course");
	});

	it("Should not be able to form a team listing the same member twice.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		const teamReq: TeamFormationTransport = {
			delivId: TestHarness.DELIVID0,
			githubIds: [TestHarness.USER1.github, TestHarness.USER1.github],
		};
		const response = await request(app).post("/portal/team").send(teamReq).set({ user: auth.personId, token: auth.token });
		const body: Payload = response.body;
		Log.test("duplicate member: " + response.status + " -> " + JSON.stringify(body));

		expect(response.status).to.equal(400);
		expect(body.failure).to.not.be.undefined;
		expect(body.failure.message).to.contain("duplicate");
	});

	it("Should reject a team request whose githubIds are not strings.", async function () {
		// Regression: req.body is cast to TeamFormationTransport and each githubId flowed into
		// readSingleRecord({ githubId }) unvalidated, so an object here is a Mongo operator that
		// matched an arbitrary classmate and put them on the caller's team.
		const dc: DatabaseController = DatabaseController.getInstance();
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		const teamReq: any = { delivId: TestHarness.DELIVID0, githubIds: [{ $ne: null }] };
		const response = await request(app).post("/portal/team").send(teamReq).set({ user: auth.personId, token: auth.token });
		const body: Payload = response.body;
		Log.test("operator in githubIds: " + response.status + " -> " + JSON.stringify(body));

		expect(response.status).to.equal(400);
		expect(body.success).to.be.undefined;
		expect(body.failure.message).to.contain("malformed");
	});

	it("Should not be able to form a team with invalid credentials.", async function () {
		const teamReq: TeamFormationTransport = {
			delivId: TestHarness.DELIVID0,
			githubIds: [TestHarness.USER1.github],
		};
		const response = await request(app)
			.post("/portal/team")
			.send(teamReq)
			.set({ user: TestHarness.USER1.id, token: TestHarness.FAKETOKEN });
		const body: Payload = response.body;
		Log.test("bad credentials: " + response.status + " -> " + JSON.stringify(body));

		expect(response.status).to.equal(400);
		expect(body.success).to.be.undefined;
		expect(body.failure).to.not.be.undefined;
	});

	it("Should not be able to form an invalid team.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: Payload;
		const url = "/portal/team";
		try {
			Log.test("Making request");
			const teamReq: TeamFormationTransport = {
				delivId: TestHarness.DELIVID0,
				githubIds: [TestHarness.USER1.github],
			};
			// this is invalid because the person is already on a d0 team
			response = await request(app).post(url).send(teamReq).set("user", auth.personId).set("token", auth.token);
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body.success).to.be.undefined;
		expect(body.failure).to.not.be.undefined;
		expect(body.failure.message).to.include("User is already on a team for this deliverable");

		try {
			Log.test("Making request");
			const teamReq: TeamFormationTransport = {
				delivId: TestHarness.DELIVIDPROJ,
				githubIds: [TestHarness.USER5.github, TestHarness.USER5.github],
			};
			// this is invalid because the person id is used more than once
			response = await request(app).post(url).send(teamReq).set("user", auth.personId).set("token", auth.token);
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body.success).to.be.undefined;
		expect(body.failure).to.not.be.undefined;
		expect(body.failure.message).to.equal("Team not created; duplicate team members specified.");
	});

	// bad form (forming for someone else)
	it("Should not be able to form a team they are not going to be a member of.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: Payload;
		const url = "/portal/team";
		try {
			Log.test("Making request");
			const teamReq: TeamFormationTransport = {
				delivId: TestHarness.DELIVID0,
				githubIds: [TestHarness.USER2.github],
			};
			// this is invalid because the person is not going to be on the resulting team
			response = await request(app).post(url).send(teamReq).set("user", auth.personId).set("token", auth.token);
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body.success).to.be.undefined;
		expect(body.failure).to.not.be.undefined;
		expect(body.failure.message).to.equal("Users cannot form teams they are not going to join.");
	});

	// good form
	it("Should be able to form a valid team.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: Payload;
		const url = "/portal/team";
		try {
			Log.test("Making request");
			const teamReq: TeamFormationTransport = {
				delivId: TestHarness.DELIVIDPROJ,
				githubIds: [TestHarness.USER1.github, TestHarness.USER2.github],
			};
			// this is invalid because the person is already on a d0 team
			response = await request(app).post(url).send(teamReq).set("user", auth.personId).set("token", auth.token);
			body = response.body;
			Log.test("Response received: " + body);
		} catch (err) {
			Log.test("ERROR: " + err);
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(body.failure).to.be.undefined;
		expect(body.success).to.not.be.undefined;
		expect(body.success[0].id).to.be.an("string");
	});

	it("Should be able to get get the repos for a user.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: Payload;
		const url = "/portal/repos";
		let ex = null;
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
			body = response.body;
			Log.test("First response received: " + body);
		} catch (err) {
			Log.test("ERROR: " + err);
			ex = err;
		}

		// there should be no repos
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(ex).to.be.null;
		expect(body.success).to.not.be.undefined;
		expect(body.success.length).to.equal(0);

		// create a team, but do not release it
		const deliv = await dc.getDeliverable(TestHarness.DELIVIDPROJ);
		const team = await dc.getTeam("t_project_" + TestHarness.USER1.csId + "_" + TestHarness.USER2.csId);
		const rc = new RepositoryController();
		const repo = await rc.createRepository("t_project_" + TestHarness.USER1.csId + "_" + TestHarness.USER2.csId, deliv, [team], {});

		ex = null;
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
			body = response.body;
			Log.test("Second response received: " + body);
		} catch (err) {
			Log.test("ERROR: " + err);
			ex = err;
		}

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(ex).to.be.null;
		expect(body.success).to.not.be.undefined;
		expect(body.success.length).to.equal(0); // HACK: should be 1?

		// now simulate the repo being released
		repo.URL = "https://provisioned!";
		repo.gitHubStatus = RepoStatus.READY;
		await dc.writeRepository(repo);

		ex = null;
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
			body = response.body;
			Log.test("Third response received: " + body);
		} catch (err) {
			Log.test("ERROR: " + err);
			ex = err;
		}

		// there should be one repo
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(ex).to.be.null;
		expect(body.success).to.not.be.undefined;
		expect(body.success.length).to.equal(1); // HACK: should be 2?
	});

	it("Should not be able to get get the repos with an invalid token.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// get user
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: Payload;
		const url = "/portal/repos";
		let ex = null;
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", TestHarness.FAKETOKEN);
			body = response.body;
			Log.test("First response received: " + body);
		} catch (err) {
			Log.test("ERROR: " + err);
			ex = err;
		}

		// there should be an error
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body.success).to.be.undefined;
		expect(ex).to.be.null;
		expect(body.failure.message).to.be.an("string");
	});

	describe("REST framework portability", function () {
		it("Should reject a team request with no body rather than failing internally.", async function () {
			const dc: DatabaseController = DatabaseController.getInstance();
			const auth = await dc.getAuth(TestHarness.USER1.id);
			expect(auth).to.not.be.null;

			const response = await request(app).post("/portal/team").set({ user: auth.personId, token: auth.token });
			const body: Payload = response.body;
			Log.test("empty team body: " + response.status + " -> " + JSON.stringify(body));

			expect(response.status).to.equal(400);
			expect(body.success).to.be.undefined;
			expect(body.failure, "an empty body must produce a handled failure, not a crash").to.not.be.undefined;
			// a deliberate message, not a TypeError from deep in the controller leaking to the client
			expect(body.failure.message).to.contain("no body sent");
		});

		it("Should serve the static frontend assets.", async function () {
			const response = await request(app).get("/style.css");
			Log.test("static /style.css -> " + response.status + "; type: " + response.headers["content-type"]);

			expect(response.status).to.equal(200);
			expect(response.headers["content-type"], "css was not served as css").to.contain("css");
			expect(response.text, "static asset body was empty").to.be.a("string").with.length.greaterThan(0);
		});

		it("Should not let the static handler swallow unknown API routes.", async function () {
			const response = await request(app).get("/portal/thisRouteDoesNotExist");
			Log.test("unknown API path -> " + response.status + "; type: " + response.headers["content-type"]);

			expect(response.status).to.equal(404);
		});
	});

	describe("an admin viewing Classy as another user", function () {
		// NOTE: this is the feature's security boundary, so these are the tests that matter: the UI
		// hiding a button is not what makes it safe. "Who is acting" stays the caller everywhere;
		// only "whose data is this" changes.
		const VIEW_AS = "x-classy-view-as";
		const dc = DatabaseController.getInstance();

		async function authFor(personId: string): Promise<{ user: string; token: string }> {
			// NOTE: not every fixture person has logged in, so give them credentials if they have none.
			// What is being tested is what the *header* is allowed to do, not who has a session.
			let auth = await dc.getAuth(personId);
			if (auth === null) {
				await dc.writeAuth({ personId: personId, token: "viewAsSpecToken_" + personId });
				auth = await dc.getAuth(personId);
			}
			expect(auth, "setup: " + personId + " must be able to authenticate").to.not.be.null;
			return { user: auth.personId, token: auth.token };
		}

		it("Should answer with the target's person record, not the admin's.", async function () {
			const admin = await authFor(TestHarness.ADMIN1.id);

			const response = await request(app)
				.get("/portal/person")
				.set("user", admin.user)
				.set("token", admin.token)
				.set(VIEW_AS, TestHarness.USER1.id);
			Log.test("view-as person -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.status).to.equal(200);
			expect(response.body.success.id, "the student's record is the point").to.equal(TestHarness.USER1.id);
			expect(response.body.success.id).to.not.equal(admin.user);
		});

		it("Should answer with the target's grades.", async function () {
			const admin = await authFor(TestHarness.ADMIN1.id);

			const response = await request(app)
				.get("/portal/grades")
				.set("user", admin.user)
				.set("token", admin.token)
				.set(VIEW_AS, TestHarness.USER1.id);
			Log.test("view-as grades -> " + response.status + "; # grades: " + (response.body.success || []).length);

			expect(response.status).to.equal(200);
			expect(response.body.success).to.be.an("array");
			for (const grade of response.body.success) {
				expect(grade.personId, "every grade must belong to the student").to.equal(TestHarness.USER1.id);
			}
		});

		it("Should let an admin view as a staff member.", async function () {
			const admin = await authFor(TestHarness.ADMIN1.id);

			const response = await request(app)
				.get("/portal/person")
				.set("user", admin.user)
				.set("token", admin.token)
				.set(VIEW_AS, TestHarness.STAFF1.id);
			Log.test("view-as staff -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.status).to.equal(200);
			expect(response.body.success.id).to.equal(TestHarness.STAFF1.id);
		});

		it("Should refuse a staff member who tries to view as someone.", async function () {
			// staff can already read grades through the admin UI, but acting *as* a student is a
			// different power, and it is admin-only
			const staff = await authFor(TestHarness.STAFF1.id);

			const response = await request(app)
				.get("/portal/person")
				.set("user", staff.user)
				.set("token", staff.token)
				.set(VIEW_AS, TestHarness.USER1.id);
			Log.test("staff view-as -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.status).to.equal(403);
			expect(response.body.failure.message).to.contain("admin");
		});

		it("Should refuse a student who tries to view as another student.", async function () {
			const student = await authFor(TestHarness.USER1.id);

			const response = await request(app)
				.get("/portal/person")
				.set("user", student.user)
				.set("token", student.token)
				.set(VIEW_AS, TestHarness.USER2.id);
			Log.test("student view-as -> " + response.status);

			expect(response.status).to.equal(403);
		});

		it("Should refuse an unknown target.", async function () {
			const admin = await authFor(TestHarness.ADMIN1.id);

			const response = await request(app)
				.get("/portal/person")
				.set("user", admin.user)
				.set("token", admin.token)
				.set(VIEW_AS, "personThatDoesNotExist");
			Log.test("unknown target -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.status).to.equal(403);
			expect(response.body.failure.message).to.contain("personThatDoesNotExist");
		});

		it("Should refuse viewing as an admin.", async function () {
			// it would grant nothing, but the set of people who can be viewed as stays smaller than
			// the set who can view
			const admin = await authFor(TestHarness.ADMIN1.id);

			const response = await request(app)
				.get("/portal/person")
				.set("user", admin.user)
				.set("token", admin.token)
				.set(VIEW_AS, TestHarness.ADMIN1.id);
			Log.test("view-as admin -> " + response.status);

			expect(response.status).to.equal(403);
		});

		it("Should ignore the header on an admin route.", async function () {
			// authorization is always the real caller: this must not become a way to act as someone
			const admin = await authFor(TestHarness.ADMIN1.id);

			const response = await request(app)
				.get("/portal/admin/students")
				.set("user", admin.user)
				.set("token", admin.token)
				.set(VIEW_AS, TestHarness.USER1.id);
			Log.test("admin route with header -> " + response.status);

			// still served as the admin; a student could never call this
			expect(response.status).to.equal(200);
			expect(response.body.success).to.be.an("array");
		});

		it("Should not change anything when the header is absent.", async function () {
			const student = await authFor(TestHarness.USER1.id);

			const response = await request(app).get("/portal/person").set("user", student.user).set("token", student.token);
			expect(response.status).to.equal(200);
			expect(response.body.success.id).to.equal(TestHarness.USER1.id);
		});

		it("Should record one audit entry when a session starts.", async function () {
			const admin = await authFor(TestHarness.ADMIN1.id);

			const response = await request(app)
				.post("/portal/admin/viewAs/" + TestHarness.USER1.id)
				.set("user", admin.user)
				.set("token", admin.token);
			Log.test("start session -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.status).to.equal(200);
			expect(response.body.success.id).to.equal(TestHarness.USER1.id);

			const audits = await dc.getAudits(AuditLabel.IMPERSONATE);
			expect(audits, "the session must be recorded").to.have.lengthOf.at.least(1);
			expect(audits[0].personId, "the admin is who acted").to.equal(admin.user);
			expect((audits[0].custom as any).viewAs).to.equal(TestHarness.USER1.id);
		});
	});
});
