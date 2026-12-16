import { AuthController } from "@backend/controllers/AuthController";
import { DatabaseController } from "@backend/controllers/DatabaseController";
import { PersonController } from "@backend/controllers/PersonController";
import { Factory } from "@backend/Factory";
import IREST, { type ClassyRequest } from "@backend/server/IREST";
import { Auth } from "@backend/Types";
import Config, { ConfigKey } from "@common/Config";
import Log from "@common/Log";
import { Secrets } from "@common/Secrets";
import { AuthTransportPayload, Payload } from "@common/types/PortalTypes";
import * as cookie from "cookie";
import * as crypto from "crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import fetch, { RequestInit } from "node-fetch";

/**
 * Just a large body of static methods for translating between Fastify and the remainder of the system.
 */
export class AuthRoutes implements IREST {
	private static ac = new AuthController();

	/**
	 * The cookie that remembers the state sent to GitHub with a login, so the callback can tell a
	 * login this browser started from one somebody else is trying to finish in it.
	 */
	private static readonly STATE_COOKIE = "oauthState";

	public registerRoutes(server: FastifyInstance): void {
		Log.info("AuthRoutes::registerRoutes() - start");

		// NOTE: CORS preflights used to be handled here by hanging handlePreflight off restify's
		// "MethodNotAllowed" event, which Fastify has no equivalent for. @fastify/cors now answers
		// them; the header values it is configured with in BackendServer are the ones the old
		// handler produced, and AuthRoutesSpec asserts them.

		// user endpoints
		server.get("/portal/getCredentials", AuthRoutes.getCredentials); // verify Classy credentials
		server.get("/portal/logout", AuthRoutes.getLogout);

		// GitHub OAuth endpoints
		server.get("/portal/auth", AuthRoutes.getAuth); // start GitHub OAuth flow
		server.get("/authCallback", AuthRoutes.authCallback); // finalize GitHub OAuth flow
	}

	// NOTE: handlers return Promise<void> rather than the reply. FastifyReply is itself thenable,
	// so returning it out of a promise chain unwraps to Promise<unknown>; sending without
	// returning keeps the signature honest. Fastify ends the request when the promise resolves.
	public static async getLogout(req: ClassyRequest, res: FastifyReply): Promise<void> {
		Log.trace("AuthRouteHandler::getLogout(..) - start");
		let user: string = req.headers.user;
		let token: string = req.headers.token;

		if (typeof user === "undefined") {
			user = null;
		}
		if (typeof token === "undefined") {
			token = null;
		}

		Log.trace("AuthRoutes::getLogout(..) - user: " + user);
		let payload: Payload;

		const handleError = function (msg: string): void {
			Log.warn("AuthRoutes::getLogout(..) - ERROR: " + msg);
			payload = { failure: { message: "Logout failed: " + msg, shouldLogout: false } };
			res.code(400).send(payload);
		};

		if (user === null) {
			// NOTE: this now returns. Previously it fell through to the isValid() chain below and
			// could send a second response; restify tolerated that, Fastify raises
			// FST_ERR_REP_ALREADY_SENT.
			Log.warn("AuthRoutes::getLogout(..) - cannot logout unspecified user: " + user);
			handleError("unknown user.");
			return;
		}

		try {
			const success = await AuthRoutes.performLogout(user, token);
			if (success) {
				Log.info("AuthRoutes::getLogout( " + user + " ) - logged out");
				payload = { success: { message: "Logout successful" } };
				res.code(200).send(payload);
				return;
			}
			handleError("Logout unsuccessful.");
		} catch (err) {
			Log.error("AuthRoutes::getLogout(..) - unexpected ERROR: " + err.message);
			handleError(err.message);
		}
	}

