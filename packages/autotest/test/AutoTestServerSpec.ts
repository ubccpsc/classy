import { expect } from "chai";
import "mocha";
import AutoTestServer from "@autotest/server/AutoTestServer";
import { DatabaseController } from "@backend/controllers/DatabaseController";

import Config, { ConfigKey } from "@common/Config";
import Log from "@common/Log";
import { TestHarness } from "@common/TestHarness";
import { WebhookSignature } from "@common/WebhookSignature";
import type * as http from "http";
import request from "supertest";

describe("AutoTest AutoTestServer", function () {
	const TIMEOUT = 1000;
	let app: http.Server = null; // fastify exposes the raw Node server; supertest attaches to that
	let server: AutoTestServer = null;

	before(async () => {
		Log.test("AutoTestServerSpec::before - start");

		await TestHarness.suiteBefore("AutoTestServerSpec");
		await TestHarness.prepareAll();

		Config.getInstance().setProp(ConfigKey.org, Config.getInstance().getProp(ConfigKey.testorg));
		Config.getInstance().setProp(ConfigKey.name, Config.getInstance().getProp(ConfigKey.testname));

		DatabaseController.getInstance(); // invoke early
		// await db.clearData(); // nuke everything

		// NOTE: need to start up server WITHOUT HTTPS for testing or strange errors crop up
		server = new AutoTestServer();

		try {
			await server.start();
			Log.test("AutoTestServerSpec::before - server started");
			// Log.test("orgName: " + Test.ORGNAME);
			app = server.getServer();
		} catch (err) {
			Log.test("AutoTestServerSpec::before - server might already be started: " + err);
		}
		expect(app).to.not.be.null; // this is a terrible assert but need some indication (other than log output) that this failed.
	});

	async function createImage(opts: any) {
		Log.test("createImage(); start");

		let output = "";
		const streamParser = function (streamRes: any, callback: any) {
			streamRes.data = "";
			streamRes.on("data", function (chunk: any) {
				chunk = chunk.toString();
				Log.test("createImage(); chunk received: " + chunk);
				output = output + chunk;
			});
			streamRes.on("end", function () {
				Log.test("createImage(); done - data:\n" + output);
				callback(null, output, "text");
			});
		};

		Log.test("createImage(); requesting image creation");
		const url = "/docker/image";
		const res = await request(app).post(url).set("user", TestHarness.ADMIN1.github).parse(streamParser).send(opts);

		Log.test("createImage(); image creation requested");

		return { res: res, output: output };
	}

	it("Should report AutoTest status.", async function () {
		const res = await request(app).get("/status").set("user", TestHarness.ADMIN1.github);
		Log.test("/status -> " + res.status + "; body: " + JSON.stringify(res.body));

		expect(res.status).to.equal(200);

		// the payload is the queue status; assert it is a real object, not an empty 200
		expect(res.body).to.be.an("object");
		expect(Object.keys(res.body).length, "status payload was empty").to.be.greaterThan(0);
	});

	/**
	 * Signs a payload the way GitHub does. WebhookSignature.sign is itself pinned against a
	 * hand-computed HMAC in the portal's WebhookSignatureSpec.
	 */
	function sign(rawBody: string): string {
		return WebhookSignature.sign(rawBody, Config.getInstance().getProp(ConfigKey.autotestSecret));
	}

	function deliver(event: string, rawBody: string, signature?: string) {
		const req = request(app).post("/githubWebhook").set("X-GitHub-Event", event).set("Content-Type", "application/json");
		if (typeof signature === "string") {
			req.set("X-Hub-Signature-256", signature);
		}
		return req.send(rawBody);
	}

	it("Should answer a signed GitHub ping webhook with pong.", async function () {
		// this is the handshake GitHub performs when a webhook is added; if it stops working the
		// hook is marked as failing on every repo, which is silent from the server side. GitHub
		// signs pings like any other delivery.
		const rawBody = JSON.stringify({ zen: "test ping" });
		const res = await deliver("ping", rawBody, sign(rawBody));
		Log.test("/githubWebhook ping -> " + res.status + "; text: " + res.text);

		expect(res.status).to.equal(200);
		expect(res.text, "ping did not produce a pong").to.contain("pong");
	});

	/**
	 * The webhook signature check, end-to-end, including the raw-body capture in AutoTestServer's
	 * content type parser.
	 *
	 * NOTE: nothing here switches enforcement on. It used to be off by default, with these tests
	 * turning it on for themselves, so they passed while production accepted anything. What is
	 * being tested is what the server does as shipped.
	 */
	describe("GitHub webhook signature verification", function () {
		it("Should accept a correctly signed payload.", async function () {
			const rawBody = JSON.stringify({ zen: "signed ping" });

			const res = await deliver("ping", rawBody, sign(rawBody));
			Log.test("signed webhook -> " + res.status + "; text: " + res.text);

			expect(res.status).to.equal(200);
			expect(res.text).to.contain("pong");
		});

		it("Should act on a correctly signed event that is not a ping.", async function () {
			// an issue comment that does not mention the bot: parsed, and deliberately ignored
			const rawBody = JSON.stringify({ action: "created", comment: { body: "looks good to me" }, issue: { number: 1 } });

			const res = await deliver("issue_comment", rawBody, sign(rawBody));
			Log.test("signed issue_comment -> " + res.status);

			expect(res.status).to.equal(200);
		});

		it("Should reject an unsigned or incorrectly signed ping.", async function () {
			const rawBody = JSON.stringify({ zen: "unsigned ping" });

			let res = await deliver("ping", rawBody);
			Log.test("unsigned webhook -> " + res.status + "; text: " + res.text);
			expect(res.status).to.equal(400);
			expect(res.text).to.contain("Invalid payload signature");

			// a well-formed signature over _different_ bytes must not verify either
			res = await deliver("ping", rawBody, sign(JSON.stringify({ zen: "some other payload" })));
			Log.test("wrongly signed webhook -> " + res.status + "; text: " + res.text);
			expect(res.status).to.equal(400);
			expect(res.text).to.contain("Invalid payload signature");
		});

		it("Should reject unsigned push, commit comment and issue comment events without acting on them.", async function () {
			// These are the events that make AutoTest do something: clone, grade, comment. An unsigned
			// one must be turned away at the door, before any of its contents are read.
			const sha = "bbe3980fff47b7d6a921e9f89c6727bea639589c";
			const repository = { name: "d1_project9999", full_name: "someorg/d1_project9999" };
			const events: { [event: string]: any } = {
				push: { ref: "refs/heads/main", repository: repository, pusher: { name: "someone" }, commits: [{ id: sha, url: "x" }] },
				commit_comment: { comment: { commit_id: sha, body: "@bot #d1", user: { login: "someone" }, html_url: "x#c1" }, repository },
				issue_comment: { action: "created", comment: { body: "hello" }, issue: { number: 1 } },
			};

			for (const event of Object.keys(events)) {
				const res = await deliver(event, JSON.stringify(events[event]));
				Log.test("unsigned " + event + " -> " + res.status + "; text: " + res.text);
				expect(res.status, event).to.equal(400);
				expect(res.text, event).to.contain("Invalid payload signature");
			}
		});
	});

	it("Should be able to list docker images.", async function () {
		let res: any;
		try {
			Log.test("requesting docker listing");
			const url = "/docker/images";
			res = await request(app).get(url).set("user", TestHarness.ADMIN1.github);
			Log.test("docker listing returned");
		} catch (err) {
			res = err;
		} finally {
			const body = res.body;
			Log.test("Docker images: " + JSON.stringify(body));
			expect(res.status).to.equal(200);
			expect(body).to.be.an("Array");
		}
	});

	it("Should successfully create a docker image.", async function () {
		// this will be slow the first time (~5 minutes), but fast thereafter (~5 seconds)
		// once docker has cached the image

		// needs a real daemon: builds from a remote git context, which the daemon fetches itself
		TestHarness.requiresDocker(this);

		// valid opts
		const opts = {
			remote: "https://github.com/minidocks/base.git",
			tag: "grader",
			file: "Dockerfile",
		};

		let res;
		let output;
		try {
			const retVal = await createImage(opts);
			res = retVal.res;
			output = retVal.output;
		} catch (err) {
			Log.error("Error encountered", err.message);
			res = err;
		} finally {
			Log.test("Stream data: " + output);
			expect(res.status).to.equal(200);
			expect(output).to.contain("Successfully built");
		}
	}).timeout(TIMEOUT * 60 * 10);

	it("Should fail to create a docker image for a bad remote.", async function () {
		// needs a real daemon; asserts the daemon's error is surfaced rather than hung on
		TestHarness.requiresDocker(this);

		// invalid repo
		const opts = {
			remote: "https://github.com/INVALID/base.git",
			tag: "tagname",
			file: "Dockerfile",
		};

		let res;
		let output;
		try {
			const retVal = await createImage(opts);
			res = retVal.res;
			output = retVal.output;
		} catch (err) {
			Log.error("Error encountered", err.message);
			res = err;
		} finally {
			Log.test("Stream data: " + output);
			expect(res.status).to.equal(200);
			expect(res).to.haveOwnProperty("status");
			expect(output).to.contain("error fetching");
		}
	}).timeout(TIMEOUT * 10);

	// NOTE: the image-build endpoint streams, so its response is hijacked from the framework and
	// written to the raw socket. Validation therefore has to happen *before* the hijack -- once the
	// socket is taken over there is no way to send a normal error response. These pin that split:
	// a malformed request must still get a plain 400, not a truncated stream or a hung connection.

	it("Should reject an image build that is missing required parameters.", async function () {
		const cases = [
			{ missing: "remote", body: { tag: "tagname", file: "Dockerfile" } },
			{ missing: "tag", body: { remote: "https://github.com/minidocks/base.git", file: "Dockerfile" } },
			{ missing: "file", body: { remote: "https://github.com/minidocks/base.git", tag: "tagname" } },
		];

		for (const c of cases) {
			const res = await request(app).post("/docker/image").set("user", TestHarness.ADMIN1.github).send(c.body);
			Log.test("missing " + c.missing + " -> " + res.status + "; body: " + JSON.stringify(res.text));

			expect(res.status, "missing " + c.missing + " should be rejected").to.equal(400);
			expect(res.text, "error should name the missing parameter").to.contain(c.missing);
		}
	}).timeout(TIMEOUT);

	it("Should refuse to remove a docker image without the AutoTest secret.", async function () {
		// the secret is checked before the daemon is contacted, so this holds even where Docker
		// is unavailable; it is the only thing stopping an unauthenticated image deletion
		const res = await request(app).del("/docker/image/sometag").set("user", TestHarness.ADMIN1.github).set("token", "NOT_THE_SECRET");
		Log.test("remove with bad secret -> " + res.status + "; body: " + JSON.stringify(res.body));

		expect(res.status).to.equal(403);
		expect(res.body?.success).to.equal(false);
		expect(res.body?.message).to.contain("secret mismatch");
	}).timeout(TIMEOUT);

	it("Should report a removal request for a tag that matches no image.", async function () {
		const atSecret = Config.getInstance().getProp(ConfigKey.autotestSecret);
		const res = await request(app)
			.del("/docker/image/tagThatMatchesNothing" + Date.now())
			.set("user", TestHarness.ADMIN1.github)
			.set("token", atSecret);
		Log.test("remove unknown tag -> " + res.status + "; body: " + JSON.stringify(res.body));

		expect(res.status).to.equal(400);
		expect(res.body?.success).to.equal(false);
		expect(res.body?.message, "should say the tag is unknown").to.be.a("string");
	}).timeout(TIMEOUT);

	it("Should be able to remove a docker image, even one that has dependent child images.", async function () {
		// Re-enabled 2026-09-08. This used to fail whenever the grader image had a child layer:
		// removeDockerImage() resolved the tag to an Id and remove()d by Id, which Docker refuses
		// outright ("(HTTP 409) conflict ... cannot be forced ... dependent child images"). The handler
		// now falls back to untagging by RepoTag, which is what the admin actually wants and is
		// always permitted. The build test above guarantees a `grader` image exists.
		TestHarness.requiresDocker(this);
		const atSecret = Config.getInstance().getProp(ConfigKey.autotestSecret);

		const before = await request(app).get('/docker/images?filters={"reference":["grader"]}').set("user", TestHarness.ADMIN1.github);
		expect(before.status).to.equal(200);
		expect(before.body, "the build test should have left a grader image").to.have.length.greaterThan(0);
		const imgId: string = before.body[0].Id;

		const res = await request(app)
			.del("/docker/image/" + imgId)
			.set("user", TestHarness.ADMIN1.github)
			.set("token", atSecret);
		Log.test("remove -> " + res.status + "; body: " + JSON.stringify(res.body));
		expect(res.status).to.equal(200);
		expect(res.body?.success).to.equal(true);

		const after = await request(app).get('/docker/images?filters={"reference":["grader"]}').set("user", TestHarness.ADMIN1.github);
		expect(
			after.body.map((i: any) => i.Id),
			"the grader tag must be gone"
		).to.not.include(imgId);
	}).timeout(TIMEOUT * 6);

	it("Should refuse to remove a docker image when no secret is provided.", async function () {
		// NOTE: needs no Docker. removeDockerImage() checks the secret before it contacts the daemon
		// (AutoTestRouteHandler.ts:437), so this is the missing-header counterpart to the bad-header
		// case above: request.headers.token is undefined rather than merely wrong.
		//
		// This was previously an xit that first listed images and asserted length > 0, which made an
		// authorization test depend on a live daemon and on a prior build having run. Dropping that
		// prerequisite is what let it be revived; the assertion it actually cares about is unchanged.
		const res = await request(app).del("/docker/image/sometag").set("user", TestHarness.USER1.github);
		Log.test("remove with no secret -> " + res.status + "; body: " + JSON.stringify(res.body));

		expect(res.status).to.equal(403);
		expect(res.body?.success).to.equal(false);
		expect(res.body?.message, "should name the secret mismatch").to.contain("secret mismatch");
	}).timeout(TIMEOUT);
});
