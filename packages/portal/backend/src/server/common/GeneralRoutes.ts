import Config, { ConfigKey } from "@common/Config";
import Log from "@common/Log";
import {
	ConfigTransportPayload,
	GradeTransport,
	GradeTransportPayload,
	HandbackTransportPayload,
	Payload,
	PersonTransport,
	RepositoryPayload,
	RepositoryTransport,
	TeamFormationTransport,
	TeamTransport,
	TeamTransportPayload,
} from "@common/types/PortalTypes";
import Util from "@common/Util";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as fs from "fs-extra";
import { posix } from "path";
import { AuthController } from "../../controllers/AuthController";
import { DatabaseController } from "../../controllers/DatabaseController";
import { DeliverablesController } from "../../controllers/DeliverablesController";
import { GitHubActions } from "../../controllers/GitHubActions";
import { GitHubController } from "../../controllers/GitHubController";
import { GradesController } from "../../controllers/GradesController";
import { HandbackController } from "../../controllers/HandbackController";
import { PersonController } from "../../controllers/PersonController";
import { RepositoryController } from "../../controllers/RepositoryController";
import { TeamController } from "../../controllers/TeamController";
import { Factory } from "../../Factory";
import { AuditLabel, Person, RepoStatus } from "../../Types";
import IREST, { type ClassyRequest } from "../IREST";
import { AuthRoutes } from "./AuthRoutes";
// import { ClasslistAgent } from "./ClasslistAgent"; // see disabled updateClasslist below
import { PrairieLearnAgent } from "./PrairieLearnAgent";
import { type ClassyIdentity, RouteUtil, ViewAsError } from "./RouteUtil";

export default class GeneralRoutes implements IREST {
	public static async getConfig(req: ClassyRequest, res: FastifyReply): Promise<void> {
		Log.trace("GeneralRoutes::getConfig(..) - start");
		const start = Date.now();

		const org = Config.getInstance().getProp(ConfigKey.org);
		const name = Config.getInstance().getProp(ConfigKey.name);
		const githubAPI = Config.getInstance().getProp(ConfigKey.githubAPI);
		const githubHost = Config.getInstance().getProp(ConfigKey.githubHost);
		const studentsFormTeamDelivIds = (await new DeliverablesController().getAllDeliverables())
			.filter((d) => d.teamStudentsForm === true)
			.map((d) => d.id);

		if (org !== null) {
			const payload: ConfigTransportPayload = {
				success: {
					org: org,
					name: name,
					githubAPI: githubAPI,
					githubHost: githubHost,
					studentsFormTeamDelivIds,
					prairieLearnEnabled: PrairieLearnAgent.isConfigured(),
				},
			};
			Log.trace("GeneralRoutes::getConfig(..) - done; took: " + Util.took(start));
			Log.trace("GeneralRoutes::getConfig(..) - sending: " + JSON.stringify(payload));
			res.code(200).send(payload);
			return;
		}

		const payload: ConfigTransportPayload = {
			failure: { message: "Unable to retrieve config (server error)", shouldLogout: false },
		};
		res.code(400).send(payload);
	}

	public static async getPerson(req: ClassyRequest, res: FastifyReply): Promise<void> {
		const identity = await GeneralRoutes.identityFor(req, res);
		if (identity === null) {
			return; // the response has already been sent (a view-as request that is not allowed)
		}
		const user = identity.user;
		Log.trace("GeneralRoutes::getPerson(..) - start; user: " + user);

		try {
			const personTrans = await GeneralRoutes.performGetPerson(identity);
			const payload: Payload = { success: personTrans };
			res.code(200).send(payload);
			return;
		} catch (err) {
			Log.info("GeneralRoutes::getPerson(..) - ERROR: " + err.message); // intentionally info
			const payload: Payload = { failure: { message: err.message, shouldLogout: false } };
			res.code(400).send(payload);
			return;
		}
	}

	public static async getGrades(req: ClassyRequest, res: FastifyReply): Promise<void> {
		const identity = await GeneralRoutes.identityFor(req, res);
		if (identity === null) {
			return; // the response has already been sent (a view-as request that is not allowed)
		}
		const user = identity.user;

		Log.trace("GeneralRoutes::getGrades(..) - start; user: " + user);

		try {
			const grades = await GeneralRoutes.performGetGrades(identity);
			const payload: GradeTransportPayload = { success: grades };
			res.code(200).send(payload);
			return;
		} catch (err) {
			Log.info("GeneralRoutes::getGrades(..) - ERROR: " + err.message); // intentionally info
			const payload: Payload = { failure: { message: err.message, shouldLogout: false } };
			res.code(400).send(payload);
			return;
		}
	}