	/**
	 * Removes the authentication, but only for the holder of the token (you can only log yourself out)
	 *
	 * NOTE: extracted from getLogout so the handler has a single, statically-known return type;
	 * the previous inline chain returned a boolean from one .then() and a reply from the next,
	 * which infers as Promise<unknown>.
	 *
	 * @param user
	 * @param token
	 * @returns {Promise<boolean>} whether the authentication was removed
	 */
	private static async performLogout(user: string, token: string): Promise<boolean> {
		const isValid = await AuthRoutes.ac.isValid(user, token);
		Log.trace("AuthRoutes::performLogout( " + user + " ) - isValid: " + isValid);
		if (isValid !== true) {
			// refusing cannot leave anyone stuck logged in: the frontend clears its own copy of the
			// credentials
			return false;
		}

		const ac = new AuthController();
		return ac.removeAuthentication(user);
	}

	public static async getCredentials(req: ClassyRequest, res: FastifyReply): Promise<void> {
		Log.trace("AuthRoutes::getCredentials(..) - start");
		const user = req.headers.user;
		const token = req.headers.token;
		Log.trace("AuthRoutes::getCredentials(..) - user: " + user); // never the token: it is the session credential

		let payload: AuthTransportPayload;
		try {
			const isPrivileged = await AuthRoutes.performGetCredentials(user, token);
			payload = {
				success: {
					personId: user,
					token: token,
					isAdmin: isPrivileged.isAdmin,
					isStaff: isPrivileged.isStaff,
				},
			};
			Log.trace("AuthRoutes::getCredentials(..) - sending 200; isPriv: " + (isPrivileged.isStaff || isPrivileged.isAdmin));
			res.code(200).send(payload);
		} catch (err) {
			Log.warn("AuthRoutes::getCredentials(..) - ERROR: " + err.message);
			payload = { failure: { message: err.message, shouldLogout: false } };
			res.code(400).send(payload);
		}
	}

	public static async performGetCredentials(
		user: string,
		token: string
	): Promise<{
		isAdmin: boolean;
		isStaff: boolean;
	}> {
		const isValid = await AuthRoutes.ac.isValid(user, token);
		Log.trace("AuthRoutes::performGetCredentials( " + user + " ) - in isValid(..)");
		if (isValid === false) {
			Log.trace("AuthRoutes::performGetCredentials( " + user + " ) - isValid false");
			throw new Error("Login error; user: " + user + " not valid.");
		}
		Log.trace("AuthRoutes::performGetCredentials( " + user + " ) - isValid true");

		// if isPrivileged fails, it will throw an exception which will reject this method"s promise
		const isPrivileged = await AuthRoutes.ac.isPrivileged(user, token);
		return { isAdmin: isPrivileged.isAdmin, isStaff: isPrivileged.isStaff };
	}

	/**
	 * Starts the GitHub OAuth flow: sends the browser to GitHub, which sends it back to
	 * /authCallback with a code once the person has logged in there.
	 */
	public static getAuth(_req: ClassyRequest, res: FastifyReply): void {
		Log.trace("AuthRoutes::getAuth(..) - /auth redirect start");
		const config = Config.getInstance();

		// GitHub hands the state back on the callback, where it has to match this cookie. Without
		// it, anyone could send a browser to the callback with a code of their own and leave its
		// owner logged in as them.
		const state = crypto.randomBytes(32).toString("hex");
		// HttpOnly: only the callback needs it. SameSite=Lax: still sent when GitHub redirects the
		// browser back here. Short-lived: a login takes seconds.
		const remember = cookie.serialize(AuthRoutes.STATE_COOKIE, state, {
			httpOnly: true,
			secure: true,
			sameSite: "lax",
			path: "/authCallback",
			maxAge: 10 * 60,
		});

		const params = new URLSearchParams({ client_id: config.getProp(ConfigKey.githubClientId), state });
		const uri = config.getProp(ConfigKey.githubHost) + "/login/oauth/authorize?" + params.toString();
		Log.trace("AuthRoutes::getAuth(..) - /auth redirecting to: " + config.getProp(ConfigKey.githubHost));
		res.header("Set-Cookie", remember);
		res.redirect(uri, 302);
	}

