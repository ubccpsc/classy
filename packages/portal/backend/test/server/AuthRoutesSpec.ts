import { expect } from "chai";
import "mocha";

import { DatabaseController } from "@backend/controllers/DatabaseController";
import BackendServer from "@backend/server/BackendServer";
import { PersonKind } from "@backend/Types";
import Config, { ConfigKey } from "@common/Config";

import Log, { LogLevel } from "@common/Log";
import { TestHarness } from "@common/TestHarness";
import { AuthTransportPayload } from "@common/types/PortalTypes";
import type * as http from "http";
import request from "supertest";
import { StubGitHubService } from "./StubGitHubService";

describe("Auth Routes", function () {
	let app: http.Server = null; // fastify exposes the raw Node server; supertest attaches to that
	let server: BackendServer = null;

	before(async () => {
		Log.test("AuthRoutes::before - start");

		await TestHarness.suiteBefore("Auth Routes");

		// get data ready
		await TestHarness.prepareAll();

		// NOTE: need to start up server WITHOUT HTTPS for testing or strange errors crop up
		server = new BackendServer(false);

		return server
			.start()
			.then(function () {
				Log.test("AuthRoutes::before - server started");
				app = server.getServer();
			})
			.catch(function (err) {
				Log.test("AuthRoutes::before - server might already be started: " + err);
			});
	});

	after(async function () {
		Log.test("AuthRoutes::after - start");
		await server.stop();
		await TestHarness.suiteAfter("Auth Routes");
	});

	it("Should redirect /portal/auth to the GitHub OAuth authorize endpoint.", async function () {
		const response = await request(app).get("/portal/auth");
		Log.test("/portal/auth -> " + response.status + "; location: " + response.headers.location);

		expect(response.status).to.equal(302);
		expect(response.headers.location, "no Location header on the auth redirect").to.not.be.undefined;

		const host = Config.getInstance().getProp(ConfigKey.githubHost);
		expect(response.headers.location).to.contain(host + "/login/oauth/authorize");

		// the redirect must carry the configured client id, or the OAuth flow cannot complete
		expect(response.headers.location).to.contain(Config.getInstance().getProp(ConfigKey.githubClientId));
	});

	it("Should send a fresh, unguessable state with the login redirect, and keep it in a cookie.", async function () {
		// GitHub hands the state back on the callback. Without one, anyone could send a browser to the
		// callback with their own code and leave its owner logged in as them.
		const first = await request(app).get("/portal/auth");
		const second = await request(app).get("/portal/auth");

		const state = new URL(first.headers.location).searchParams.get("state");
		expect(state).to.match(/^[0-9a-f]{64}$/);
		expect(new URL(second.headers.location).searchParams.get("state")).to.not.equal(state);

		const cookie = String(first.headers["set-cookie"]);
		expect(cookie).to.contain("oauthState=" + state);
		// not readable by scripts, HTTPS only, and still sent when GitHub redirects the browser back
		expect(cookie).to.match(/;\s*HttpOnly(;|$)/);
		expect(cookie).to.match(/;\s*Secure(;|$)/);
		expect(cookie).to.match(/;\s*SameSite=Lax(;|$)/);
	});

	it("Should not authenticate a callback that has no OAuth code.", async function () {
		const response = await request(app).get("/authCallback");
		Log.test("/authCallback (no code) -> " + response.status + "; location: " + response.headers.location);

		// must not hand out a session
		expect(response.headers["set-cookie"], "a failed callback must not set a session cookie").to.be.undefined;

		// and must not report success
		expect(response.status).to.not.equal(200);
	});

	it("Should answer a CORS preflight with the headers the frontend needs.", async function () {
		const origin = Config.getInstance().getProp(ConfigKey.publichostname);
		const response = await request(app).options("/portal/getCredentials").set({ origin: origin, "access-control-request-method": "GET" });
		Log.test("preflight -> " + response.status + "; headers: " + JSON.stringify(response.headers));

		expect(response.status).to.equal(204);
		expect(response.headers["access-control-allow-credentials"]).to.equal("true");
		expect(response.headers["access-control-allow-origin"]).to.equal(origin);

		// the frontend sends user/token headers on every call, so they must be allowed through
		expect(response.headers["access-control-allow-headers"]).to.contain("user");
		expect(response.headers["access-control-allow-headers"]).to.contain("token");
		expect(response.headers["access-control-allow-methods"]).to.contain("GET");
	});

	it("Should not let a page on another origin make credentialed requests.", async function () {
		// even another ubc.ca host: it counts as the same site, so the browser attaches the portal's cookie
		// to the requests its pages make here
		const origin = "https://elsewhere.ubc.ca";
		const preflight = await request(app)
			.options("/portal/admin/course")
			.set({ origin: origin, "access-control-request-method": "POST", "access-control-request-headers": "user,token" });
		const read = await request(app).get("/portal/config").set({ origin: origin });

		for (const response of [preflight, read]) {
			expect(response.headers["access-control-allow-origin"]).to.be.undefined;
		}
	});

	/**
	 * Everything logged while `action` runs, with logging at its most detailed.
	 */
	async function logged(action: () => Promise<unknown>): Promise<string> {
		const level = Log.Level;
		// biome-ignore lint/suspicious/noConsole: console is where Log writes, so it is what is captured
		const original = console.log;
		const lines: string[] = [];
		Log.Level = LogLevel.TRACE;
		console.log = (...parts: any[]): void => {
			lines.push(parts.join(" "));
		};
		try {
			await action();
		} finally {
			console.log = original;
			Log.Level = level;
		}
		return lines.join("\n");
	}

	it("Should not write a caller's session token to the log.", async function () {
		const output = await logged(() =>
			request(app).get("/portal/getCredentials").set({ user: TestHarness.USER1.id, token: "a-session-token-to-keep-private" })
		);

		expect(output, "setup: the request was logged").to.contain("AuthRoutes::getCredentials");
		expect(output).to.not.contain("a-session-token-to-keep-private");
	});

	it("Should be able to get some credentials for an admin.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		const auth = await dc.getAuth(TestHarness.ADMIN1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: AuthTransportPayload;
		const url = "/portal/getCredentials";
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test("checking assertions on: response");

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(body.success).to.not.be.undefined;
		expect(body.success.personId).to.equal(auth.personId);
		expect(body.success.token).to.equal(auth.token);
	}).timeout(TestHarness.TIMEOUTLONG);

	it("Should be able to get some credentials for a student.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: AuthTransportPayload;
		const url = "/portal/getCredentials";
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test("checking assertions on: response");

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(body.success).to.not.be.undefined;
		expect(body.success.personId).to.equal(auth.personId);
		expect(body.success.token).to.equal(auth.token);
	}).timeout(TestHarness.TIMEOUT);

	it("Should fail to get credentials if the token is bad.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();
		const auth = await dc.getAuth(TestHarness.ADMIN1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: AuthTransportPayload;
		const url = "/portal/getCredentials";
		try {
			response = await request(app).get(url).set("user", auth.personId).set("token", "totallyINVALIDtoken");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body.failure).to.not.be.undefined;
	});

	it("Should be able to logout a student.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: AuthTransportPayload;
		const url = "/portal/logout";
		try {
			Log.test("Making request");
			response = await request(app).get(url).set("user", auth.personId).set("token", auth.token);
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test("checking assertions on: response");

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(200);
		expect(body.success).to.not.be.undefined;
	}).timeout(TestHarness.TIMEOUT);

	it("Should not log a user out without their token.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();
		await dc.writeAuth({ personId: TestHarness.USER1.id, token: "testtoken" });

		const url = "/portal/logout";
		const noToken = await request(app).get(url).set("user", TestHarness.USER1.id);
		const wrongToken = await request(app).get(url).set("user", TestHarness.USER1.id).set("token", "nottesttoken");

		for (const response of [noToken, wrongToken]) {
			expect(response.status).to.equal(400);
			expect(response.body.failure).to.not.be.undefined;
		}
		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth?.token, "the session should still be there").to.equal("testtoken");
	}).timeout(TestHarness.TIMEOUT);

	it("Should fail to logout if user is bad.", async function () {
		const dc: DatabaseController = DatabaseController.getInstance();

		// make sure there is a token to logout
		await dc.writeAuth({ personId: TestHarness.USER1.id, token: "testtoken" });

		const auth = await dc.getAuth(TestHarness.USER1.id);
		expect(auth).to.not.be.null;

		let response = null;
		let body: AuthTransportPayload;
		const url = "/portal/logout";
		try {
			Log.test("Making undefined user request");
			// undefined user
			response = await request(app).get(url).set("token", auth.token);
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test("checking assertions on: response");

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body.failure).to.not.be.undefined;

		try {
			Log.test("Making null user request");
			// null user
			response = await request(app).get(url).set("user", null).set("token", auth.token);
			Log.test("Response received");
			body = response.body;
		} catch (err) {
			Log.test("ERROR: " + err);
		}
		Log.test("checking assertions on: response");

		Log.test(response.status + " -> " + JSON.stringify(body));
		expect(response.status).to.equal(400);
		expect(body.failure).to.not.be.undefined;
	}).timeout(TestHarness.TIMEOUT);

	describe("the OAuth callback", function () {
		// AuthRoutes.performAuthCallback exchanges the code for a token and then reads the GitHub
		// username, so with nothing listening only its failure path could ever run. StubGitHubService
		// stands in for both endpoints, which makes the whole login flow testable offline -- including
		// the kind reset, which nothing else pins.
		const stub = new StubGitHubService();
		const dc = DatabaseController.getInstance();

		before(async function () {
			await stub.start();
		});

		after(async function () {
			await stub.stop();
		});

		beforeEach(function () {
			stub.reset();
		});

		/**
		 * The callback can set two cookies: the session, and the state being forgotten.
		 */
		function cookieNamed(name: string, response: request.Response): string | undefined {
			const cookies: string[] = [].concat(response.headers["set-cookie"] ?? []);
			return cookies.find((cookie) => cookie.indexOf(name + "=") === 0);
		}

		/**
		 * What GitHub does with a login this browser started: comes back with a code, and with the
		 * state it was sent, while the browser still holds the cookie that state was kept in.
		 */
		async function callback(code: string): Promise<request.Response> {
			const started = await request(app).get("/portal/auth");
			const state = new URL(started.headers.location).searchParams.get("state");
			return request(app)
				.get("/authCallback?code=" + code + "&state=" + state)
				.set({ host: "localhost:3000", cookie: "oauthState=" + state });
		}

		it("Should exchange the code and set a session cookie for a registered user.", async function () {
			stub.login = TestHarness.USER1.github;

			const response = await callback("someOAuthCode");
			Log.test("callback -> " + response.status + "; cookie: " + response.headers["set-cookie"]);

			expect(response.status, "a successful login redirects").to.equal(302);

			// the frontend reads "<token>__<user>" back out of this cookie
			const cookie = cookieNamed("token", response);
			expect(cookie).to.contain(stub.accessToken);
			expect(cookie).to.contain("__" + TestHarness.USER1.id);

			// and the token is persisted, or every later request would be unauthenticated
			const auth = await dc.getAuth(TestHarness.USER1.id);
			expect(auth, "an Auth record must be written").to.not.be.null;
			expect(auth.token).to.equal(stub.accessToken);
		});

		it("Should not write the new session's token, or the OAuth client secret, to the log.", async function () {
			stub.login = TestHarness.USER1.github;

			const output = await logged(() => callback("someOAuthCode"));

			expect(output, "setup: the login was logged").to.contain("AuthRoutes::performAuthCallback");
			expect(output).to.not.contain(stub.accessToken);
			expect(output).to.not.contain(Config.getInstance().getProp(ConfigKey.githubClientSecret));
		});

		it("Should set a session cookie that is sent over HTTPS only, and not with other sites' requests.", async function () {
			stub.login = TestHarness.USER1.github;

			const response = await callback("someOAuthCode");

			const cookie = cookieNamed("token", response);
			expect(cookie).to.match(/;\s*Secure(;|$)/);
			expect(cookie).to.match(/;\s*SameSite=Lax(;|$)/);
		});

		it("Should forget the state once it has been used, whether or not the login then succeeds.", async function () {
			stub.login = TestHarness.USER1.github;
			const succeeded = await callback("someOAuthCode");
			stub.tokenExchangeSucceeds = false;
			const failed = await callback("expiredCode");

			for (const response of [succeeded, failed]) {
				// an empty value that has already expired, for the path the cookie was set on
				expect(cookieNamed("oauthState", response)).to.match(/^oauthState=;.*Max-Age=0;.*Path=\/authCallback(;|$)/);
			}
		});

		it("Should reset the person's kind on login.", async function () {
			// AuthRoutes deliberately clears kind ("forces update of user role on login") so
			// AuthController.personPrivileged re-derives it from GitHub team membership. Everything
			// that reads kind depends on this happening, and nothing tested it: the grades page's
			// Kind column shows blank for exactly this window.
			const before = await dc.getPerson(TestHarness.USER1.id);
			before.kind = PersonKind.STUDENT;
			await dc.writePerson(before);

			stub.login = TestHarness.USER1.github;
			await callback("someOAuthCode");

			const after = await dc.getPerson(TestHarness.USER1.id);
			expect(after.kind, "kind must be cleared so it is re-derived").to.be.null;
		});

		it("Should send an unregistered GitHub user to the invalid page, with no session.", async function () {
			// the default CourseController.handleUnknownUser returns null, so there is never a person
			stub.login = "someoneNotInTheCourse";

			const response = await callback("someOAuthCode");
			Log.test("unknown user -> " + response.status + "; location: " + response.headers.location);

			expect(response.status).to.equal(302);
			expect(response.headers.location, "unknown users land on the invalid screen").to.contain("invalid.html");
			expect(cookieNamed("token", response), "and must not be given a session").to.be.undefined;
		});

		it("Should report a failed token exchange rather than hanging.", async function () {
			// an expired or replayed code; restify used to end the chain without replying, leaving
			// the request open until the client timed out
			stub.tokenExchangeSucceeds = false;
			stub.login = TestHarness.USER1.github;

			const response = await callback("expiredCode");
			Log.test("failed exchange -> " + response.status);

			expect(response.status).to.equal(400);
			expect(response.text).to.contain("Authentication failed");
		});

		it("Should send the code and this application's credentials to GitHub's token endpoint.", async function () {
			stub.login = TestHarness.USER1.github;

			await callback("someOAuthCode");

			const exchange = stub.requests.find((req) => req.url.indexOf("/login/oauth/access_token") === 0);
			expect(exchange.method).to.equal("POST");
			const sent = new URLSearchParams(exchange.body);
			expect(sent.get("code")).to.equal("someOAuthCode");
			expect(sent.get("client_id")).to.equal(Config.getInstance().getProp(ConfigKey.githubClientId));
			expect(sent.get("client_secret")).to.equal(Config.getInstance().getProp(ConfigKey.githubClientSecret));
		});

		it("Should send a callback for a login this browser did not start back to the front page, without calling GitHub.", async function () {
			// the front page and not an error: this is also what a login left open too long, or started
			// again in a second tab, looks like, and from the front page it can simply be started again
			stub.login = TestHarness.USER1.github;
			const started = await request(app).get("/portal/auth");
			const state = new URL(started.headers.location).searchParams.get("state");
			const code = "/authCallback?code=someOAuthCode";
			const attempts: { [why: string]: { url: string; cookie: string } } = {
				"no state at all": { url: code, cookie: "" },
				"a state, but no cookie": { url: code + "&state=" + state, cookie: "" },
				"a cookie, but no state": { url: code, cookie: "oauthState=" + state },
				"a state from another browser": { url: code + "&state=" + "0".repeat(64), cookie: "oauthState=" + state },
			};

			for (const why of Object.keys(attempts)) {
				const response = await request(app).get(attempts[why].url).set({ host: "localhost:3000", cookie: attempts[why].cookie });

				expect(response.status, why).to.equal(302);
				expect(response.headers.location, why).to.equal("/");
				expect(response.headers["set-cookie"], why + ": no session").to.be.undefined;
			}
			expect(stub.requests, "nothing was sent to GitHub").to.have.lengthOf(0);
		});

		it("Should not call GitHub at all when the callback carries no code.", async function () {
			// a login this browser did start, so it is the missing code that stops it, not the state
			const started = await request(app).get("/portal/auth");
			const state = new URL(started.headers.location).searchParams.get("state");

			const response = await request(app)
				.get("/authCallback?state=" + state)
				.set({ host: "localhost:3000", cookie: "oauthState=" + state });

			expect(response.status).to.equal(400);
			expect(cookieNamed("token", response)).to.be.undefined;
			expect(stub.requests, "no code means nothing to exchange").to.have.lengthOf(0);
		});
	});
});