	/**
	 * The files handed back to the caller (or, for an admin viewing as a student, to that student).
	 */
	public static async getHandbacks(req: ClassyRequest, res: FastifyReply): Promise<void> {
		const identity = await GeneralRoutes.identityFor(req, res);
		if (identity === null) {
			return; // the response has already been sent (a view-as request that is not allowed)
		}
		Log.trace("GeneralRoutes::getHandbacks(..) - start; user: " + identity.user);

		try {
			const isValid = await new AuthController().isValid(identity.actedBy, identity.token);
			if (isValid === false) {
				throw new Error("Invalid credentials");
			}
			const handbacks = await new HandbackController().getHandbacksForPerson(identity.user);
			const payload: HandbackTransportPayload = { success: handbacks.map((h) => HandbackController.toTransport(h, false)) };
			res.code(200).send(payload);
		} catch (err) {
			Log.info("GeneralRoutes::getHandbacks(..) - ERROR: " + err.message); // intentionally info
			const payload: Payload = { failure: { message: err.message, shouldLogout: false } };
			res.code(400).send(payload);
		}
	}

	/**
	 * Downloads one of the caller's handbacks. The student is taken from the caller's identity, so
	 * the only way to another student's file is to be an admin viewing as them. Opened from a
	 * plain link on the student page, so the token comes from the cookie (see RouteUtil.processAuth).
	 */
	public static async getHandback(req: ClassyRequest, res: FastifyReply): Promise<void> {
		const identity = await GeneralRoutes.identityFor(req, res);
		if (identity === null) {
			return;
		}
		const delivId = req.params.delivId;
		const fileName = req.params.fileName;
		Log.info("GeneralRoutes::getHandback( " + delivId + ", " + fileName + " ) - user: " + identity.user);

		try {
			const isValid = await new AuthController().isValid(identity.actedBy, identity.token);
			if (isValid === false) {
				return GeneralRoutes.handleError(401, "Authorization error; unknown user/token.", res);
			}
			await GeneralRoutes.sendHandback(delivId, identity.user, fileName, res);
		} catch (err) {
			Log.error("GeneralRoutes::getHandback( " + delivId + ", " + fileName + " ) - ERROR: " + err.message);
			GeneralRoutes.handleError(400, "Problem encountered getting handback: " + err.message, res);
		}
	}

