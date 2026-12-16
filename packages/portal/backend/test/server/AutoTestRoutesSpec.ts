import { expect } from "chai";
import * as fs from "fs-extra";
import "mocha";

import { DatabaseController } from "@backend/controllers/DatabaseController";
import { Factory } from "@backend/Factory";
import BackendServer from "@backend/server/BackendServer";

import Config, { ConfigKey } from "@common/Config";
import Log from "@common/Log";
import { TestHarness } from "@common/TestHarness";
import { AutoTestAuthPayload, AutoTestConfigPayload, AutoTestGradeTransport, ClassyConfigurationPayload } from "@common/types/PortalTypes";
import { WebhookSignature } from "@common/WebhookSignature";
import type * as http from "http";
import request from "supertest";

import { StubAutoTestService } from "./StubAutoTestService";

// This seems silly, but just makes sure GlobalSpec runs first.
// It should be at the top of every test file.
// const loadFirst = require("../GlobalSpec");

describe("AutoTest Routes", function () {
	const TIMEOUT = 5000;

	let app: http.Server = null; // fastify exposes the raw Node server; supertest attaches to that

	let server: BackendServer = null;
	before(async () => {
		Log.test("AutoTestRoutes::before - start");

		await TestHarness.suiteBefore("AutoTestRoutes");
		await TestHarness.prepareAll();

		Config.getInstance().setProp(ConfigKey.org, Config.getInstance().getProp(ConfigKey.testorg));
		Config.getInstance().setProp(ConfigKey.name, Config.getInstance().getProp(ConfigKey.testname));

		DatabaseController.getInstance(); // invoke early
		// await db.clearData(); // nuke everything

		// NOTE: need to start up server WITHOUT HTTPS for testing or strange errors crop up
		server = new BackendServer(false);

		try {
			await server.start();
			Log.test("AutoTestRoutes::before - server started");
			// Log.test("orgName: " + Test.ORGNAME);
			app = server.getServer();
		} catch (err) {
			Log.test("AutoTestRoutes::before - server might already be started: " + err);
		}
		expect(app).to.not.be.null; // this is a terrible assert but need some indication (other than log output) that this failed.
	});

	after(async function () {
		Log.test("AutoTestRoutes::after - start");
		TestHarness.suiteAfter("AutoTestRoutes");
		await server.stop();
	});

	describe("what the endpoints say when they cannot answer", function () {
		// NOTE: AutoTest is the only caller of these, and it has to be able to tell "no" from
		// "broken": a 404 for a student who is not in this course is normal, an error is not. Only
		// the happy paths were covered before.
		const token = Config.getInstance().getProp(ConfigKey.autotestSecret);

		it("Should 404 a GitHub id that is not a person in this course.", async function () {
			const response = await request(app).get("/portal/at/personId/userThatIsNotEnrolled").set("token", token);
			Log.test("unknown person -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.status).to.equal(404);
			expect(response.body.failure.message).to.contain("userThatIsNotEnrolled");
		});

		it("Should answer a known GitHub id with its person id.", async function () {
			const response = await request(app)
				.get("/portal/at/personId/" + TestHarness.USER1.github)
				.set("token", token);
			Log.test("known person -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.status).to.equal(200);
			expect(response.body.success.personId).to.equal(TestHarness.USER1.id);
		});

		it("Should return an empty result list rather than an error when there is no result.", async function () {
			// AutoTest asks about a commit it has not graded yet on every push; that is not a failure
			const url = "/portal/at/result/" + TestHarness.DELIVID0 + "/" + TestHarness.REPONAME1 + "/noSuchSha/" + encodeURIComponent("<ANY>");
			const response = await request(app).get(url).set("token", token);
			Log.test("missing result -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.status).to.equal(200);
			expect(response.body.success).to.be.an("array").that.is.empty;
		});

		it("Should 400 container details for a deliverable that does not exist.", async function () {
			const response = await request(app).get("/portal/at/container/noSuchDeliverable").set("token", token);
			Log.test("unknown deliverable -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.status).to.equal(400);
			expect(response.body.failure).to.not.be.undefined;
		});

		it("Should answer a push promotion request even when the push details are empty.", async function () {
			// NOTE: not an error. AutoTest asks this for every push, and the default course controller
			// answers "no" without inspecting the payload; only a course whose plugin throws would
			// produce the 400 branch, which is why that branch stays uncovered here.
			const response = await request(app).post("/portal/at/promotePush").send({}).set("token", token);
			Log.test("empty promotePush -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.status).to.equal(200);
			expect(response.body.success.shouldPromote).to.be.false;
		});

		it("Should 400 a result that is not a valid result record.", async function () {
			// a malformed record must be refused rather than stored: everything downstream (grades,
			// the dashboard, AutoTest's own bookkeeping) reads these back
			const response = await request(app).post("/portal/at/result").send({ notA: "result" }).set("token", token);
			Log.test("malformed result -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.status).to.equal(400);
			expect(response.body.failure).to.not.be.undefined;
		});
	});

	describe("the endpoints that proxy to AutoTest", function () {
		// NOTE: these handlers check the caller and then hand the request to the AutoTest service.
		// With nothing listening, only their failure paths can run, which is why they were the least
		// covered code in the backend. StubAutoTestService stands in for that service and points
		// Classy's config at itself, so this works the same on a dev machine and on CI.
		const stub = new StubAutoTestService();

		// NOTE: real credentials, as the admin UI sends them: a Person.id and that person's token.
		// These routes used to look only at the `user` header, so the tests did too.
		const admin = { user: TestHarness.ADMIN1.id, token: TestHarness.REALTOKEN };
		const student = { user: TestHarness.USER1.id, token: TestHarness.REALTOKEN };
		const staff = { user: TestHarness.STAFF1.id, token: "staffTokenFor_AutoTestRoutesSpec" };
		const secret = (): string => Config.getInstance().getProp(ConfigKey.autotestSecret);

		before(async function () {
			await stub.start();
			await DatabaseController.getInstance().writeAuth({ personId: staff.user, token: staff.token });
		});

		after(async function () {
			await stub.stop();
		});

		beforeEach(function () {
			stub.reset();
		});

		it("Should forward the ?filters= query the admin UI sends.", async function () {
			// Both callers build "/portal/at/docker/images?filters=" + JSON.stringify({reference:["grader"]}),
			// and getDockerImages forwards req.url with only the "/portal/at" prefix stripped. Nothing
			// asserted the query survived that rewrite -- if it were dropped, the UI would silently
			// list every image on the host instead of just the graders.
			const filters = JSON.stringify({ reference: ["grader"] });
			stub.body = [];

			const response = await request(app)
				.get("/portal/at/docker/images?filters=" + encodeURIComponent(filters))
				.set(admin);

			expect(response.status).to.equal(200);
			const forwarded = stub.onlyRequest();
			expect(forwarded.url, "the /portal/at prefix is stripped").to.match(/^\/docker\/images\?/);
			expect(decodeURIComponent(forwarded.url), "the filters query must reach AutoTest intact").to.contain(filters);
		});

		it("Should not count the AutoTest health poll as a forwarded request.", async function () {
			// BackendServer::start polls GET /status on an un-awaited 500ms timer. Once this stub has
			// redirected autotestUrl/autotestPort, that poll arrives *here*, at whatever point in the
			// suite the timer happens to fire -- which used to be recorded as a phantom extra request
			// and fail whichever unrelated test was running at the time (seen in 2 of 4 full-suite
			// runs, on a different test each time).
			//
			// Driven directly rather than by waiting out the timer, so this is deterministic.
			const config = Config.getInstance();
			const url = config.getProp(ConfigKey.autotestUrl) + ":" + config.getProp(ConfigKey.autotestPort) + "/status";

			const before = stub.healthChecks;
			const response = await fetch(url, { method: "GET" });

			expect(response.status, "the poll is still answered").to.equal(200);

			// NOTE: greaterThan, not exactly +1. The background timer can fire during this test as
			// well, making it +2 -- asserting an exact count here would reintroduce exactly the
			// timing dependency this fix removes (it failed 2 of 5 runs before this was loosened).
			// The invariant that matters is the line below: polls never land in `requests`.
			expect(stub.healthChecks, "and counted as a health check").to.be.greaterThan(before);
			expect(stub.requests, "but never as a request the routes forwarded").to.have.lengthOf(0);
		});

		it("Should still record a real forwarded request after a health poll.", async function () {
			// the filter must not swallow traffic that matters
			const config = Config.getInstance();
			const url = config.getProp(ConfigKey.autotestUrl) + ":" + config.getProp(ConfigKey.autotestPort) + "/status";
			await fetch(url, { method: "GET" });

			stub.body = { deleted: true };
			const response = await request(app).delete("/portal/at/docker/image/d0-latest").set(admin);

			expect(response.status).to.equal(200);
			const forwarded = stub.onlyRequest();
			expect(forwarded.url).to.equal("/docker/image/d0-latest");
		});

		it("Should refuse to list Docker images for a student.", async function () {
			// the Docker endpoints are admin-only, and nothing exercised that check
			const response = await request(app).get("/portal/at/docker/images").set(student);
			Log.test("student list -> " + response.status);

			expect(response.status).to.equal(401);
			expect(stub.requests, "an unauthorized request must not reach AutoTest").to.have.lengthOf(0);
		});

		it("Should refuse to list Docker images for an unknown user.", async function () {
			const response = await request(app).get("/portal/at/docker/images").set({ user: "userThatDoesNotExist", token: "anything" });
			Log.test("unknown user list -> " + response.status);

			expect(response.status).to.equal(401);
			expect(stub.requests).to.have.lengthOf(0);
		});

		/**
		 * The three image routes start builds on the host's Docker daemon, list its images and
		 * delete them. They are admin-only, and "admin" means what it means on every other admin
		 * route: a user AND that user's token. They used to check the `user` header alone, so
		 * naming an admin was enough.
		 */
		describe("who may use the image routes", function () {
			const build = { tag: "grader", remote: "https://example.com/grader.git", file: "Dockerfile" };

			function attempts(headers: { [name: string]: string }): Array<[string, () => request.Test]> {
				return [
					["list", () => request(app).get("/portal/at/docker/images").set(headers)],
					["build", () => postBuild(headers, build)],
					["delete", () => request(app).delete("/portal/at/docker/image/d0-latest").set(headers)],
				];
			}

			async function expectRefused(who: string, headers: { [name: string]: string }): Promise<void> {
				for (const [what, attempt] of attempts(headers)) {
					stub.reset();
					const response = await attempt();
					Log.test(who + " " + what + " -> " + response.status);
					expect(response.status, who + ": " + what).to.equal(401);
					expect(stub.requests, who + ": " + what + " must not reach AutoTest").to.have.lengthOf(0);
				}
			}

			it("Should refuse a caller who names an admin but has no token.", async function () {
				await expectRefused("admin id, no token", { user: TestHarness.ADMIN1.id });
				await expectRefused("admin github id, no token", { user: TestHarness.ADMIN1.github });
			});

			it("Should refuse a caller who names an admin with the wrong token.", async function () {
				await expectRefused("admin, wrong token", { user: TestHarness.ADMIN1.id, token: "not-the-admins-token" });
				await expectRefused("admin github id, wrong token", { user: TestHarness.ADMIN1.github, token: "not-the-admins-token" });
			});

			it("Should refuse a caller with no credentials at all.", async function () {
				await expectRefused("anonymous", {});
			});

			it("Should refuse a student and a staff member who are properly logged in.", async function () {
				await expectRefused("student", student);
				await expectRefused("staff", staff);
			});

			it("Should refuse the AutoTest secret presented as a user's token.", async function () {
				// AuthController treats the secret as staff for a user who does not exist; staff is not admin
				await expectRefused("secret as token", { user: "userThatDoesNotExist", token: secret() });
			});

			it("Should let a properly logged-in admin use all three.", async function () {
				for (const [what, attempt] of attempts(admin)) {
					stub.reset();
					stub.body = what === "list" ? [] : { deleted: true };
					stub.stream = what === "build" ? ["Step 1/1 : FROM scratch\n"] : null;
					const response = await attempt();
					expect(response.status, what).to.equal(200);
					expect(stub.requests, what).to.have.lengthOf(1);
				}
			});
		});

		/**
		 * What the portal sends on to AutoTest. AutoTest's image endpoints require the shared
		 * secret, so the portal supplies it; and nothing of the admin's own (their session token,
		 * their cookies) has any business on the internal network or in AutoTest's logs.
		 */
		describe("what the image routes forward", function () {
			const callerHeaders = { ...admin, Cookie: "token=" + admin.token + "__" + admin.user };

			function expectForwardedAsPortal(what: string): void {
				const forwarded = stub.onlyRequest();
				expect(forwarded.headers.token, what + ": carries the AutoTest secret").to.equal(secret());
				expect(forwarded.headers.user, what + ": not the admin's user header").to.be.undefined;
				expect(forwarded.headers.cookie, what + ": not the admin's cookie").to.be.undefined;
				expect(JSON.stringify(forwarded.headers), what + ": not the admin's token").to.not.contain(admin.token);
			}

			it("Should list images as the portal, not as the admin.", async function () {
				stub.body = [];
				const response = await request(app).get("/portal/at/docker/images").set(callerHeaders);
				expect(response.status).to.equal(200);
				expectForwardedAsPortal("list");
			});

			it("Should start a build as the portal, not as the admin.", async function () {
				stub.stream = ["Step 1/1 : FROM scratch\n"];
				const build = { tag: "grader", remote: "https://example.com/grader.git", file: "Dockerfile" };
				const response = await postBuild(callerHeaders, build);
				expect(response.status).to.equal(200);
				expectForwardedAsPortal("build");
				expect(JSON.parse(stub.onlyRequest().body), "the build request itself is unchanged").to.deep.equal(build);
			});

			it("Should delete an image as the portal, not as the admin.", async function () {
				stub.body = { deleted: true };
				const response = await request(app).delete("/portal/at/docker/image/d0-latest").set(callerHeaders);
				expect(response.status).to.equal(200);
				expectForwardedAsPortal("delete");
			});
		});

		it("Should pass the image list through for an admin.", async function () {
			stub.body = [{ Id: "sha256:abc", RepoTags: ["d0:latest"] }];

			const response = await request(app).get("/portal/at/docker/images").set(admin);
			Log.test("admin list -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.status).to.equal(200);
			expect(response.body).to.deep.equal(stub.body); // the answer is AutoTest's, not the portal's
			expect(stub.onlyRequest().url, "the /portal/at prefix is stripped when forwarding").to.equal("/docker/images");
		});

		it("Should report a failure from the AutoTest service rather than a bad image list.", async function () {
			stub.status = 500;

			const response = await request(app).get("/portal/at/docker/images").set(admin);
			Log.test("failing service -> " + response.status);

			expect(response.status).to.equal(500);
			expect(stub.requests, "it did try").to.have.lengthOf(1);
		});

		/**
		 * The build endpoint streams: the route hijacks the reply and pipes AutoTest's build log to
		 * the browser as it arrives. supertest buffers the body as JSON by default, so the raw text
		 * is collected here instead.
		 */
		function postBuild(headers: { [name: string]: string }, body: any): request.Test {
			return request(app)
				.post("/portal/at/docker/image")
				.set(headers)
				.send(body)
				.buffer(true)
				.parse((res: any, callback: any) => {
					let text = "";
					res.on("data", (chunk: any) => {
						text += chunk.toString();
					});
					res.on("end", () => callback(null, text));
				});
		}

		it("Should refuse to build a Docker image for a student.", async function () {
			const response = await postBuild(student, { tag: "grader", remote: "https://example.com/grader.git" });
			Log.test("student build -> " + response.status);

			expect(response.status).to.equal(401);
			expect(stub.requests, "a student must not be able to start a build").to.have.lengthOf(0);
		});

		it("Should stream the build output from AutoTest back to the admin.", async function () {
			// the whole point of the endpoint: the admin watches the build log live, so every chunk
			// AutoTest writes has to come through, in order, and the connection has to close when
			// AutoTest's does
			stub.stream = ["Step 1/3 : FROM node:20\n", "Step 2/3 : COPY . .\n", "Successfully tagged grader:latest\n"];
			const build = { tag: "grader", remote: "https://example.com/grader.git", file: "Dockerfile" };

			const response = await postBuild(admin, build);
			Log.test("admin build -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.status).to.equal(200);
			expect(response.body).to.equal(stub.stream.join(""));

			const forwarded = stub.onlyRequest();
			expect(forwarded.method).to.equal("POST");
			expect(forwarded.url).to.equal("/docker/image");
			expect(JSON.parse(forwarded.body), "the build request reaches AutoTest as sent").to.deep.equal(build);
		});

		it("Should still close the connection when AutoTest reports a failed build.", async function () {
			// the headers are already on the wire when AutoTest's status is known, so the failure
			// shows in the streamed log rather than the status; what must not happen is the admin's
			// browser waiting forever on a socket nobody will finish
			stub.status = 500;
			stub.stream = ["ERROR: Dockerfile not found\n"];

			const response = await postBuild(admin, { tag: "grader", remote: "https://example.com/grader.git" });
			Log.test("failed build -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.body, "the admin sees why").to.contain("Dockerfile not found");
			expect(stub.requests).to.have.lengthOf(1);
		}).timeout(TIMEOUT);

		it("Should refuse to delete a Docker image for a student.", async function () {
			const response = await request(app).delete("/portal/at/docker/image/d0-latest").set(student);
			Log.test("student delete -> " + response.status);

			expect(response.status).to.equal(401);
			expect(stub.requests, "a student must not be able to reach the delete endpoint").to.have.lengthOf(0);
		});

		it("Should forward an image deletion for an admin.", async function () {
			stub.body = { deleted: true };

			const response = await request(app).delete("/portal/at/docker/image/d0-latest").set(admin);
			Log.test("admin delete -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.status).to.equal(200);
			const forwarded = stub.onlyRequest();
			expect(forwarded.method).to.equal("DELETE");
			expect(forwarded.url).to.equal("/docker/image/d0-latest");
		});

		it("Should pass a deletion failure back with its status.", async function () {
			stub.status = 404;
			stub.body = { message: "no such image" };

			const response = await request(app).delete("/portal/at/docker/image/nosuchtag").set(admin);
			Log.test("failed delete -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.status).to.equal(404);
			expect(stub.requests).to.have.lengthOf(1);
		});

		/**
		 * Signs a payload the way GitHub does. WebhookSignature.sign is itself pinned against a
		 * hand-computed HMAC in WebhookSignatureSpec.
		 */
		function sign(rawBody: string, algorithm: "sha256" | "sha1" = "sha256"): string {
			return WebhookSignature.sign(rawBody, Config.getInstance().getProp(ConfigKey.autotestSecret), algorithm);
		}

		function deliver(rawBody: string, headers: { [name: string]: string } = {}) {
			return request(app)
				.post("/portal/githubWebhook")
				.set("Content-Type", "application/json")
				.set("X-GitHub-Event", "push")
				.set(headers)
				.send(rawBody);
		}

		it("Should hand a signed GitHub webhook to AutoTest, byte for byte.", async function () {
			// The portal is the address GitHub posts to. GitHub signs the bytes it sent, so they must
			// reach AutoTest untouched: this body is deliberately NOT what JSON.stringify would
			// produce (spacing, key order, an escaped character), which is the case that re-serialising
			// the parsed body silently broke.
			stub.body = { queued: true };
			const rawBody = '{ "repository": {"name": "d0_team1"},  "action":"opened", "note": "caf\\u00e9" }';
			expect(rawBody, "setup: the body must differ from its re-serialised form").to.not.equal(JSON.stringify(JSON.parse(rawBody)));

			const signature = sign(rawBody);
			const response = await deliver(rawBody, { "X-Hub-Signature-256": signature });
			Log.test("signed webhook -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.status).to.equal(200);
			const forwarded = stub.onlyRequest();
			expect(forwarded.method).to.equal("POST");
			expect(forwarded.url).to.equal("/githubWebhook");
			expect(forwarded.body, "the payload must arrive unchanged").to.equal(rawBody);
			expect(forwarded.headers["x-hub-signature-256"], "AutoTest verifies too, so it needs the signature").to.equal(signature);
			expect(forwarded.headers["x-github-event"]).to.equal("push");
		});

		it("Should accept the legacy sha1 signature header.", async function () {
			// older GitHub Enterprise releases only send X-Hub-Signature
			const rawBody = JSON.stringify({ action: "opened" });
			const response = await deliver(rawBody, { "X-Hub-Signature": sign(rawBody, "sha1") });

			expect(response.status).to.equal(200);
			expect(stub.requests).to.have.lengthOf(1);
		});

		it("Should refuse an unsigned webhook and forward nothing.", async function () {
			// anyone on the internet can post to this address; only GitHub can sign
			const response = await deliver(JSON.stringify({ action: "opened", repository: { name: "d0_team1" } }));
			Log.test("unsigned webhook -> " + response.status + "; body: " + JSON.stringify(response.body));

			expect(response.status).to.equal(401);
			expect(stub.requests, "an unsigned delivery must never reach AutoTest").to.have.lengthOf(0);
		});

		it("Should refuse a webhook whose signature does not match its body.", async function () {
			const rawBody = JSON.stringify({ action: "opened", repository: { name: "d0_team1" } });

			// a real signature, for different bytes
			let response = await deliver(rawBody, { "X-Hub-Signature-256": sign(rawBody + " ") });
			expect(response.status).to.equal(401);

			// well-formed but wrong, malformed, and empty
			for (const bad of ["sha256=" + "0".repeat(64), "sha256=nothex", "md5=abc", "sha256="]) {
				response = await deliver(rawBody, { "X-Hub-Signature-256": bad });
				expect(response.status, "signature: " + bad).to.equal(401);
			}

			// the AutoTest secret itself is not a signature, as a header or as a token
			response = await deliver(rawBody, { token: Config.getInstance().getProp(ConfigKey.autotestSecret) });
			expect(response.status).to.equal(401);

			expect(stub.requests, "nothing may be forwarded").to.have.lengthOf(0);
		});

		it("Should not pass the caller's own headers on to AutoTest.", async function () {
			// only what AutoTest needs to interpret and verify the delivery is forwarded; a cookie or a
			// token header on the inbound request has no business on the internal network
			const rawBody = JSON.stringify({ action: "opened" });
			const response = await deliver(rawBody, {
				"X-Hub-Signature-256": sign(rawBody),
				Cookie: "token=abc__someone",
				token: "someones-token",
				user: "someone",
			});

			expect(response.status).to.equal(200);
			const forwarded = stub.onlyRequest();
			expect(forwarded.headers.cookie).to.be.undefined;
			expect(forwarded.headers.token).to.be.undefined;
			expect(forwarded.headers.user).to.be.undefined;
		});

		it("Should report a signed webhook AutoTest would not accept.", async function () {
			stub.status = 400;
			stub.body = { message: "nope" };
			const rawBody = JSON.stringify({ action: "opened" });

			const response = await deliver(rawBody, { "X-Hub-Signature-256": sign(rawBody) });
			Log.test("rejected webhook -> " + response.status);

			expect(response.status).to.equal(400);
			expect(stub.requests).to.have.lengthOf(1);
		});
	});

	it("Should reject an unauthorized backend detail request", async function () {
		let response = null;
		const url = "/portal/at";
		let body = null;
		try {
			response = await request(app).get(url).set("token", "INVALID");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body).to.not.be.null;
		expect(body?.success).to.be.undefined;
		expect(body?.failure).to.not.be.undefined;
	});

	it("Should refuse every caller when no AutoTest secret is configured.", async function () {
		const config = Config.getInstance();
		const secret = config.getProp(ConfigKey.autotestSecret);
		try {
			config.setProp(ConfigKey.autotestSecret, ""); // AUTOTEST_SECRET= in .env
			const response = await request(app).get("/portal/at").set("token", "");
			expect(response.status).to.equal(400);
		} finally {
			config.setProp(ConfigKey.autotestSecret, secret);
		}
	});

	it("Should respond to a valid backend detail request", async function () {
		let response = null;
		let body: ClassyConfigurationPayload;
		const url = "/portal/at";
		try {
			response = await request(app).get(url).set("token", Config.getInstance().getProp(ConfigKey.autotestSecret));
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(body.success.defaultDeliverable).to.not.be.undefined;
		expect(body.success.defaultDeliverable).to.equal(null);
		expect(body.success.deliverableIds).to.not.be.undefined;
		expect(body.success.deliverableIds).to.be.of.length(5);

		const dc = DatabaseController.getInstance();
		const cr = await dc.getCourseRecord();
		cr.defaultDeliverableId = TestHarness.DELIVID0;
		await dc.writeCourseRecord(cr);

		try {
			response = await request(app).get(url).set("token", Config.getInstance().getProp(ConfigKey.autotestSecret));
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(body.success.defaultDeliverable).to.not.be.undefined;
		expect(body.success.defaultDeliverable).to.equal(TestHarness.DELIVID0);
	}).timeout(TIMEOUT);

	it("Should reject an authorized result", async function () {
		let response = null;
		const url = "/portal/at/result";

		let body = null;
		try {
			response = await request(app).post(url).send(body).set("token", "INVALIDTOKEN");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response.status + " -> " + JSON.stringify(response.body));
		expect(response.status).to.equal(400);
		expect(body).to.not.be.null;
		expect(body?.success).to.be.undefined;
		expect(body?.failure).to.not.be.undefined;
	});

	it("Should accept a valid result payload", async function () {
		let response = null;
		const url = "/portal/at/result";
		const body = TestHarness.createResult(TestHarness.DELIVID0, TestHarness.REPONAME1, [TestHarness.USER1.id], 50);

		try {
			response = await request(app).post(url).send(body).set("token", Config.getInstance().getProp(ConfigKey.autotestSecret));
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		expect(response).to.not.be.null;
		Log.test(response?.status + " -> " + JSON.stringify(response?.body));
		expect(response?.status).to.equal(200);
		expect(response?.body.success).to.not.be.undefined;
	}).timeout(TIMEOUT);

	it("Should reject an invalid result payload", async function () {
		let response = null;
		const url = "/portal/at/result";

		const body = {
			// : IAutoTestResult
			delivId: TestHarness.DELIVID0,
			repoId: TestHarness.REPONAME1,
			timestamp: 0,
			commitURL: "url",
			commitSHA: "sha",
			input: {},
			output: {},
		};

		delete body.delivId; // remove required field

		try {
			response = await request(app).post(url).send(body).set("token", Config.getInstance().getProp(ConfigKey.autotestSecret));
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		expect(response).to.not.be.null;
		Log.test(response?.status + " -> " + JSON.stringify(response?.body));
		expect(response?.status).to.equal(400);
		expect(response?.body.success).to.be.undefined;
		expect(response?.body.failure).to.not.be.undefined;
	}).timeout(TIMEOUT);

	it("Should reject a feedbackDelay request with a bad secret", async function () {
		const url = "/portal/at/feedbackDelay";
		const body = { delivId: TestHarness.DELIVID0, personId: TestHarness.USER1.id, timestamp: Date.now() };

		const response = await request(app).post(url).send(body).set("token", "INVALID");
		Log.test("feedbackDelay bad secret: " + response.status + " -> " + JSON.stringify(response.body));

		expect(response.status).to.equal(400);
		expect(response.body?.success).to.be.undefined;
		expect(response.body?.failure).to.not.be.undefined;
	});

	it("Should return the course's feedbackDelay answer when it implements one", async function () {
		// the path a course plugin (cs310) takes: the controller's answer is passed through as-is,
		// so AutoTest can show the student the course's own message
		const url = "/portal/at/feedbackDelay";
		const body = { delivId: TestHarness.DELIVID0, personId: TestHarness.USER1.id, timestamp: Date.now() };
		const answer = { accepted: false, message: "Next request allowed in 12 minutes.", fullMessage: "Rate limited." };

		const realFactory = Factory.getCourseController;
		Factory.getCourseController = async () => ({ requestFeedbackDelay: async () => answer }) as any;
		let response: any = null;
		try {
			response = await request(app).post(url).send(body).set("token", Config.getInstance().getProp(ConfigKey.autotestSecret));
		} finally {
			Factory.getCourseController = realFactory;
		}
		Log.test("feedbackDelay implemented: " + response.status + " -> " + JSON.stringify(response.body));

		expect(response.status).to.equal(200);
		expect(response.body.success.feedbackDelay).to.deep.equal(answer);
	});

	it("Should answer 400, not 500, to a body that is not JSON", async function () {
		// the backend installs its own JSON parser (so an empty body is {}); a malformed body still
		// has to be the client's error rather than a crash in the parser
		const url = "/portal/at/feedbackDelay";

		const response = await request(app)
			.post(url)
			.set("Content-Type", "application/json")
			.set("token", Config.getInstance().getProp(ConfigKey.autotestSecret))
			.send("{not json");
		Log.test("malformed JSON: " + response.status + " -> " + JSON.stringify(response.body));

		expect(response.status).to.equal(400);
	});

	it("Should report feedbackDelay as not implemented for the default course controller", async function () {
		// the default CourseController returns null here, which the route reports as 204 rather
		// than as an error; a course plugin that implements it returns 200 with the delay instead
		const url = "/portal/at/feedbackDelay";
		const body = { delivId: TestHarness.DELIVID0, personId: TestHarness.USER1.id, timestamp: Date.now() };

		const response = await request(app).post(url).send(body).set("token", Config.getInstance().getProp(ConfigKey.autotestSecret));
		Log.test("feedbackDelay default: " + response.status + " -> " + JSON.stringify(response.body));

		// 204 is the "no opinion" answer; it must not be conflated with a failure
		expect(response.status).to.equal(204);
		expect(response.body?.failure).to.be.undefined;
	});

	it("Should not grant staff or admin rights to an unknown githubId", async function () {
		// isStaff is a permission question, so an unknown user is simply not staff (200/false)
		const unknown = "githubUserThatDoesNotExist_" + Date.now();
		const token = Config.getInstance().getProp(ConfigKey.autotestSecret);

		const staffRes = await request(app)
			.get("/portal/at/isStaff/" + unknown)
			.set("token", token);
		Log.test("isStaff unknown: " + staffRes.status + " -> " + JSON.stringify(staffRes.body));
		expect(staffRes.status).to.equal(200);
		expect(staffRes.body?.success?.isStaff, "unknown user was reported as staff").to.equal(false);
		expect(staffRes.body?.success?.isAdmin, "unknown user was reported as admin").to.equal(false);
	});

	it("Should 404 a personId lookup for an unknown githubId", async function () {
		const unknown = "githubUserThatDoesNotExist_" + Date.now();
		const token = Config.getInstance().getProp(ConfigKey.autotestSecret);

		const personRes = await request(app)
			.get("/portal/at/personId/" + unknown)
			.set("token", token);
		Log.test("personId unknown: " + personRes.status + " -> " + JSON.stringify(personRes.body));
		expect(personRes.status).to.equal(404);
		expect(personRes.body?.failure).to.not.be.undefined;
	});

	it("Should respond to a valid result request", async function () {
		let response = null;
		const ref = encodeURIComponent("refs/heads/main");
		const url = "/portal/at/result/" + TestHarness.DELIVID0 + "/" + TestHarness.REPONAME1 + "/sha/" + ref;
		let body = null;
		try {
			response = await request(app).get(url).set("token", Config.getInstance().getProp(ConfigKey.autotestSecret));
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(body?.success).to.not.be.undefined;
		expect(body?.failure).to.be.undefined;
	});

	it("Should reject an unauthorized result request", async function () {
		let response = null;
		const ref = encodeURIComponent("refs/heads/main");
		const url = "/portal/at/result/" + TestHarness.DELIVID0 + "/" + TestHarness.REPONAME1 + "/sha/" + ref;
		let body = null;
		try {
			response = await request(app).get(url).set("token", "INVALID");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body?.success).to.be.undefined;
		expect(body?.failure).to.not.be.undefined;
	});

	it("Should accept a valid promotePush request", async function () {
		let response = null;
		const url = "/portal/at/promotePush";

		const input = TestHarness.createContainerInput();
		// input.delivId = TestHarness.DELIVID1;
		// input.target.delivId = TestHarness.DELIVID1;
		// input.target.repoId = TestHarness.DELIVIDPROJ;

		const body = JSON.stringify(input);

		try {
			response = await request(app)
				.post(url)
				.set("Content-Type", "application/json")
				.send(body)
				.set("token", Config.getInstance().getProp(ConfigKey.autotestSecret));
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response?.status + " -> " + JSON.stringify(response?.body));
		expect(response?.status).to.equal(200);
		expect(response?.body.success).to.not.be.undefined;
		expect(response?.body.success.shouldPromote).to.not.be.undefined;
		// this is not great, but the default controller always returns false
		expect(response?.body.success.shouldPromote).to.be.false;
	}).timeout(TIMEOUT);

	it("Should not accept an invalid promotePush request", async function () {
		let response = null;
		const url = "/portal/at/promotePush";

		const input = TestHarness.createContainerInput();
		const body = JSON.stringify(input);

		try {
			// NOTE: Content-Type is explicit because body is a pre-serialized string; supertest
			// would otherwise label it text/plain, which Fastify rejects with a 415. Restify parsed
			// whatever it was given. Real callers (ClassPortal) already send application/json.
			response = await request(app).post(url).set("Content-Type", "application/json").send(body).set("token", "BAD_TOKEN");
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response?.status + " -> " + JSON.stringify(response?.body));
		expect(response?.status).to.equal(400);
	}).timeout(TIMEOUT);

	it("Should reject an unauthorized isStaff request", async function () {
		let response = null;
		const url = "/portal/at/isStaff/rtholmes";
		let body = null;
		try {
			response = await request(app).get(url).set("token", "INVALID");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body?.success).to.be.undefined;
		expect(body?.failure).to.not.be.undefined;
	});

	it("Should respond to a valid isStaff request for staff", async function () {
		let response = null;
		let body: AutoTestAuthPayload;
		const url = "/portal/at/isStaff/" + TestHarness.ADMINSTAFF1.github;
		try {
			response = await request(app).get(url).set("token", Config.getInstance().getProp(ConfigKey.autotestSecret));
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(body.success).to.not.be.undefined;
		expect(body.success.isStaff).to.not.be.undefined;
		expect(body.success.isStaff).to.be.true;
		expect(body.success.isAdmin).to.be.true;
	});

	it("Should respond to a valid isStaff request for non-staff", async function () {
		let response = null;
		let body: AutoTestAuthPayload;
		const url = "/portal/at/isStaff/INVALIDUSERNAME";
		try {
			response = await request(app).get(url).set("token", Config.getInstance().getProp(ConfigKey.autotestSecret));
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(body.success).to.not.be.undefined;
		expect(body.success.isStaff).to.not.be.undefined;
		expect(body.success.isAdmin).to.not.be.undefined;
		expect(body.success.isStaff).to.be.false;
		expect(body.success.isAdmin).to.be.false;
	}).timeout(TestHarness.TIMEOUT);

	it("Should reject an unauthorized personId request", async function () {
		let response = null;
		const url = "/portal/at/personId/rtholmes";
		let body = null;
		try {
			response = await request(app).get(url).set("token", "INVALID");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body?.success).to.be.undefined;
		expect(body?.failure).to.not.be.undefined;
	});

	it("Should respond to a valid personId request", async function () {
		let response = null;
		let body: AutoTestAuthPayload;
		const url = "/portal/at/personId/" + TestHarness.USER1.github; // AutoTest only knows about githubId not personId
		try {
			response = await request(app).get(url).set("token", Config.getInstance().getProp(ConfigKey.autotestSecret));
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(body.success).to.not.be.undefined;
		expect(body.success.personId).to.not.be.undefined;
		expect(body.success.personId).to.be.an("string"); // TODO: check what it is?
	});

	it("Should reject an unauthorized container request", async function () {
		let response = null;
		const url = "/portal/at/container/d0";
		let body = null;
		try {
			response = await request(app).get(url).set("token", "INVALID");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body?.success).to.be.undefined;
		expect(body?.failure).to.not.be.undefined;
	});

	it("Should respond to a valid container request for a deliverable", async function () {
		let response = null;
		const url = "/portal/at/container/d0";
		let body: AutoTestConfigPayload;
		try {
			response = await request(app).get(url).set("token", Config.getInstance().getProp(ConfigKey.autotestSecret));
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(body.success).to.not.be.undefined;
		expect(body.success.dockerImage).to.not.be.undefined;
		expect(body.success.studentDelay).to.not.be.undefined;
		expect(body.success.maxExecTime).to.not.be.undefined;
		expect(body.success.regressionDelivIds).to.not.be.undefined;
		expect(body.success.regressionDelivIds).to.be.an("array");
	});

	it("Should respond to an invalid container request", async function () {
		let response = null;
		const url = "/portal/at/container/d9997";
		let body: AutoTestConfigPayload;
		try {
			response = await request(app).get(url).set("token", Config.getInstance().getProp(ConfigKey.autotestSecret));
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body.success).to.be.undefined;
		expect(body.failure).to.not.be.undefined;
		expect(body.failure.message).to.not.be.undefined;
	});

	it("Should reject an unauthorized grade request", async function () {
		let response = null;
		const url = "/portal/at/grade";
		let body = null;
		try {
			response = await request(app).post(url).send({}).set("token", "INVALID");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body?.success).to.be.undefined;
		expect(body?.failure).to.not.be.undefined;
	});

	it("Should be able to receive a grade event", async function () {
		let response = null;

		const gradePayload: AutoTestGradeTransport = {
			delivId: TestHarness.DELIVID0,
			score: 51,
			repoId: TestHarness.REPONAME1,
			repoURL: "repoURL",
			urlName: "urlName",
			URL: "test URL from grade record",
			comment: "test comment from grade record",
			timestamp: new Date(1400000000000 + 1000).getTime(), // within the open window
			custom: {},
		};

		const url = "/portal/at/grade";
		try {
			response = await request(app)
				.post(url)
				.send(gradePayload)
				.set("Accept", "application/json")
				.set("token", Config.getInstance().getProp(ConfigKey.autotestSecret));
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response?.status + " -> " + JSON.stringify(response?.body));
		expect(response?.status).to.equal(200);
		expect(response?.body.success).to.not.be.undefined;
		expect(response?.body.success.success).to.be.true;
	});

	it("Should reject an invalid grade event", async function () {
		let response = null;

		const gradePayload: AutoTestGradeTransport = {
			delivId: TestHarness.DELIVID0,
			score: 51,
			repoId: TestHarness.REPONAME1,
			repoURL: "repoURL",
			urlName: "urlName",
			URL: "test URL from grade record",
			comment: "test comment from grade record",
			timestamp: Date.now(),
			custom: {},
		};

		delete gradePayload.score; // remove field

		const url = "/portal/at/grade";
		try {
			response = await request(app)
				.post(url)
				.send(gradePayload)
				.set("Accept", "application/json")
				.set("token", Config.getInstance().getProp(ConfigKey.autotestSecret));
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response?.status + " -> " + JSON.stringify(response?.body));
		expect(response?.status).to.equal(400);
		expect(response?.body.failure).to.not.be.undefined;
		expect(response?.body.failure.message).to.be.a("string");
	});

	// this will always fail locally now that we check the IP of the host
	it("Should be able to receive a Webhook event from GitHub, but fail gracefully.", async function () {
		// only run this test in CI
		if (TestHarness.isCI() === false) {
			return;
		}

		// NOTE: this is a terrible test; without the service running we get nothing
		let response = null;
		const body = fs.readJSONSync(__dirname + "/../../../../autotest/test/githubEvents/push_master-branch.json"); // __dirname
		const autotestUrl = Config.getInstance().getProp(ConfigKey.autotestUrl);

		const url = "/portal/githubWebhook";
		try {
			// signed, or the portal refuses it before it ever tries to reach AutoTest
			const rawBody = JSON.stringify(body);
			response = await request(app)
				.post(url)
				.set("Content-Type", "application/json")
				.set("Accept", "application/json")
				.set("X-GitHub-Event", "push")
				.set("X-Hub-Signature-256", WebhookSignature.sign(rawBody, Config.getInstance().getProp(ConfigKey.autotestSecret)))
				.send(rawBody);
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response?.status + " -> " + JSON.stringify(response.body));
		expect(response?.status).to.equal(400); // really should be 200, but AutoTest is not running so it will return this error
		const text = response.text;
		if (autotestUrl.indexOf("localhost") > -1) {
			expect(text.indexOf("ECONNREFUSED")).to.be.greaterThan(0); // at least make sure it fails for the right reason
		} else {
			expect(text.indexOf("ENOTFOUND")).to.be.greaterThan(0); // non-localhost autotest hostname name results in different error
		}
	});

	describe("Grading Image Docker Tasks (Portal side)", function () {
		// NOTE: who may call these routes is covered above ("who may use the image routes"), where
		// a stub stands in for AutoTest. What is left here is the case with nothing listening at
		// all, which that stub cannot produce.
		//
		// These only test the Portal side of the grading image endpoints.
		// This is because AutoTest is not actually running here. Validating that
		// the endpoints are working correctly should be tested more completely
		// on the AutoTest side. This is specifically why success conditions are
		// not validated here.

		describe("GET /portal/at/docker/images", function () {
			const url = "/portal/at/docker/images";

			it("Should respond 500 if forwarding the request to AutoTest fails.", async function () {
				this.timeout(15000);
				let res: any;

				try {
					res = await request(app).get(url).set({ user: TestHarness.ADMIN1.id, token: TestHarness.REALTOKEN });
				} catch (err) {
					res = err;
				} finally {
					expect(res).to.haveOwnProperty("status");
					expect(res.status).to.equal(500);
				}
			});
			// it("Should respond 400 if the user privileges cannot be determined.");
			// it("Should respond 400 if the AutoTest service is malformed.");
		});

		describe("POST /portal/at/docker/image", function () {
			const url = "/portal/at/docker/image";
			const body = {};

			it("Should respond 500 if forwarding the request to AutoTest fails.", async function () {
				this.timeout(15000);
				let res: any;

				try {
					res = await request(app).post(url).set({ user: TestHarness.ADMIN1.id, token: TestHarness.REALTOKEN }).send(body);
				} catch (err) {
					res = err;
				} finally {
					Log.test("proxy failure -> " + res?.status + "; headers: " + JSON.stringify(res?.headers));
					expect(res).to.haveOwnProperty("status");
					expect(res.status).to.equal(500);

					// NOTE: under restify this route wrote an empty keep-alive chunk (res.write(""))
					// before the forward completed, so a failure arrived with the transfer already
					// committed as chunked. Fastify does not commit the reply until the forward has
					// succeeded (reply.hijack() runs after the fetch resolves), so the failure path
					// is now a clean 500 rather than a half-written stream. The success path still
					// streams; the AutoTest side of that is covered by AutoTestServerSpec.
					// the admin UI reads this from the browser, so CORS has to survive the failure path
					expect(res.headers["access-control-allow-origin"]).to.equal("*");
				}
			});

			// This is only for debugging, to work, an AutoTest instance must be running
			// on the host (that is why this is skipped by default)
			it.skip("Should be able to create a grading image, if AT is running.", async function () {
				this.timeout(5 * 60 * 1000); // up to 5 mins
				let res: any;

				try {
					const validBody = {
						remote: "https://github.com/minidocks/base.git",
						tag: "grader",
						file: "Dockerfile",
					};

					let parserData = "";
					const myParser = function (parserRes: any, callback: any) {
						parserRes.on("data", function (chunk: any) {
							Log.info("AutoTestRoutesSpec::myParser chunk; ts: " + Date.now() + "; chunk: " + chunk);
							parserData += chunk;
						});
						parserRes.on("end", function () {
							Log.info("AutoTestRoutesSpec::myParser done");
							callback(null, parserData);
						});
					};

					res = await request(app)
						.post(url)
						.set({ user: TestHarness.ADMIN1.id, token: TestHarness.REALTOKEN })
						.set("connection", "keep-alive")
						.parse(myParser)
						.send(validBody);
				} catch (err) {
					res = err;
				} finally {
					Log.test("Response code: " + res.status);
					const finalBody = res.body;
					expect(res.status).to.equal(200);
					expect(finalBody.indexOf("Successfully tagged grader:latest")).to.be.greaterThan(0);
				}
			});
		});
	});
});