	/**
	 * Handles the GitHub OAuth callback.
	 *
	 * This seems complicated, and is, so you should really think hard over
	 * a weekend before deciding to make any edits to _anything_ in this method.
	 *
	 * @param req
	 * @param res
	 */
	public static async authCallback(req: ClassyRequest, res: FastifyReply): Promise<void> {
		Log.trace("AuthRoutes::authCallback(..) - /authCallback - start");

		const expectedState = cookie.parse(req.headers.cookie ?? "")[AuthRoutes.STATE_COOKIE];
		if (Secrets.matches(req.query.state, expectedState) === false) {
			// Not a login this browser started; or one it started too long ago to remember, or started
			// again in another tab. Nobody is logged in, and the front page is where to start again.
			Log.warn("AuthRoutes::authCallback(..) - /authCallback - state does not match; not logging in");
			res.redirect("/", 302);
			return;
		}
		// a state is good for one callback: have the browser forget it, however this login ends
		res.header("Set-Cookie", cookie.serialize(AuthRoutes.STATE_COOKIE, "", { path: "/authCallback", maxAge: 0 }));

		try {
			const redirectOptions = await AuthRoutes.performAuthCallback(req.query.code, req.headers.host);

			const sessionCookie = redirectOptions.cookie;
			if (sessionCookie !== null) {
				// this is tricky; need to redirect to the client with a cookie being set on the connection
				res.header("Set-Cookie", sessionCookie);
				Log.trace("AuthRoutes::authCallback(..) - /authCallback - redirect homepage; cookie set");
			} else {
				Log.trace("AuthRoutes::authCallback(..) - /authCallback - redirect invalid credentials");
			}

			// NOTE: restify accepted a {hostname, pathname, port} object here and assembled the
			// URL itself (choosing the protocol from whether the request was secure). Fastify
			// takes a string, so that assembly is reproduced explicitly; performAuthCallback
			// has already stripped any protocol from hostname and split the port out.
			const protocol = req.protocol === "https" ? "https" : "http";
			const url = protocol + "://" + redirectOptions.hostname + ":" + redirectOptions.port + "/" + redirectOptions.pathname;
			Log.trace("AuthRoutes::authCallback(..) - /authCallback - redirecting to: " + url);
			res.redirect(url, 302);
		} catch (err) {
			Log.error("AuthRoutes::authCallback(..) - /authCallback - ERROR: " + err);
			// NOTE: restify's next(false) just ended the chain without a response, which left
			// the request hanging until the client timed out. Fastify requires an explicit
			// reply, so this now closes the request out.
			res.code(400).send("Authentication failed.");
		}
	}