	/**
	 * Streams a handback as a download, or sends the not-found page. Shared with the admin route.
	 */
	public static async sendHandback(delivId: string, personId: string, fileName: string, res: FastifyReply): Promise<void> {
		const hc = new HandbackController();
		const handback = await hc.getHandback(delivId, personId, fileName);
		const file = handback === null ? null : HandbackController.pathFor(handback);
		if (file === null || fs.existsSync(file) === false) {
			Log.info("GeneralRoutes::sendHandback( " + delivId + ", " + personId + ", " + fileName + " ) - not found");
			res.code(404).header("Content-Type", "text/html").send(GeneralRoutes.missingHandbackHtml(delivId, fileName));
			return;
		}
		// NOTE: awaited for the same reason as the stream in getResource: Fastify finalises the
		// reply when the handler resolves, and the reply is thenable until it has been flushed
		await res
			.code(200)
			.header("Content-Type", HandbackController.contentType(handback.fileName))
			.header("Content-Disposition", 'attachment; filename="' + handback.fileName.replace(/"/g, "") + '"')
			.header("Content-Length", String(handback.size))
			.send(fs.createReadStream(file));
	}

	/** Text made safe to place in an HTML page, as element content or as a quoted attribute value. */
	private static escapeHtml(text: string): string {
		return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
	}

	private static missingHandbackHtml(delivId: string, fileName: string): string {
		const esc = GeneralRoutes.escapeHtml;
		return (
			'<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>File not found</title>' +
			"<style>body{font-family:sans-serif;max-width:40em;margin:3em auto;padding:0 1em;line-height:1.5}</style></head><body>" +
			"<h1>File not found</h1><p>There is no file named <code>" +
			esc(fileName) +
			"</code> handed back to you for <code>" +
			esc(delivId) +
			"</code>. It may have been removed or replaced; the list on your portal page is current.</p></body></html>"
		);
	}

	public static async getTeams(req: ClassyRequest, res: FastifyReply): Promise<void> {
		const identity = await GeneralRoutes.identityFor(req, res);
		if (identity === null) {
			return; // the response has already been sent (a view-as request that is not allowed)
		}
		const user = identity.user;
		Log.trace("GeneralRoutes::getTeams(..) - start; user: " + user);
		const start = Date.now();

		try {
			const teams = await GeneralRoutes.performGetTeams(identity);
			Log.trace("GeneralRoutes::getTeams(..) - done; user: " + user + ": #teams: " + teams.length + "; took: " + Util.took(start));
			const payload: TeamTransportPayload = { success: teams };
			res.code(200).send(payload);
			return;
		} catch (err) {
			Log.info("GeneralRoutes::getTeams(..) - ERROR: " + err.message); // intentionally info
			const payload: Payload = { failure: { message: err.message, shouldLogout: false } };
			res.code(400).send(payload);
			return;
		}
	}

	public static async getResource(req: ClassyRequest, res: FastifyReply): Promise<void> {
		Log.trace("GeneralRoutes::getResource(..) - start; user: " + req.headers.user);

		const auth = RouteUtil.processAuth(req);
		// const user = req.headers.user;
		// const token = req.headers.token;
		// const params = req.params;
		// strip the route prefix (i.e., /portal/resource), then resolve any '..' before the path is
		// authorized
		const path = posix.normalize(req.url.substring(16));

		const identity = await GeneralRoutes.identityFor(req, res);
		if (identity === null) {
			return; // refused; the response has already been sent
		}

		// right now this means requests _must_ be by an authorized user (admin, staff, or student)
		if (auth === null || typeof auth.user === "undefined" || typeof auth.token === "undefined") {
			Log.warn("GeneralRoutes::isAdmin(..) - undefined user or token for resource: " + path);
			// If the requester is not authenticated forward them back to the front page.
			// TODO: use ref for forwarding the user to their original resource once they have logged in
			const loc = Config.getInstance().getProp(ConfigKey.publichostname) + "?ref=" + path;
			res.redirect(loc, 302);
			return;
		}

		Log.info("GeneralRoutes::getResource(..) - user: " + auth.user + "; path: " + path);

		try {
			// NOTE: the resolved resource is not used; performGetResource is called for its
			// authorization check, which throws when the user may not read this path.
			await GeneralRoutes.performGetResource(identity, path);

			const runsDir = Config.getInstance().getProp(ConfigKey.persistDir) + "/runs";
			const filePath = runsDir + path;
			Log.trace("GeneralRoutes::getResource(..) - start; trying to read file: " + filePath);

			try {
				// Student code writes the run directories and the portal reads them with its own
				// permissions, so serve only what the path literally names: a link anywhere along it
				// (e.g., to the portal's .env, or from student/ into staff/) is treated as missing.
				if ((await fs.realpath(filePath)) !== posix.resolve((await fs.realpath(runsDir)) + path)) {
					throw new Error("the path goes through a link");
				}
				// The same files are served from the portal's own origin, so a browser must never run
				// one as a page of the portal: without allow-scripts nothing in it can run, and keeping
				// the origin lets an HTML report's own stylesheets and images still load.
				res.header("Content-Security-Policy", "sandbox allow-same-origin");
				if (fs.lstatSync(filePath).isDirectory()) {
					Log.trace("GeneralRoutes::getResource(..) - File was actually a directory: " + filePath);
					const html = GeneralRoutes.generateDirectoryHtml(filePath, path, req.url);
					// NOTE: sending a string lets Fastify set Content-Length itself, which is
					// what the directory-listing spec asserts; the previous writeHead/write/end
					// wrote to the raw response to achieve the same thing.
					res.code(200).header("Content-Type", "text/html").send(html);
				} else {
					// NOTE: handed to Fastify as a stream rather than piped to the response.
					// Fastify pipes it and responds chunked, so large AutoTest artifacts are
					// still streamed rather than buffered (the spec asserts the chunked
					// encoding). Stream errors after the headers are sent are Fastify's to
					// handle; a missing file is caught by the realpath above.
					const rs = fs.createReadStream(filePath);
					rs.on("end", () => {
						Log.trace("GeneralRoutes::getResource(..) - done; finished reading file: " + filePath);
					});
					// NOTE: awaited. In an async handler Fastify finalizes the reply as soon as the
					// handler's promise resolves, which for a stream payload means closing the
					// response before anything has been piped (a 200 with content-length: 0).
					// FastifyReply is thenable and settles once the response is actually flushed,
					// so awaiting it holds the handler open for the duration of the stream.
					await res.code(200).send(rs);
				}
			} catch (err) {
				// Usually an archived run: AutoTest output is only kept on disk for a while (see
				// docs/tech-staff/backups.md). Students open these links from a GitHub comment, so
				// the answer is a page that says that, not the lstat error with the server path in
				// it (ubccpsc/classy#452). Logged at info: a student following an old link is routine.
				Log.info("GeneralRoutes::getResource(..) - resource does not exist: " + path + "; " + err.message);
				res.code(404).header("Content-Type", "text/html").send(GeneralRoutes.missingResourceHtml(path));
			}
		} catch (err) {
			Log.error("GeneralRoutes::getResource(..) - ERROR: " + err);
			if (err.message === "401") {
				GeneralRoutes.handleError(401, "Authorization error; unknown user/token.", res);
				return;
			}
			Log.info("GeneralRoutes::getResource(..) - ERROR: " + err.message); // intentionally info
			GeneralRoutes.handleError(400, "Problem encountered getting resource: " + err.message, res);
		}
	}

	/**
	 * The page a student sees for a report that is no longer on disk.
	 *
	 * How long runs are kept is a deployment decision made in a cron job outside Classy, so the
	 * page does not quote a number of days. The recovery steps are the ones course staff give out
	 * by hand: a fresh run on the latest commit, or a new commit on a branch from the old one.
	 */
	public static missingResourceHtml(path: string): string {
		const shown = GeneralRoutes.escapeHtml(path);
		return (
			'<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Report not found</title>' +
			"<style>body{font-family:sans-serif;max-width:40em;margin:3em auto;padding:0 1em;line-height:1.5}code{word-break:break-all}</style>" +
			"</head><body>" +
			"<h1>Report not found</h1>" +
			"<p>There is no report at <code>" +
			shown +
			"</code>.</p>" +
			"<p>Reports are only kept for a limited time after a run. The most likely reason this one is gone is that it has been archived.</p>" +
			"<p>To get a new report:</p>" +
			"<ul>" +
			"<li>If the assessment is still open, ask the bot for a fresh report on your latest commit, as usual.</li>" +
			"<li>If you need a report for an older commit, make a branch that starts at that commit, push a small new commit on that branch, and ask the bot for a report on that commit.</li>" +
			"</ul>" +
			"<p>If the link is recent and you believe the report should still be here, contact the course staff and include this address.</p>" +
			"</body></html>"
		);
	}

	public static generateDirectoryHtml(absolutePath: string, relativePath: string, baseUrl: string): string {
		const directoryAddress: string = Config.getInstance().getProp(ConfigKey.publichostname) + baseUrl.replace(/\/$/, "");
		// NOTE: escaped: student code names the files in its output, and a name must show as a name,
		// never become markup in this page (getResource also sandboxes the page, as a second layer)
		const esc = GeneralRoutes.escapeHtml;
		let body = `<html lang="en"><body><p><strong>${esc(relativePath)}</strong></p>`;
		body += [".."]
			.concat(fs.readdirSync(absolutePath))
			.map((file) => `<p><a href="${esc(directoryAddress + "/" + file)}">${esc(file)}</a></p>`)
			.join("");
		body += "</body></html>";
		return body;
	}

	public static async performGetResource(identity: ClassyIdentity, path: string): Promise<boolean> {
		Log.trace("GeneralRoutes::performGetResource( .., " + path + " ) - start");

		let proceed = false;
		// if user/token does not have access to resource request should return 401
		try {
			// This is the one student route whose *authorization* depends on who is asking, so
			// while viewing as someone the check is made as that person. Without this an admin would
			// see staff and admin artifacts a student cannot, and the preview would be a lie. It is
			// safe in one direction only, which is what makes it acceptable: the admin could already
			// see everything the target can, so evaluating as the target can only narrow access.
			const priv =
				identity.actedAs === null
					? await AuthRoutes.performGetCredentials(identity.actedBy, identity.token)
					: await new AuthController().personPrivileged(await new PersonController().getPerson(identity.actedAs));

			if (/\/student(\/|$)/.test(path)) {
				// staff read every run's student output; a student only that of runs of their own repositories
				proceed = priv.isAdmin === true || priv.isStaff === true || (await GeneralRoutes.isOwnRun(identity.user, path));
				Log.trace("GeneralRoutes::performGetResource( .., " + path + " ) - student resource; is valid: " + proceed);
			} else if (/\/admin(\/|$)/.test(path)) {
				// works for admin only
				if (priv.isAdmin === true) {
					Log.trace("GeneralRoutes::performGetResource( ..," + path + " ) - admin resource; is valid");
					proceed = true;
				} else {
					Log.warn("GeneralRoutes::performGetResource( .., " + path + " ) - admin resource; NOT valid");
				}
			} else if (/\/staff(\/|$)/.test(path)) {
				Log.trace("GeneralRoutes::performGetResource( .., " + path + " ) - staff resource");
				// works for admin and staff
				if (priv.isAdmin === true || priv.isStaff === true) {
					Log.trace("GeneralRoutes::performGetResource( .., " + path + " ) - staff resource; is valid");
					proceed = true;
				} else {
					Log.warn("GeneralRoutes::performGetResource( .., " + path + " ) - staff resource; NOT valid");
				}
			}
			if (proceed === false) {
				// internal throw not great, but gets us into the same path as invalid student from
				throw new Error("401");
			}
		} catch (_err) {
			throw new Error("401");
		}

		// Log.info("GeneralRoutes::performGetResource( .. ) - valid request; passing through to: " + uri);
		// if resource does not exist, request should return 404
		return proceed;
	}

	/**
	 * Whether the run in a resource path graded a commit of one of the person's repositories. A run
	 * directory is named for that commit first (<sha>-<delivId>, then the ref when there is one), and
	 * a commit SHA has no dash in it.
	 */
	private static async isOwnRun(personId: string, path: string): Promise<boolean> {
		const sha = path.split("/")[1].split("-")[0];
		const person = await new PersonController().getPerson(personId);
		const repos = await new RepositoryController().getReposForPerson(person);
		return DatabaseController.getInstance().hasResultForCommit(
			sha,
			repos.map((repo) => repo.id)
		);
	}

	public static async getRepos(req: ClassyRequest, res: FastifyReply): Promise<void> {
		const identity = await GeneralRoutes.identityFor(req, res);
		if (identity === null) {
			return; // the response has already been sent (a view-as request that is not allowed)
		}
		const user = identity.user;
		Log.trace("GeneralRoutes::getRepos(..) - start; user: " + user);

		try {
			const repos = await GeneralRoutes.performGetRepos(identity);
			const payload: RepositoryPayload = { success: repos };
			res.code(200).send(payload);
			return;
		} catch (err) {
			Log.info("GeneralRoutes::getRepos(..) - ERROR: " + err.message); // intentionally info
			const payload: Payload = { failure: { message: err.message, shouldLogout: false } };
			res.code(400).send(payload);
			return;
		}
	}

	public static async postTeam(req: ClassyRequest, res: FastifyReply): Promise<void> {
		const identity = await GeneralRoutes.identityFor(req, res);
		if (identity === null) {
			return; // the response has already been sent (a view-as request that is not allowed)
		}
		const user = identity.user;

		Log.info("GeneralRoutes::teamCreate(..) - start; user: " + user);

		const teamTrans = req.body as TeamFormationTransport;

		if (typeof teamTrans !== "object" || teamTrans === null) {
			const payload: Payload = { failure: { message: "Invalid team creation request; no body sent.", shouldLogout: false } };
			Log.info("GeneralRoutes::teamCreate(..) - ERROR: no body sent");
			res.code(400).send(payload);
			return;
		}
		try {
			const team = await GeneralRoutes.performPostTeam(identity, teamTrans);
			Log.info("GeneralRoutes::teamCreate(..) - done; team: " + JSON.stringify(team));
			const payload: TeamTransportPayload = { success: [team] }; // really should not be an array, but it beats having another type
			res.code(200).send(payload);
			return;
		} catch (err) {
			Log.info("GeneralRoutes::teamCreate(..) - ERROR: " + err.message); // intentionally info
			const payload: Payload = { failure: { message: err.message, shouldLogout: false } };
			res.code(400).send(payload);
			return;
		}
	}

	// DISABLED 2026-09 (26W1) together with its route registration; see registerRoutes() for why.
	// TODO: delete this handler (and the ClasslistAgent import) if it has not been missed by the
	// end of 26W2. The supported path for an API-driven classlist pull is the "classlist-update"
	// job: POST /portal/admin/job/classlist-update, guarded by AdminRoutes.isAdmin.
	// public static async updateClasslist(req: ClassyRequest, res: FastifyReply): Promise<void> {
	// 	Log.info("GeneralRoutes::updateClasslist(..) - start");
	// 	const ca = new ClasslistAgent();
	// 	// NOTE: req.ip replaces restify's req.connection.remoteAddress, which Fastify does not
	// 	// expose. Fastify resolves it from the socket (and honours x-forwarded-for when trustProxy
	// 	// is on), but the explicit header check is kept because trustProxy is not enabled here.
	// 	const ipAddr = req.headers["x-forwarded-for"] || req.ip;
	// 	const ipReg: RegExp = /(142\.103\.[1-9]+\.[1-9]+)/;
	// 	let auditInfo: string;
	//
	// 	if (ipReg.test(ipAddr) === false) {
	// 		return await GeneralRoutes.handleError(403, "Forbidden error; user not privileged", res);
	// 	}
	//
	// 	auditInfo = req.headers.user || ipAddr;
	//
	// 	try {
	// 		const data = await ca.fetchClasslist();
	// 		const classlistChanges = await ca.processClasslist(auditInfo, null, data);
	//
	// 		if (classlistChanges.classlist.length) {
	// 			const payload: Payload = {
	// 				success: {
	// 					message: "Classlist upload successful. " + classlistChanges.classlist.length + " students processed.",
	// 				},
	// 			};
	// 			res.code(200).send(payload);
	// 			Log.info("GeneralRoutes::updateClasslist(..) - done: " + payload.success.message);
	// 		} else {
	// 			const msg = "Classlist upload not successful; no students were processed from CSV.";
	// 			return GeneralRoutes.handleError(400, msg, res);
	// 		}
	// 	} catch (_err) {
	// 		const msg = "Classlist upload not successful; no students were processed from CSV.";
	// 		return GeneralRoutes.handleError(400, msg, res);
	// 	}
	// }

	/**
	 * The identity for a student-facing request: who is calling, and whose data they are asking for.
	 *
	 * Returns null when a view-as request is refused, having already answered 403. The routes
	 * check for that rather than letting a refusal look like an ordinary 400.
	 */
	private static async identityFor(req: ClassyRequest, res: FastifyReply): Promise<ClassyIdentity> {
		try {
			return await RouteUtil.resolveIdentity(req);
		} catch (err) {
			if (err instanceof ViewAsError) {
				GeneralRoutes.handleError(err.status, err.message, res);
				return null;
			}
			throw err;
		}
	}

	public static handleError(code: number, msg: string, res: FastifyReply): void {
		RouteUtil.handleError("GeneralRoutes", code, msg, res);
	}

	private static async performGetPerson(identity: ClassyIdentity): Promise<PersonTransport> {
		const ac = new AuthController();
		// NOTE: validated as the caller; `user` below is whose data this is about, which differs
		// only when an admin is viewing as one of their students
		const isValid = await ac.isValid(identity.actedBy, identity.token);
		const user = identity.user;
		if (isValid === false) {
			Log.trace("GeneralRoutes::performGetGrades(..) - in isValid: " + isValid);
			throw new Error("Invalid credentials");
		} else {
			const pc = new PersonController();
			const person = await pc.getPerson(user);
			if (person === null) {
				return null;
			}

			return PersonController.personToTransport(person);
		}
	}

	private static async performPostTeam(identity: ClassyIdentity, requestedTeam: TeamFormationTransport): Promise<TeamTransport> {
		Log.info("GeneralRoutes::performPostTeam(..) - team: " + JSON.stringify(requestedTeam));

		// Shape check before anything reads the body. requestedTeam is req.body cast to the transport
		// type, and each githubId flows into readSingleRecord({ githubId }); an object such as
		// {"$ne": null} in place of a string is a Mongo operator, and matched an arbitrary classmate.
		if (
			typeof requestedTeam !== "object" ||
			requestedTeam === null ||
			typeof requestedTeam.delivId !== "string" ||
			Array.isArray(requestedTeam.githubIds) === false ||
			requestedTeam.githubIds.some((id) => typeof id !== "string")
		) {
			throw new Error("Team not created; malformed request.");
		}
		const ac = new AuthController();
		// Validated as the caller; `user` below is whose data this is about, which differs
		// only when an admin is viewing as one of their students
		const isValid = await ac.isValid(identity.actedBy, identity.token);
		const user = identity.user;
		if (isValid === false) {
			Log.trace("GeneralRoutes::performPostTeam(..) - in isValid: " + isValid);
			throw new Error("Invalid credentials");
		} else {
			const tc = new TeamController();
			const dc = new DeliverablesController();
			const pc = new PersonController();

			// remove duplicate names
			const nameIds = requestedTeam.githubIds.filter(function (item, pos, self) {
				return self.indexOf(item) === pos;
			});
			if (nameIds.length !== requestedTeam.githubIds.length) {
				throw new Error("Team not created; duplicate team members specified.");
			}

			const people: Person[] = [];
			let requestor = null;
			for (const pId of nameIds) {
				const p = await pc.getGitHubPerson(pId); // students will provide github ids
				if (p !== null) {
					people.push(p);
					if (p.id === user) {
						requestor = p;
					}
				} else {
					throw new Error("Team not created; GitHub id not associated with student registered in course: " + pId);
				}
			}

			// make sure the requester is one of the teammates!
			// we have to do this here because the TeamController does not actually know who made the request
			if (requestor === null) {
				throw new Error("Users cannot form teams they are not going to join.");
			}

			// make sure all users are not already on teams
			for (const person of people) {
				const teams = await tc.getTeamsForPerson(person);
				for (const aTeam of teams) {
					if (aTeam.delivId === requestedTeam.delivId) {
						throw new Error("User is already on a team for this deliverable ( " + person.id + " is on " + aTeam.id + " ).");
					}
				}
			}

			const cc = await Factory.getCourseController(new GitHubController(GitHubActions.getInstance()));
			const deliv = await dc.getDeliverable(requestedTeam.delivId);
			const names = await cc.computeNames(deliv, people);

			let team = await tc.getTeam(names.teamName); // if a CustomController forms the team, capture that here
			if (team === null) {
				// if the CourseController did not form the team, still form it
				team = await tc.formTeam(names.teamName, deliv, people, false);
			}

			const dbc = DatabaseController.getInstance();
			// personId is the authenticated caller, always. When an admin forms this team while
			// viewing as a student, custom.actedAs records who they were acting as
			await dbc.writeAudit(AuditLabel.TEAM_STUDENT, identity.actedBy, {}, team, {
				actedAs: identity.actedAs,
			});

			const teamTrans: TeamTransport = {
				id: team.id,
				delivId: team.delivId,
				people: team.personIds,
				URL: team.URL,
			};

			Log.info("GeneralRoutes::performPostTeam(..) - team created: " + team.id);
			return teamTrans;
		}
	}

	private static async performGetGrades(identity: ClassyIdentity): Promise<GradeTransport[]> {
		const ac = new AuthController();
		// Validated as the caller; `user` below is whose data this is about, which differs
		// only when an admin is viewing as one of their students
		const isValid = await ac.isValid(identity.actedBy, identity.token);
		const user = identity.user;
		if (isValid === false) {
			Log.trace("GeneralRoutes::performGetGrades(..) - in isValid: " + isValid);
			throw new Error("Invalid credentials");
		} else {
			const gc: GradesController = new GradesController();
			const grades = await gc.getReleasedGradesForPerson(user);
			const gradeTrans: GradeTransport[] = [];
			for (const grade of grades) {
				const trans = await gc.gradeToTransport(grade);
				gradeTrans.push(trans);
			}
			return gradeTrans;
		}
	}

	private static async performGetTeams(identity: ClassyIdentity): Promise<TeamTransport[]> {
		const ac = new AuthController();
		// Validated as the caller; `user` below is whose data this is about, which differs
		// only when an admin is viewing as one of their students
		const isValid = await ac.isValid(identity.actedBy, identity.token);
		const user = identity.user;
		if (isValid === false) {
			Log.error("GeneralRoutes::performGetTeams(..) - isValid === false");
			throw new Error("Invalid credentials");
		} else {
			const pc = new PersonController();
			const person = await pc.getPerson(user); // person will always exist (checked in isValid above)

			const tc: TeamController = new TeamController();
			const teams = await tc.getTeamsForPerson(person);
			Log.trace("GeneralRoutes::performGetTeams(..) - #teams: " + teams.length);
			const teamTrans: TeamTransport[] = [];
			for (const team of teams) {
				teamTrans.push(tc.teamToTransport(team));
			}
			return teamTrans;
		}
	}

	private static async performGetRepos(identity: ClassyIdentity): Promise<RepositoryTransport[]> {
		const ac = new AuthController();
		// Validated as the caller; `user` below is whose data this is about, which differs
		// only when an admin is viewing as one of their students
		const isValid = await ac.isValid(identity.actedBy, identity.token);
		const user = identity.user;
		if (isValid === false) {
			Log.error("GeneralRoutes::performGetRepos(..) - isValid === false");
			throw new Error("Invalid credentials");
		} else {
			const pc = new PersonController();
			const person = await pc.getPerson(user); // person always exists (checked in isValid above)

			const rc = new RepositoryController();
			const repos = await rc.getReposForPerson(person);
			Log.trace("GeneralRoutes::performGetRepos(..) - #repos: " + repos.length);
			const repoTrans: RepositoryTransport[] = [];
			for (const repo of repos) {
				if (repo.gitHubStatus !== RepoStatus.NOT_CREATED) {
					// provisioned repos
					repoTrans.push(RepositoryController.repositoryToTransport(repo));
				}
			}
			return repoTrans;
		}
	}

	public registerRoutes(server: FastifyInstance): void {
		Log.trace("GeneralRoutes::registerRoutes() - start");

		// returns the org that the backend is currently configured to serve
		// mainly used by the frontend so it uses the correct UI
		server.get("/portal/config", GeneralRoutes.getConfig);

		// used to get student-specific data
		server.get("/portal/person", GeneralRoutes.getPerson);

		// used by students to get their (released) grades
		server.get("/portal/grades", GeneralRoutes.getGrades);

		// used by students to get their teams
		server.get("/portal/teams", GeneralRoutes.getTeams);

		// used by students to get their repos
		server.get("/portal/repos", GeneralRoutes.getRepos);

		// files handed back to the student (listing, and a download of their own copy)
		server.get("/portal/handbacks", GeneralRoutes.getHandbacks);
		server.get("/portal/handback/:delivId/:fileName", GeneralRoutes.getHandback);

		// used by students to create their teams
		server.post("/portal/team", GeneralRoutes.postTeam);

		// server.get("/portal/resource/:path", GeneralRoutes.getResource);
		server.get("/portal/resource/*", GeneralRoutes.getResource);

		// DISABLED 2026-09 (26W1): this endpoint duplicated the "classlist-update" job
		// (POST /portal/admin/job/classlist-update, isAdmin-guarded) but authorized its callers
		// with a regex against x-forwarded-for. That header is client-supplied, and nginx forwards
		// it with $proxy_add_x_forwarded_for (packages/proxy/proxy.conf:4), which APPENDS the real
		// client address rather than replacing it -- so a caller who simply claimed to be
		// 142.103.5.99 passed the check. The regex was wrong in the other direction too: [1-9]+
		// rejects any octet containing a 0, so real UBC addresses (142.103.10.5) were refused.
		//
		// Nothing appears to call it: the Update Classlist button uses the job route
		// (AdminConfigTab.ts:620) and no inbound caller is documented. Commented out rather than
		// deleted in case a campus cron turns up during the soak.
		//
		// TODO: if this has not been missed by the end of 26W2, delete this registration, the
		// updateClasslist handler below, and the ClasslistAgent import.
		// server.put("/portal/classlist", GeneralRoutes.updateClasslist);
	}
}