	/**
	 * Exchanges the code GitHub sent to the callback for an access token.
	 *
	 * @param code
	 * @returns {Promise<string>} the token; rejects if GitHub does not issue one
	 */
	private static async exchangeCode(code: string): Promise<string> {
		const config = Config.getInstance();
		if (typeof code !== "string" || code.length === 0) {
			throw new Error("the callback has no code to exchange");
		}

		const params = new URLSearchParams({
			client_id: config.getProp(ConfigKey.githubClientId),
			client_secret: config.getProp(ConfigKey.githubClientSecret),
			code: code,
		});
		const res = await fetch(config.getProp(ConfigKey.githubHost) + "/login/oauth/access_token", {
			method: "POST",
			headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "Portal" },
			body: params.toString(),
		});
		const body = await res.json();
		if (typeof body?.access_token !== "string" || body.access_token.length === 0) {
			// GitHub answers 200 with an error in the body for a code that is wrong, expired or already used
			throw new Error("GitHub did not issue a token: " + (body?.error ?? "status " + res.status));
		}
		return body.access_token;
	}

	private static async performAuthCallback(
		code: string,
		host: string
	): Promise<{
		cookie: string | null;
		hostname: string;
		pathname: string;
		port: number;
	}> {
		Log.trace("AuthRoutes::performAuthCallback(..) - /authCallback - start");
		const config = Config.getInstance();
		const personController = new PersonController();

		// Log.trace("req: " + req + "; res: " + res + "; next: " + next);

		let username: string | null;
		const uri: string = config.getProp(ConfigKey.githubAPI) + "/user";
		const token = await AuthRoutes.exchangeCode(code);

		Log.trace("AuthRoutes::performAuthCallback(..) - token acquired");

		const options: RequestInit = {
			method: "GET",
			headers: {
				"Content-Type": "application/json",
				"User-Agent": "Portal",
				Authorization: "token " + token,
			},
			// rejectUnauthorized: false,
			// insecure:           true
		};

		// this extra check is not strictly required, but means we can
		// associate a GitHub username with a token on the backend
		const ans = await fetch(uri, options);

		// we now have a github username
		Log.trace("AuthRoutes::performAuthCallback(..) - /portal/authCallback - GH username received");
		const body = await ans.json();
		username = body.login;
		Log.trace("AuthRoutes::performAuthCallback(..) - /portal/authCallback - GH username: " + username);

		let person = await personController.getGitHubPerson(username);

		// we now know if that github username is known for the course

		if (person === null) {
			Log.warn("AuthRoutes::performAuthCallback(..) - /portal/authCallback - github username not registered: " + username);
			const cc = await Factory.getCourseController();
			person = await cc.handleUnknownUser(username);
		} else {
			Log.trace("AuthRoutes::performAuthCallback(..) - /portal/authCallback - github username IS registered");
			// forces update of user role on login.
			person.kind = null;
			await new PersonController().writePerson(person);
			Log.trace("AuthRoutes::performAuthCallback(..) - person kind reset for " + JSON.stringify(person));
		}

		// now we either have the person in the course or there will never be one
		// if (person === null) {
		//     Log.error("AuthRoutes::performAuthCallback(..) - /portal/authCallback - not registering auth; DOES THIS HAPPEN?");
		//     throw new Error("Person: " + username + " not registered in course.");
		// }

		let feUrl = host; // req.headers.host;
		if (feUrl.indexOf("//") > 0) {
			feUrl = feUrl.substring(feUrl.indexOf("//") + 2, feUrl.length);
		}
		let fePort = 443; // default to ssl port
		if (feUrl.indexOf(":") > 0) {
			fePort = Number(feUrl.substring(feUrl.indexOf(":") + 1, feUrl.length));
			feUrl = feUrl.substring(0, feUrl.indexOf(":"));
		}

		if (person === null) {
			Log.warn(
				"AuthRoutes::performAuthCallback(..) - /authCallback - person (GitHub id: " +
					username +
					" ) not registered for course; redirecting to invalid user screen."
			);
			return {
				cookie: null,
				hostname: feUrl,
				pathname: "invalid.html",
				port: fePort,
			};
		} else {
			Log.trace("AuthRoutes::performAuthCallback(..) - /portal/authCallback - registering auth for person: " + person.githubId);
			const auth: Auth = {
				personId: person.id, // use person.id, not username (aka githubId)
				token: token,
			};

			await DatabaseController.getInstance().writeAuth(auth);
			Log.trace("AuthRoutes::performAuthCallback(..) - preparing redirect for: " + JSON.stringify(person));

			Log.trace("AuthRoutes::performAuthCallback(..) - /authCallback - redirect hostname: " + feUrl + "; fePort: " + fePort);

			// this is tricky; need to redirect to the client with a cookie being set on the connection
			// only header method that worked for me
			// Secure: never sent over plain HTTP. SameSite=Lax: not sent with requests that other sites' pages
			// make, but still sent when someone follows a link here, e.g., from a GitHub comment to their run
			// output (Strict would drop it then). Not HttpOnly: the frontend reads it (App.validateCredentials).
			const sessionCookie = "token=" + token + "__" + person.id + "; Secure; SameSite=Lax"; // Firefox does not like multiple tokens (line above)
			Log.trace("AuthRoutes::performAuthCallback(..) - /authCallback - redirect homepage for: " + person.id);
			return {
				cookie: sessionCookie,
				hostname: feUrl,
				pathname: "index.html",
				port: fePort,
			};
		}
	}
}
