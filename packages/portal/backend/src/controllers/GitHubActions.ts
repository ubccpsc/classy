// biome-ignore-all lint/style/noExcessiveLinesPerFile: this class is a facade over the whole GitHub API surface; splitting it by resource is tracked separately
import Config, { ConfigKey } from "@common/Config";
import Log from "@common/Log";
import Util from "@common/Util";
import * as crypto from "crypto";
import fetch, { RequestInit, Response } from "node-fetch";
import parseLinkHeader from "parse-link-header";
import { Factory } from "../Factory";
import { DatabaseController } from "./DatabaseController";
import { BranchRule, GitIssueTuple, GitPersonTuple, GitRepoTuple, GitTeamTuple, Issue } from "./GitHubController";
import { addAuthTokenToUrl, RepoImporter } from "./RepoImporter";
import { TeamController } from "./TeamController";

const tmp = require("tmp-promise");
tmp.setGracefulCleanup(); // cleanup files when done

/**
 * A failed GitHub call, with enough information to tell "this repository is broken" from "nothing is
 * going to work".
 *
 * This status is to catch `fatal` problems. Provisioning continues past an ordinary failure, one repo that
 * cannot be created should not abandon the other 449, but a fatal failure is one that will happen
 * to every remaining item too, so continuing just wastes time and makes a bunch of incomplete work.
 */
export class GitHubError extends Error {
	public readonly status: number; // HTTP status, or 0 for a transport-level failure
	public readonly fatal: boolean;

	public constructor(message: string, status: number, body: string = "") {
		super(message);
		this.name = "GitHubError";
		this.status = status;
		this.fatal = GitHubError.isFatal(status, body);
	}

	/**
	 * Whether a failure means the next call will fail too.
	 *
	 * @param status HTTP status; 0 for a transport failure
	 * @param body the response body, for the cases GitHub distinguishes only in text
	 */
	public static looksLikeHtml(body: string): boolean {
		const head = (body ?? "").trimStart().substring(0, 15).toLowerCase();
		return head.startsWith("<!doctype") || head.startsWith("<html");
	}

	public static isFatal(status: number, body: string = ""): boolean {
		const text = (body ?? "").toLowerCase();

		if (status === 401 || text.indexOf("bad credentials") >= 0) {
			return true; // the token is expired, revoked, or wrong
		}

		if (status === 403 && (text.indexOf("rate limit") >= 0 || text.indexOf("abuse") >= 0)) {
			return true; // every subsequent call is rejected too; continuing makes it worse
		}

		if (status === 0) {
			return true; // the host is unreachable (DNS, connection refused, a VPN-only host)
		}

		if (status >= 200 && status < 300 && GitHubError.looksLikeHtml(text)) {
			// a successful answer that is a web page is not the API answering at all: a login portal
			// or VPN gate returns 200 text/html for every URL, so every call will get the same page.
			// Only for 2xx: GitHub's own 5xx error pages are HTML too, and those are a bad minute.
			return true;
		}

		// everything else -- 404 on one repo, 422, a bad importURL, a missing team -- is about this
		// item. A single 5xx is GitHub having a bad minute; a run of them trips the failure rate.
		return false;
	}
}

export interface IGitHubActions {
	/**
	 * Paging page size. For testing only.
	 *
	 * @param {number} size
	 */
	setPageSize(size: number): void;

	/**
	 * Creates a given repo and returns its URL. If the repo exists, return the URL for that repo.
	 *
	 * Also updates the Repository object in the datastore with the URL and cloneURL.
	 *
	 * @param repoName The name of the repo. Must be unique within the organization.
	 * @returns {Promise<string>} provisioned repo URL
	 */
	createRepo(repoName: string): Promise<string>;

	/**
	 * Creates a repo from a template and returns its URL. If the repo exists, return the URL for that repo.
	 *
	 * @param repoName The name of the repo. Must be unique within the organization.
	 * @param templateOwner The org/owner of the template repo.
	 * @param templateRepo The name of the template repo. Must be readable by the bot user.
	 */
	createRepoFromTemplate(repoName: string, templateOwner: string, templateRepo: string): Promise<string>;

	/**
	 * Updates a repo with the settings we want on our repos. This is used for repos created from a template.
	 * Repos that are created with `createRepo` do not need to use this endpoint (although there is no downside
	 * to them using it).
	 *
	 * @param repoName
	 */
	updateRepo(repoName: string): Promise<boolean>;

	/**
	 * Deletes a repo from the organization.
	 *
	 * @param repoName
	 * @returns {Promise<boolean>}
	 */
	deleteRepo(repoName: string): Promise<boolean>;

	/**
	 * Checks if a repo exists or not. If the request fails for _ANY_ reason
	 * the failure will not be reported, only that the repo does not exist.
	 *
	 * @param repoName
	 * @returns {Promise<boolean>}
	 */
	repoExists(repoName: string, confirmAbsence?: boolean): Promise<boolean>;

	/**
	 * Deletes a team.
	 *
	 * NOTE: this used to take a number, but GitHub deprecated this API:
	 * https://developer.github.com/changes/2020-01-21-moving-the-team-api-endpoints/
	 *
	 * @param teamName string
	 * @returns {Promise<boolean>}
	 */
	deleteTeam(teamName: string): Promise<boolean>;

	/**
	 * Gets all repos in an org.
	 *
	 * @returns {Promise<{GitRepoTuple}[]>}
	 */
	listRepos(): Promise<GitRepoTuple[]>;

	/**
	 * Gets all people in an org.
	 *
	 * @returns {Promise<GitPersonTuple[]>}
	 * this is just a subset of the return, but it is the subset we actually use
	 */
	listPeople(): Promise<GitPersonTuple[]>;

	/**
	 * Lists the teams for the current org.
	 *
	 * NOTE: this is a slow operation (if there are many teams) so try not to do it too much!
	 *
	 * @returns {Promise<{GitTeamTuple}[]>}
	 */
	listTeams(): Promise<GitTeamTuple[]>;

	listWebhooks(repoName: string): Promise<Array<{}>>;

	updateWebhook(repoName: string, webhookEndpoint: string): Promise<boolean>;

	addWebhook(repoName: string, webhookEndpoint: string): Promise<boolean>;

	/**
	 * Creates a GitHub team (e.g., cpsc310_team1).
	 *
	 * @param teamName
	 * @param permission "admin", "pull", "push" // admin for staff, push for students
	 * @returns {Promise<GitTeamTuple>}
	 */
	createTeam(teamName: string, permission: string): Promise<GitTeamTuple>;

	/**
	 * Add a list of GitHub members (their usernames) to a given team.
	 *
	 * @param teamName
	 * @param memberGithubIds github usernames
	 * @returns {Promise<GitTeamTuple>}
	 */
	addMembersToTeam(teamName: string, memberGithubIds: string[]): Promise<GitTeamTuple>;

	/**
	 * Removes a list of GitHub members (their usernames) from a given team.
	 *
	 * @param teamName
	 * @param memberGithubIds github usernames
	 * @returns {Promise<GitTeamTuple>}
	 */
	removeMembersFromTeam(teamName: string, memberGithubIds: string[]): Promise<GitTeamTuple>;

	/**
	 * Add a team to a repo.
	 *
	 * @param {string} teamName
	 * @param {string} repoName
	 * @param permission ("pull", "push", "admin")
	 * @returns {Promise<GitTeamTuple>}
	 */
	addTeamToRepo(teamName: string, repoName: string, permission: string): Promise<GitTeamTuple>;

	/**
	 * Removes a team from a repository, revoking the access that team conferred.
	 *
	 * The inverse of addTeamToRepo. Returns true when the team is no longer on the repo, which
	 * includes the case where it was not on it to begin with (GitHub answers 204 either way).
	 *
	 * @param {string} teamName
	 * @param {string} repoName
	 * @returns {Promise<boolean>}
	 */
	removeTeamFromRepo(teamName: string, repoName: string): Promise<boolean>;

	/**
	 * Gets the internal number for a team.
	 *
	 * Returns -1 if the team does not exist.
	 *
	 * @param teamName
	 * @returns {Promise<number>}
	 */
	getTeamNumber(teamName: string): Promise<number>;

	/**
	 * Gets the list of users on a team.
	 *
	 * NOTE: this used to take a number, but GitHub changed the team API in 2020.
	 * https://developer.github.com/changes/2020-01-21-moving-the-team-api-endpoints/
	 *
	 * Returns [] if the team does not exist or nobody is on the team.
	 *
	 * @param {string} teamName
	 * @returns {Promise<string[]>}
	 */
	getTeamMembers(teamName: string): Promise<string[]>;

	isOnAdminTeam(userName: string): Promise<boolean>;

	isOnStaffTeam(userName: string): Promise<boolean>;

	isOnTeam(teamName: string, userName: string): Promise<boolean>;

	importRepoFS(importRepo: string, studentRepo: string, seedFilePath?: string): Promise<boolean>;

	addGithubAuthToken(url: string): string;

	/**
	 * Adds a file with the data given, to the specified repository.
	 * If force is set to true, will overwrite old files.
	 *
	 * @param repoURL - name of repository
	 * @param fileName - name of file to write
	 * @param fileContent - the content of the file to write to repo
	 * @param force - allow for overwriting of old files
	 * @returns {Promise<boolean>} - true if write was successful
	 */
	writeFileToRepo(repoURL: string, fileName: string, fileContent: string, force?: boolean): Promise<boolean>;

	/**
	 * Changes permissions for all teams for the given repository.
	 *
	 * @param repoName
	 * @param permissionLevel - one of: "push" "pull"
	 * @returns {Promise<boolean>}
	 */
	setRepoPermission(repoName: string, permissionLevel: string): Promise<boolean>;

	/**
	 * Makes a comment on a commit.
	 *
	 * @param {string} url
	 * @param {string} message any text would work, but markdown is best
	 * @returns {Promise<boolean>}
	 */
	makeComment(url: string, message: string): Promise<boolean>;

	/**
	 * Simulates a comment as if it were received by a webhook (for silently invoking AutoTest).
	 *
	 * @param projectName
	 * @param sha
	 * @param message
	 * @returns {Promise<boolean>}
	 */
	simulateWebhookComment(projectName: string, sha: string, message: string): Promise<boolean>;

	/**
	 * Returns a list of teams on a repo.
	 *
	 * @param  repoId
	 * @returns {Promise<GitTeamTuple[]>}
	 */
	getTeamsOnRepo(repoId: string): Promise<GitTeamTuple[]>;

	getTeamByName(teamName: string): Promise<GitTeamTuple | null>;

	getTeam(teamNumber: number): Promise<GitTeamTuple | null>;

	addBranchProtectionRule(repoId: string, rule: BranchRule): Promise<boolean>;

	/**
	 * Creates an issue. Returns the new issue's URL, or null if GitHub refused it (the status and
	 * response body are logged).
	 */
	makeIssue(repoId: string, issue: Issue): Promise<string | null>;

	/**
	 * Lists the issues in a repo, open and closed, oldest first. Pull requests are excluded.
	 */
	listIssues(repoId: string): Promise<GitIssueTuple[]>;

	/**
	 * Lists the branches in a repo.
	 *
	 * This is used mainly to detect an incomplete provisioned repo (the repo may return with getRepo, but it will have no branches).
	 *
	 * @param repoId
	 * @returns {Promise<string[]} If [], the repo may not be fully provisioned yet.
	 */
	listRepoBranches(repoId: string): Promise<string[]>;

	/**
	 * Deletes all branches in a repo except for the ones listed in branchesToKeep.
	 *
	 * The repo default branch is always retained as well, whether or not it appears in
	 * branchesToKeep, because GitHub refuses to delete it.
	 *
	 * @param repoId
	 * @param branchesToKeep Must be an array of at least one branch name that already exists on the repo
	 * @returns {Promise<boolean>} true if the only remaining branches are branchesToKeep plus the default branch
	 */
	deleteBranches(repoId: string, branchesToKeep: string[]): Promise<boolean>;

	/**
	 * Deletes all branches in a repo except for the ones listed in branchesToKeep.
	 *
	 * @param repoId
	 * @param branchesToDelete The name of the branch to delete
	 * @returns {Promise<boolean>} true if the deletion was successful
	 */
	deleteBranch(repoId: string, branchToDelete: string): Promise<boolean>;

	/**
	 * Renames a branch in a repo.
	 *
	 * @param repoId
	 * @param oldName This branch must exist.
	 * @param newName
	 * @returns {Promise<boolean>} true if the old branch existed and was successfully updated to the new name
	 */
	renameBranch(repoId: string, oldName: string, newName: string): Promise<boolean>;
}

export class GitHubActions implements IGitHubActions {
	/**
	 * fetch() with a bounded retry for the failures that are safe to repeat.
	 *
	 * Retries a 429, or a 403 whose body names the rate limit / abuse detection: GitHub rejected the
	 * request before acting on it, so repeating it is safe for any method. Waits Retry-After when
	 * given (capped at 60s), else x-ratelimit-reset when it is near, else 2s then 4s. Also retries a
	 * 5xx, but only for GET/HEAD: a POST that got a 502 may or may not have happened, and a second
	 * createRepo would double-create. Everything else -- 404, 422, 401 -- is returned untouched, so
	 * repoExists(confirmAbsence) and GitHubError.isFatal keep their meaning. If the retries run out
	 * the last response is returned and the caller's existing handling (including .fatal) applies.
	 *
	 * NOTE: inspecting a 403 body consumes it, so the response is clone()d for that read.
	 */
	private async fetchWithRetry(uri: string, options: RequestInit = {}, attempt: number = 1): Promise<Response> {
		const MAX_ATTEMPTS = 3;
		const response = await fetch(uri, options);
		if (attempt >= MAX_ATTEMPTS) {
			return response;
		}

		const method = String(options.method ?? "GET").toUpperCase();
		let waitMs = -1;
		if (response.status === 429) {
			waitMs = GitHubActions.retryDelayMs(response, attempt);
		} else if (response.status === 403) {
			const text = (await response.clone().text()).toLowerCase();
			if (text.indexOf("rate limit") >= 0 || text.indexOf("abuse") >= 0) {
				waitMs = GitHubActions.retryDelayMs(response, attempt);
			}
		} else if (response.status >= 500 && (method === "GET" || method === "HEAD")) {
			waitMs = GitHubActions.retryDelayMs(response, attempt);
		}

		if (waitMs < 0) {
			return response;
		}
		Log.warn(
			"GitHubAction::fetchWithRetry( " +
				method +
				" " +
				uri +
				" ) - HTTP " +
				response.status +
				"; retrying in " +
				waitMs +
				"ms (attempt " +
				attempt +
				" of " +
				MAX_ATTEMPTS +
				")"
		);
		await Util.delay(waitMs);
		return await this.fetchWithRetry(uri, options, attempt + 1);
	}

	/** How long to wait before retrying `response`; Retry-After, then a near x-ratelimit-reset, then backoff. */
	private static retryDelayMs(response: Response, attempt: number): number {
		const MAX_WAIT_MS = 60 * 1000;
		const retryAfter = Number(response.headers.get("retry-after"));
		if (Number.isFinite(retryAfter) === true && retryAfter > 0) {
			return Math.min(retryAfter * 1000, MAX_WAIT_MS);
		}
		const reset = Number(response.headers.get("x-ratelimit-reset")); // epoch seconds
		if (Number.isFinite(reset) === true && reset > 0) {
			const wait = reset * 1000 - Date.now();
			if (wait > 0 && wait <= MAX_WAIT_MS) {
				return wait;
			}
		}
		return Math.min(2000 * 2 ** (attempt - 1), MAX_WAIT_MS); // 2s, 4s
	}

	/**
	 * How long to wait before re-checking a 404 from GitHub; see repoExists( .., confirmAbsence ).
	 *
	 * Short on purpose: this is paid only where a false negative would throw or trigger a repair,
	 * never in the polling loops, and GitHub Enterprise's inconsistency window is sub-second.
	 */
	public static readonly ABSENCE_RECHECK_DELAY = 500;

	private static instance: IGitHubActions = null;

	/** set by the test harness; see setMockProvider() */
	private static mockProvider: (() => IGitHubActions) | null = null;
	private readonly apiPath: string | null = null;
	private readonly gitHubUserName: string | null = null;
	private readonly gitHubAuthToken: string | null = null;

	// private LONG_PAUSE = 5000; // was deployed previously
	// private SHORT_PAUSE = 1000;
	private readonly org: string | null = null;
	/**
	 * Page size for requests. Should be a constant, but using a
	 * variable is handy for testing pagination.
	 *
	 * 100 is the GitHub maximum, and is the best value for production.
	 * 10 or less is ignored, but this lower value is handy for testing.
	 *
	 * @private
	 */
	private pageSize = 100;
	private dc: DatabaseController = null;

	private constructor() {
		Log.trace("GitHubActions::<init>");
		// NOTE: this is not very controllable; these would be better as params
		this.org = Config.getInstance().getProp(ConfigKey.org);
		this.apiPath = Config.getInstance().getProp(ConfigKey.githubAPI);
		this.gitHubUserName = Config.getInstance().getProp(ConfigKey.githubBotName);
		this.gitHubAuthToken = Config.getInstance().getProp(ConfigKey.githubBotToken);
		this.dc = DatabaseController.getInstance();
		Log.trace("GitHubActions::<init> - url: " + this.apiPath + "/" + this.org);
	}

	/**
	 * Supplies the mock returned by getInstance() when it is called from a test.
	 *
	 * getInstance() used to reach for the mock itself, with
	 * `require("../../test/controllers/TestGitHubActions")` inline -- a test file on production
	 * code's dependency graph, flagged in place with "TODO: having this test dependency in prod
	 * code is poor". It is also what stopped a stricter package manager (pnpm, Yarn PnP) being
	 * adopted, since those do not let a package reach outside its declared dependencies.
	 *
	 * The direction is now inverted: production names no test file, and the test harness pushes
	 * its mock in (packages/common/test/TestHarness.ts, at module scope, so it is registered
	 * before any spec body runs). A test that reaches getInstance() with nothing registered gets
	 * a thrown error rather than a silent fallback to the live client.
	 */
	public static setMockProvider(provider: () => IGitHubActions): void {
		GitHubActions.mockProvider = provider;
	}

	public static getInstance(forceReal?: boolean): IGitHubActions {
		// Sometimes we will want to run against the full live GitHub suite
		// const override = true; // NOTE: should be commented out for commits; runs full GitHub suite
		// const override = true; // NOTE: should NOT be commented out for commits

		if (Factory.OVERRIDE === true) {
			// poor form to have a dependency into test code here
			Log.trace("GitHubActions::getInstance(..) - forcing real (OVERRIDE == true)");
			forceReal = true;
		}
		if (typeof forceReal === "undefined") {
			forceReal = false;
		}

		// if we"re on CI, still run the whole thing
		const ci = process.env.CI;
		if (typeof ci !== "undefined" && Util.toBoolean(ci) === true) {
			forceReal = true;
		}

		// NOTE: this is bad form, but we want to make sure we always return the real thing in production
		// this detects the mocha testing environment
		const isInTest = typeof (global as any).it === "function";
		if (isInTest === false) {
			// we"re in prod, always return the real thing
			Log.trace("GitHubActions::getInstance(.. ) - prod; returning GitHubActions");
			return new GitHubActions();
		}

		if (forceReal === true) {
			// Trace, not test. Log.test survives LOG_LEVEL=WARN, and every spec that talks to
			Log.trace("GitHubActions::getInstance( true ) - returning live GitHubActions");
			return new GitHubActions(); // do not need to cache this since it is backed by GitHub instead of an in-memory cache
		}

		if (GitHubActions.instance === null) {
			if (GitHubActions.mockProvider === null) {
				throw new Error(
					"GitHubActions::getInstance() - running under mocha, but no mock has been registered. " +
						"Importing TestHarness registers one; see GitHubActions.setMockProvider()."
				);
			}
			GitHubActions.instance = GitHubActions.mockProvider();
		}

		// NOTE: warn, not test-level. A live spec that ends up here is silently running against a
		// mock, which is how concurrent team membership appeared to be "lost" (the real fix was to
		// stop GitHubActions building a TeamController, which built one of these). Keep this
		// visible even at LOG_LEVEL=WARN so mixed real/mock runs stay diagnosable.
		Log.warn("GitHubActions::getInstance() - returning cached TestGitHubActions (mock)");
		return GitHubActions.instance;
	}

	/* istanbul ignore next */
	/**
	 * Checks to make sure the repoName or teamName (or both, if specified) are in the database.
	 *
	 * This is like an assertion that should be picked up by tests, although it should never
	 * happen in production (if our suite is any good).
	 *
	 * NOTE: ASYNC FUNCTION!
	 *
	 * @param {string | null} repoName
	 * @param {string | null} teamName
	 * @returns {Promise<boolean>}
	 */
	public static async checkDatabase(repoName: string | null, teamName: string | null): Promise<boolean> {
		Log.trace("GitHubActions::checkDatabase( repo:_" + repoName + "_, team:_" + teamName + "_) - start");
		const dbc = DatabaseController.getInstance();
		if (repoName !== null) {
			const repo = await dbc.getRepository(repoName);
			if (repo === null) {
				const msg = "Repository: " + repoName + " does not exist in datastore; make sure you add it before calling this operation";
				Log.error("GitHubActions::checkDatabase() - repo ERROR: " + msg);
				throw new Error(msg);
			} else {
				// ensure custom property is there
				if (typeof repo.custom === "undefined" || repo.custom === null || typeof repo.custom !== "object") {
					const msg = "Repository: " + repoName + " has a non-object .custom property";
					Log.error("GitHubActions::checkDatabase() - repo ERROR: " + msg);
					throw new Error(msg);
				}
			}
		}

		if (teamName !== null) {
			const team = await dbc.getTeam(teamName);
			if (team === null) {
				const msg = "Team: " + teamName + " does not exist in datastore; make sure you add it before calling this operation";
				Log.error("GitHubActions::checkDatabase() - team ERROR: " + msg);
				throw new Error(msg);
			} else {
				// ensure custom property is there
				if (typeof team.custom === "undefined" || team.custom === null || typeof team.custom !== "object") {
					const msg = "Team: " + teamName + " has a non-object .custom property";
					Log.error("GitHubActions::checkDatabase() - team ERROR: " + msg);
					throw new Error(msg);
				}
			}
		}
		Log.trace("GitHubActions::checkDatabase( repo:_" + repoName + "_, team:_" + teamName + "_) - exists");
		return true;
	}

	public setPageSize(size: number) {
		this.pageSize = size;
	}

	/**
	 * Creates a given repo and returns its URL. If the repo exists, return the URL for that repo.
	 *
	 * Also updates the Repository object in the datastore with the URL and cloneURL.
	 *
	 * @param repoName The name of the repo. Must be unique within the organization.
	 * @returns {Promise<string>} provisioned team URL
	 */
	public async createRepo(repoName: string): Promise<string> {
		const start = Date.now();
		try {
			Log.info("GitHubAction::createRepo( " + repoName + " ) - start");
			await GitHubActions.checkDatabase(repoName, null);

			const uri = this.apiPath + "/orgs/" + this.org + "/repos";
			const options: RequestInit = {
				method: "POST",
				headers: {
					Authorization: this.gitHubAuthToken,
					"User-Agent": this.gitHubUserName,
					Accept: "application/json",
				},
				body: JSON.stringify({
					name: repoName,
					// In Dev and Test, Github free Org Repos cannot be private.
					private: true,
					has_issues: true,
					has_wiki: false,
					has_downloads: false,
					// squash merging does not use ff causing branch problems in autotest
					allow_squash_merge: false,
					// rebase merging does not use ff causing branch problems in autotest
					allow_rebase_merge: false,
					merge_commit_title: "PR_TITLE",
					merge_commit_message: "PR_BODY",
					auto_init: false,
				}),
			};

			Log.info("GitHubAction::createRepo( " + repoName + " ) - making request");
			const response = await this.fetchWithRetry(uri, options);
			const body = await response.json();
			Log.info("GitHubAction::createRepo( " + repoName + " ) - request complete");

			// fetch does not reject on 4xx/5xx, so the response must be checked explicitly; without
			// this a failed creation still writes an undefined URL and PROVISIONED_UNLINKED to the db
			if (response.ok === false || typeof body.html_url === "undefined" || body.html_url.length < 5) {
				Log.error("GitHubAction::createRepo( " + repoName + " ) - repo not created; ERROR: " + JSON.stringify(body));
				throw new GitHubError(
					"GitHub returned " + response.status + "; " + JSON.stringify(body.message),
					response.status,
					JSON.stringify(body)
				);
			}

			const url = body.html_url;

			Log.trace("GitHubAction::createRepo( " + repoName + " ) - db start");
			const repo = await this.dc.getRepository(repoName);
			repo.URL = url; // only update this field in the existing Repository record
			repo.cloneURL = body.clone_url; // only update this field in the existing Repository record
			// NOTE: gitHubStatus is deliberately NOT set here. The repo exists on GitHub but has no
			// webhook and no staff teams yet, so it is not provisioned in any useful sense; only
			// GitHubController::finalizeAndMark says so, once finalization has actually worked.
			// Marking it here made a half-provisioned repo look finished, and because
			// performProvision only retries NOT_PROVISIONED repos, it could never be completed.
			await this.dc.writeRepository(repo);
			Log.trace("GitHubAction::createRepo( " + repoName + " ) - db done");

			Log.info("GitHubAction::createRepo(..) - success; URL: " + url + "; took: " + Util.took(start));

			// would prefer to avoid this long pause
			// try a more dynamic approach below; this works for template repos, but has not been verified for normal repos
			// await Util.delay(this.LONG_PAUSE);

			// listing branches is not sufficient because they are often [] for an initial repo
			// (createRepo uses auto_init: false, so a new repo has no branches at all).
			// listing teams is not sufficient either: getTeamsOnRepo returns [] both when the
			// request fails and when a ready repo simply has no teams yet, so it can never
			// signal readiness. repoExists distinguishes a 404 from a successful lookup.
			let isReady = false;
			let existCount = 0; // only try 10 times to avoid spinning forever
			while (isReady === false && existCount < 10) {
				Log.info("GitHubAction::createRepo(..) - checking if repo is ready");
				isReady = await this.repoExists(repoName);
				if (isReady === true) {
					Log.info("GitHubAction::createRepo(..) - repo is ready");
				} else {
					Log.info("GitHubAction::createRepo(..) - repo is NOT ready");
					existCount++;
					await Util.delay(250); // wait a bit longer
				}
			}

			if (isReady === false) {
				Log.warn("GitHubAction::createRepo(..) - repo did not become ready after " + existCount + " attempts");
			}

			Log.info("GitHubAction::createRepo(..) - success; URL: " + url + "; total creation took: " + Util.took(start));

			return url;
		} catch (err) {
			Log.error("GitHubAction::createRepo(..) - ERROR: " + err);
			if (err instanceof GitHubError) {
				throw err; // keep .status and .fatal, so a run that cannot succeed can stop instead of grinding on
			}
			throw new Error("Repository not created; " + err.message);
		}
	}

	/**
	 * Creates a repo from a template and returns its URL. If the repo exists, return the URL for that repo.
	 * The template repo _must_ have a branch for this to work (essentially it cannot be a completely empty repo).
	 * If you want a completely empty repo, just use createRepo instead.
	 *
	 * @param repoName
	 * @param templateOwner The org / owner of the template repo
	 * @param templateRepo The repo to use as a template. (both owner (org) and repo name are required)
	 * @returns {Promise<string>} provisioned repo URL
	 */
	public async createRepoFromTemplate(repoName: string, templateOwner: string, templateRepo: string): Promise<string> {
		const start = Date.now();
		try {
			Log.info("GitHubAction::createRepoFromTemplate( " + repoName + ", " + templateOwner + ", " + templateRepo + " ) - start");
			await GitHubActions.checkDatabase(repoName, null);

			const uri = this.apiPath + "/repos/" + templateOwner + "/" + templateRepo + "/generate";
			// const uri = this.apiPath + "/orgs/" + this.org + "/repos/" + templateOwner + "/" + templateRepo + "/generate";
			const options: RequestInit = {
				method: "POST",
				headers: {
					Authorization: this.gitHubAuthToken,
					"User-Agent": this.gitHubUserName,
					Accept: "application/vnd.github+json",
					"X-GitHub-Api-Version": "2022-11-28",
				},
				body: JSON.stringify({
					include_all_branches: true, // include all branches, will be post-processed after creation
					owner: this.org,
					name: repoName,
					// In Dev and Test, Github free Org Repos cannot be private.
					private: true,
				}),
			};

			Log.info("GitHubAction::createRepoFromTemplate( " + repoName + " ) - making request");
			Log.trace("GitHubAction::createRepoFromTemplate( " + repoName + " ) - URL: " + uri);
			// NOTE: options carries the Authorization header (the bot token); do not log it.
			// Uncomment only for local debugging.
			// Log.trace("GitHubAction::createRepoFromTemplate( " + repoName + " ) - URL: " + uri + "; options: " + JSON.stringify(options));
			const response = await this.fetchWithRetry(uri, options);
			const body = await response.json();
			Log.info("GitHubAction::createRepoFromTemplate( " + repoName + " ) - request complete");
			Log.trace("GitHubAction::createRepoFromTemplate( " + repoName + " ) - request complete; body: " + JSON.stringify(body));
			if (typeof body.html_url === "undefined" || body.html_url.length < 5) {
				Log.error("GitHubAction::createRepoFromTemplate( " + repoName + " ) - repo not created; ERROR: " + JSON.stringify(body));
				throw new GitHubError(
					"Is the import repo (" + templateOwner + "/" + templateRepo + ") configured in GitHub as a template repository?",
					response.status,
					JSON.stringify(body)
				);
			}
			const url = body.html_url;

			Log.trace("GitHubAction::createRepoFromTemplate( " + repoName + " ) - db start");
			const repo = await this.dc.getRepository(repoName);
			repo.URL = url; // only update this field in the existing Repository record
			repo.cloneURL = body.clone_url; // only update this field in the existing Repository record
			// NOTE: gitHubStatus is deliberately NOT set here. The repo exists on GitHub but has no
			// webhook and no staff teams yet, so it is not provisioned in any useful sense; only
			// GitHubController::finalizeAndMark says so, once finalization has actually worked.
			// Marking it here made a half-provisioned repo look finished, and because
			// performProvision only retries NOT_PROVISIONED repos, it could never be completed.
			await this.dc.writeRepository(repo);
			Log.trace("GitHubAction::createRepoFromTemplate( " + repoName + " ) - db done");
			Log.info("GitHubAction::createRepoFromTemplate(..) - success; URL: " + url + "; took: " + Util.took(start));

			let doesNotExist = true;
			let existCount = 0; // only try 10 times to avoid spinning forever
			while (doesNotExist && existCount < 10) {
				Log.info("GitHubAction::createRepoFromTemplate(..) - checking if repo is ready");
				const repoBranches = await this.listRepoBranches(repoName);
				if (repoBranches !== null && repoBranches.length > 0) {
					Log.info("GitHubAction::createRepoFromTemplate(..) - repo is ready");
					doesNotExist = false;
				} else {
					Log.info("GitHubAction::createRepoFromTemplate(..) - repo is NOT ready");
					existCount++;
					await Util.delay(250); // wait a bit longer
				}
			}

			Log.info("GitHubAction::createRepoFromTemplate(..) - success; URL: " + url + "; total creation took: " + Util.took(start));

			return url;
		} catch (err) {
			Log.error("GitHubAction::createRepoFromTemplate(..) - ERROR: " + err);
			if (err instanceof GitHubError) {
				throw err; // keep .status and .fatal, so a run that cannot succeed can stop instead of grinding on
			}
			throw new Error("Repository not created; " + err.message);
		}
	}

	public async updateRepo(repoName: string): Promise<boolean> {
		// These are the settings we want on our repos, but we can't set them on creation when making them with a template

		// name: repoName,
		//     // In Dev and Test, Github free Org Repos cannot be private.
		//     private: true,
		//     has_issues: true,
		//     has_wiki: false,
		//     has_downloads: false,
		//     // squash merging does not use ff causing branch problems in autotest
		//     allow_squash_merge: false,
		//     // rebase merging does not use ff causing branch problems in autotest
		//     allow_rebase_merge: false,
		//     merge_commit_title: "PR_TITLE",
		//     merge_commit_message: "PR_BODY",
		//     auto_init: false

		const start = Date.now();
		try {
			Log.info("GitHubAction::updateRepo( " + repoName + " ) - start");
			await GitHubActions.checkDatabase(repoName, null);

			const repoOpts: any = {
				name: repoName,
				// In Dev and Test, Github free Org Repos cannot be private.
				private: true,
				has_issues: true,
				has_wiki: false,
				has_downloads: false,
				// squash merging does not use ff causing branch problems in autotest
				allow_squash_merge: false,
				// rebase merging does not use ff causing branch problems in autotest
				allow_rebase_merge: false,
				merge_commit_title: "PR_TITLE",
				merge_commit_message: "PR_BODY",
			};

			const uri = this.apiPath + "/repos/" + this.org + "/" + repoName;
			const options: RequestInit = {
				method: "PATCH",
				headers: {
					Authorization: this.gitHubAuthToken,
					"User-Agent": this.gitHubUserName,
					Accept: "application/vnd.github+json",
				},
				body: JSON.stringify(repoOpts),
			};

			Log.trace("GitHubAction::updateRepo( " + repoName + " ) - making request");
			const response = await this.fetchWithRetry(uri, options);
			const body = await response.json();
			Log.trace("GitHubAction::updateRepo( " + repoName + " ) - request complete");

			const url = body.html_url;
			const wasSuccess =
				repoOpts.has_issues === body.has_issues &&
				repoOpts.has_wiki === body.has_wiki &&
				repoOpts.has_downloads === body.has_downloads &&
				repoOpts.allow_squash_merge === body.allow_squash_merge &&
				repoOpts.allow_rebase_merge === body.allow_rebase_merge;
			Log.info("GitHubAction::updateRepo(..) - wasSuccessful: " + wasSuccess + "; URL: " + url + "; took: " + Util.took(start));
			return wasSuccess;
		} catch (err) {
			Log.error("GitHubAction::updateRepo(..) - ERROR: " + err);
			if (err instanceof GitHubError) {
				throw err; // keep .status and .fatal, so a run that cannot succeed can stop instead of grinding on
			}
			throw new Error("Repository not created; " + err.message);
		}
	}

	/**
	 * Deletes a repo from the organization.
	 *
	 * @param repoName
	 * @returns {Promise<boolean>}
	 */
	public async deleteRepo(repoName: string): Promise<boolean> {
		Log.info("GitHubAction::deleteRepo( " + this.org + ", " + repoName + " ) - start");
		const start = Date.now();

		try {
			// first make sure the repo exists
			const repoExists = await this.repoExists(repoName);

			if (repoExists === true) {
				const uri = this.apiPath + "/repos/" + this.org + "/" + repoName;
				Log.trace("GitHubAction::deleteRepo( " + repoName + " ) - URI: " + uri);
				const options: RequestInit = {
					method: "DELETE",
					headers: {
						Authorization: this.gitHubAuthToken,
						"User-Agent": this.gitHubUserName,
						Accept: "application/json",
					},
				};

				const response = await this.fetchWithRetry(uri, options);
				if (response.ok === false) {
					// this used to be logged as "successfully deleted" whatever GitHub answered
					Log.error("GitHubAction::deleteRepo( " + repoName + " ) - DELETE answered HTTP " + response.status + "; repo NOT deleted");
					return false;
				}
				Log.info("GitHubAction::deleteRepo( " + repoName + " ) - successfully deleted; took: " + Util.took(start));
				return true;
			} else {
				Log.info("GitHubAction::deleteRepo( " + repoName + " ) - repo does not exist, not deleting; took: " + Util.took(start));
				return false;
			}
		} catch (err) {
			// jut warn because 404 throws an error
			Log.warn("GitHubAction::deleteRepo(..) - ERROR: " + err.message);
			return false;
		}
	}

	/**
	 * Checks if a repo exists or not. If the request fails for _ANY_ reason the failure will not
	 * be reported, only that the repo does not exist.
	 *
	 * @param repoName
	 * @returns {Promise<boolean>}
	 */

	/**
	 * Rethrows a response that means nothing else will work either.
	 *
	 */
	/**
	 * What a non-JSON answer from the GitHub host actually was, for the log.
	 *
	 * The status and content-type alone could not say WHICH page came back: from CircleCI every API
	 * call started getting 200 text/html in late September 2026 while the same URLs answered JSON
	 * from campus, and the log held only the first ten characters of the body. This names the
	 * server, any intermediary headers, the page title, and the start of the body. Request headers
	 * are deliberately not included: they carry the token.
	 */
	public static describeNonJson(res: { status: number; headers: { get(name: string): string | null } }, body: string): string {
		const header = (name: string): string | null => res.headers.get(name);
		const headers: string[] = [];
		for (const name of [
			"content-type",
			"server",
			"via",
			"x-cache",
			"cf-ray",
			"x-served-by",
			"x-github-request-id",
			"location",
			"www-authenticate",
		]) {
			const value = header(name);
			if (value !== null && value.length > 0) {
				headers.push(name + "=" + value);
			}
		}
		const title = /<title>([^<]{0,120})<\/title>/i.exec(body);
		const start = body.replace(/\s+/g, " ").trim().slice(0, 300);
		return (
			"status " +
			res.status +
			"; headers: " +
			(headers.length > 0 ? headers.join(", ") : "(none of interest)") +
			"; title: " +
			(title !== null ? JSON.stringify(title[1].trim()) : "(none)") +
			"; body starts: " +
			JSON.stringify(start)
		);
	}

	private static throwIfFatal(status: number, body: string, context: string): void {
		if (GitHubError.isFatal(status, body) === true) {
			Log.error("GitHubAction::" + context + " - FATAL; status: " + status);
			throw new GitHubError(context + " failed; GitHub returned " + status, status, body);
		}
	}

	/**
	 * Whether a repository exists in the org.
	 *
	 * @param repoName
	 * @param confirmAbsence re-check once before reporting false. GitHub Enterprise occasionally
	 * answers 404 for a repository that demonstrably exists -- CI has seen a repo serve three
	 * webhook operations and then 404 two seconds later (builds 4281, 4314) -- and a single 404 is
	 * otherwise taken as authoritative by every caller. Pass true where a false negative is
	 * damaging: something throws, or a repair path acts on the absence. Leave it false where 404 is
	 * the expected answer, which is the majority of calls: createRepo's readiness poll asks up to ten
	 * times per repository while waiting for it to appear, and deleteRepo asks before deciding there
	 * is nothing to delete. Retrying those would add a request and a delay to every provisioned repo
	 * for no benefit.
	 *
	 * The rule that matters: opt in where a 404 is an *anomaly*, never where it is a normal answer.
	 * dbSanityCheck looked like a good candidate -- a false negative there mislabels a healthy repo --
	 * but it walks every repository in the course and most of them are legitimately absent early in
	 * term, so confirming each one pushed it past its timeout in CI (build 4315).
	 */
	public async repoExists(repoName: string, confirmAbsence: boolean = false): Promise<boolean> {
		const start = Date.now();
		const uri = this.apiPath + "/repos/" + this.org + "/" + repoName;
		const options: RequestInit = {
			method: "GET",
			headers: {
				Authorization: this.gitHubAuthToken,
				"User-Agent": this.gitHubUserName,
				Accept: "application/json",
			},
		};

		let res = await this.fetchWithRetry(uri, options);
		if (res.status === 404 && confirmAbsence === true) {
			// a real absence 404s again; a blip usually does not
			Log.info("GitHubAction::repoExists( " + repoName + " ) - 404; confirming before reporting absent");
			await Util.delay(GitHubActions.ABSENCE_RECHECK_DELAY);
			res = await this.fetchWithRetry(uri, options);
			if (res.status !== 404) {
				Log.warn("GitHubAction::repoExists( " + repoName + " ) - transient 404; the repo does exist");
			}
		}
		if (res.status === 404) {
			Log.trace("GitHubAction::repoExists( " + repoName + " ) - false; took: " + Util.took(start));
			return false;
		}

		// Without this, a 401 would look exactly like "the repo is there", and provisioning
		// would go on to fail one repo at a time for a reason that has nothing to do with the repos
		const body = await res.clone().text();

		// Only the status was checked here, so a 200 that is not JSON also looked like "the repo is
		// there". Off the VPN the GitHub host answers 200 text/html (a login page) for every URL,
		// and provisioning then believed every planned repo already existed. Checked before
		// throwIfFatal so the error says what was answered rather than just "returned 200".
		const contentType = res.headers.get("content-type") ?? "";
		if (contentType.toLowerCase().indexOf("json") < 0) {
			Log.error("GitHubAction::repoExists( " + repoName + " ) - not an API answer; " + GitHubActions.describeNonJson(res, body));
			throw new GitHubError(
				"repoExists( " +
					repoName +
					" ) failed; GitHub answered " +
					res.status +
					" with " +
					(contentType || "no content-type") +
					" instead of JSON",
				res.status,
				body
			);
		}
		GitHubActions.throwIfFatal(res.status, body, "repoExists( " + repoName + " )");

		Log.trace("GitHubAction::repoExists( " + repoName + " ) - true; took: " + Util.took(start));
		return true;
	}

	/**
	 * Deletes a team from GitHub. Does _NOT_ modify the Team object in the database.
	 * NOTE: this used to take a teamId: number, but GitHub deprecated this API:
	 * https://developer.github.com/changes/2020-01-21-moving-the-team-api-endpoints/
	 *
	 * NOTE: if you are deleting the "admin", "staff", or "students" teams, you are doing something terribly wrong.
	 *
	 * @param teamName name of the team to delete
	 */
	public async deleteTeam(teamName: string): Promise<boolean> {
		const start = Date.now();
		Log.info("GitHubAction::deleteTeam( " + teamName + " ) - start");

		if (typeof teamName !== "string" || teamName.length < 1) {
			Log.warn("GitHubAction::deleteTeam( " + teamName + " ) - no team name given; nothing to delete");
			return false;
		}

		try {
			// DELETE /orgs/:org/teams/:team_slug
			const uri = this.apiPath + "/orgs/" + this.org + "/teams/" + teamName;
			const options: RequestInit = {
				method: "DELETE",
				headers: {
					Authorization: this.gitHubAuthToken,
					"User-Agent": this.gitHubUserName,
					Accept: "application/vnd.github.hellcat-preview+json",
				},
			};

			const response = await this.fetchWithRetry(uri, options);
			// Log.info("GitHubAction::deleteTeam(..) - response: " + response);

			if (response.status === 204) {
				Log.info("GitHubAction::deleteTeam(..) - success; took: " + Util.took(start));
				return true;
			} else {
				Log.info("GitHubAction::deleteTeam(..) - not deleted; code: " + response.status + "; took: " + Util.took(start));
				return false;
			}
		} catch (err) {
			// just warn because 404 throws an error like this
			Log.warn("GitHubAction::deleteTeam(..) - failed; ERROR: " + err.message);
			return false;
		}
	}

	/**
	 * Gets all repos in an org.
	 * This is just a subset of the return, but it is the subset we actually use:
	 * @returns {Promise<GitRepoTuple[]}
	 */
	public async listRepos(): Promise<GitRepoTuple[]> {
		Log.info("GitHubActions::listRepos(..) - start");
		const start = Date.now();

		// per_page max is 100; 10 is useful for testing pagination though
		const uri = this.apiPath + "/orgs/" + this.org + "/repos?per_page=" + this.pageSize;
		Log.trace("GitHubActions::listRepos(..) - URI: " + uri);
		const options: RequestInit = {
			method: "GET",
			headers: {
				Authorization: this.gitHubAuthToken,
				"User-Agent": this.gitHubUserName,
				Accept: "application/json",
			},
		};

		const raw: any = await this.handlePagination(uri, options);

		const rows: GitRepoTuple[] = [];
		for (const entry of raw) {
			const id = entry.id;
			const name = entry.name;
			const url = entry.html_url;
			rows.push({ repoName: name, githubRepoNumber: id, url: url });
		}

		Log.info("GitHubActions::listRepos(..) - done; # repos: " + rows.length + "; took: " + Util.took(start));

		return rows;
	}

	/**
	 * Gets all people in an org.
	 *
	 * @returns {Promise<{ id: number, type: string, url: string, name: string }[]>}
	 * this is just a subset of the return, but it is the subset we actually use
	 */
	public async listPeople(): Promise<GitPersonTuple[]> {
		Log.info("GitHubActions::listPeople(..) - start");
		const start = Date.now();

		// GET /orgs/:org/members
		const uri = this.apiPath + "/orgs/" + this.org + "/members?per_page=" + this.pageSize;
		const options: RequestInit = {
			method: "GET",
			headers: {
				Authorization: this.gitHubAuthToken,
				"User-Agent": this.gitHubUserName,
				Accept: "application/json",
			},
		};

		const raw: any = await this.handlePagination(uri, options);

		const rows: GitPersonTuple[] = [];
		for (const entry of raw) {
			const id = entry.id;
			const url = entry.html_url;
			const githubId = entry.login;
			rows.push({ githubId: githubId, githubPersonNumber: id, url: url });
		}

		Log.info("GitHubActions::listPeople(..) - done; # people: " + rows.length + "; took: " + Util.took(start));
		return rows;
	}

	/**
	 * Lists the teams for the current org.
	 *
	 * NOTE: this is a slow operation (if there are many teams)
	 * so try not to do it too often!
	 *
	 * @returns {Promise<{id: number, name: string}[]>}
	 */
	public async listTeams(): Promise<GitTeamTuple[]> {
		// Log.trace("GitHubActions::listTeams(..) - start");
		const start = Date.now();

		// per_page max is 100
		const uri = this.apiPath + "/orgs/" + this.org + "/teams?per_page=" + this.pageSize;
		Log.info("GitHubActions::listTeams(..) - start"); // uri: " + uri);
		const options: RequestInit = {
			method: "GET",
			headers: {
				Authorization: this.gitHubAuthToken,
				"User-Agent": this.gitHubUserName,
				Accept: "application/vnd.github.hellcat-preview+json",
			},
		};

		const teamsRaw: any = await this.handlePagination(uri, options);

		const teams: GitTeamTuple[] = [];
		for (const team of teamsRaw) {
			const teamNumber = team.id;
			const teamName = team.name;
			teams.push({ githubTeamNumber: teamNumber, teamName: teamName });
		}

		Log.info("GitHubActions::listTeams(..) - done; # teams: " + teams.length + "; took: " + Util.took(start));
		return teams;
	}

	public async listWebhooks(repoName: string): Promise<Array<{}>> {
		Log.trace("GitHubAction::listWebhooks( " + this.org + ", " + repoName + " ) - start");
		const start = Date.now();
		// POST /repos/:owner/:repo/hooks
		const uri = this.apiPath + "/repos/" + this.org + "/" + repoName + "/hooks";
		const opts: RequestInit = {
			method: "GET",
			headers: {
				Authorization: this.gitHubAuthToken,
				"User-Agent": this.gitHubUserName,
			},
		};

		const response = await this.fetchWithRetry(uri, opts);
		Log.trace("GitHubAction::listWebhooks(..) - success; took: " + Util.took(start));
		return response.json();
	}

	public async addWebhook(repoName: string, webhookEndpoint: string): Promise<boolean> {
		Log.info("GitHubAction::addWebhook( " + repoName + ", " + webhookEndpoint + " ) - start");

		let secret = Config.getInstance().getProp(ConfigKey.autotestSecret);
		secret = crypto.createHash("sha256").update(secret, "utf8").digest("hex"); // webhook w/ sha256
		// NOTE: do not log the secret; the hash is not a redaction, it is the value sent to
		// GitHub and used to sign webhook payloads. Uncomment only for local debugging.
		// Log.info("GitHubAction::addWebhook( .. ) - secret: " + secret);
		const start = Date.now();

		// https://developer.github.com/webhooks/creating/
		// https://developer.github.com/v3/repos/hooks/#create-a-hook
		// POST /repos/:owner/:repo/hooks
		const uri = this.apiPath + "/repos/" + this.org + "/" + repoName + "/hooks";
		const opts: RequestInit = {
			method: "POST",
			headers: {
				Authorization: this.gitHubAuthToken,
				"User-Agent": this.gitHubUserName,
			},
			body: JSON.stringify({
				name: "web",
				active: true,
				events: ["commit_comment", "push", "issue_comment"],
				config: {
					url: webhookEndpoint,
					secret: secret,
					content_type: "json",
				},
			}),
		};

		const response = await this.fetchWithRetry(uri, opts);
		if (response.ok === false) {
			// fetch does not reject on 4xx/5xx, so the status must be checked explicitly
			const respBody = await response.text();
			Log.error("GitHubAction::addWebhook( " + repoName + " ) - failed; status: " + response.status + "; response: " + respBody);
			GitHubActions.throwIfFatal(response.status, respBody, "addWebhook( " + repoName + " )");
			return false;
		}

		Log.info("GitHubAction::addWebhook(..) - success; took: " + Util.took(start));
		return true;
	}

	public async updateWebhook(repoName: string, webhookEndpoint: string): Promise<boolean> {
		Log.info("GitHubAction::updateWebhook( " + repoName + ", " + webhookEndpoint + " ) - start");

		const existingWebhooks = await this.listWebhooks(repoName);
		if (existingWebhooks.length === 1) {
			const hookId = (existingWebhooks[0] as any).id;

			let secret = Config.getInstance().getProp(ConfigKey.autotestSecret);
			secret = crypto.createHash("sha256").update(secret, "utf8").digest("hex"); // webhook w/ sha256
			// NOTE: do not log the secret; the hash is not a redaction, it is the value sent to
			// GitHub and used to sign webhook payloads. Uncomment only for local debugging.
			// Log.info("GitHubAction::updateWebhook( .. ) - secret: " + secret);
			const start = Date.now();

			// https://developer.github.com/webhooks/creating/
			// https://developer.github.com/v3/repos/hooks/#edit-a-hook
			// PATCH /repos/:owner/:repo/hooks/:hook_id
			const uri = this.apiPath + "/repos/" + this.org + "/" + repoName + "/hooks/" + hookId;
			const opts: RequestInit = {
				method: "PATCH",
				headers: {
					Authorization: this.gitHubAuthToken,
					"User-Agent": this.gitHubUserName,
				},
				body: JSON.stringify({
					name: "web",
					active: true,
					events: ["commit_comment", "push", "issue_comment"],
					config: {
						url: webhookEndpoint,
						secret: secret,
						content_type: "json",
					},
				}),
			};

			await this.fetchWithRetry(uri, opts);
			Log.info("GitHubAction::updateWebhook(..) - success; took: " + Util.took(start));
			return true;
		} else {
			Log.error(
				"GitHubAction::updateWebhook( " +
					repoName +
					", " +
					webhookEndpoint +
					" ) - Invalid number of existing webhooks: " +
					JSON.stringify(existingWebhooks)
			);
		}
		return false;
	}

	/**
	 * Creates a team for a groupName (e.g., cpsc310_team1).
	 *
	 * Returns a team tuple.
	 *
	 * @param teamName
	 * @param permission "admin", "pull", "push" // admin for staff, push for students
	 * @returns {Promise<GitTeamTuple>} team tuple
	 */
	public async createTeam(teamName: string, permission: string): Promise<GitTeamTuple> {
		Log.info("GitHubAction::teamCreate( " + this.org + ", " + teamName + ", " + permission + ", ... ) - start");
		if (permission !== "push" && permission !== "pull" && permission !== "admin") {
			throw new Error("GitHubAction::teamCreate(..) - invalid permission: " + permission);
		}

		const start = Date.now();
		try {
			await GitHubActions.checkDatabase(null, teamName);

			const team = await this.getTeamByName(teamName); // be conservative, do not use TeamController on purpose
			if (team !== null) {
				Log.info("GitHubAction::teamCreate( " + teamName + ", ... ) - already exists; returning");
				return { teamName: teamName, githubTeamNumber: team.githubTeamNumber };
			} else {
				Log.info("GitHubAction::teamCreate( " + teamName + ", ... ) - does not exist; creating");
				const uri = this.apiPath + "/orgs/" + this.org + "/teams";
				const options: RequestInit = {
					method: "POST",
					headers: {
						Authorization: this.gitHubAuthToken,
						"User-Agent": this.gitHubUserName,
						Accept: "application/json",
					},
					body: JSON.stringify({
						name: teamName,
						permission: permission,
					}),
				};
				const response = await this.fetchWithRetry(uri, options);
				const body = await response.json();
				Log.info("GitHubAction::teamCreate(..) - success; new: " + body.id + "; took: " + Util.took(start));

				// remove default token provider/maintainer from team
				await this.removeMembersFromTeam(teamName, [Config.getInstance().getProp(ConfigKey.githubBotName)]);

				// TODO: why is the team not reflected to the DB here (with status UNLINKED) like in createRepo?

				return { teamName: teamName, githubTeamNumber: body.id };
			}
		} catch (err) {
			// explicitly log this failure
			Log.error("GitHubAction::teamCreate(..) - ERROR: " + err);
			throw err;
		}
	}

	/**
	 * Add a set of GitHub members (their usernames) to a given team.
	 *
	 * @param teamName
	 * @param members GitHub usernames to add to the team
	 * @returns {Promise<GitTeamTuple>}
	 */
	public async addMembersToTeam(teamName: string, members: string[]): Promise<GitTeamTuple> {
		Log.info(
			"GitHubAction::addMembersToTeam( " + teamName + ", ..) - start; teamName: " + teamName + "; members: " + JSON.stringify(members)
		);
		const start = Date.now();

		// NOTE: this used to resolve a team _number_ through TeamController so it could call the
		// deprecated /teams/{id}/memberships/{user} endpoint. That was fragile in two ways: the
		// number had to be looked up (and TeamController builds its own GitHubActions, which is a
		// mock outside CI), and a bad number produced 404s that were silently discarded. The
		// org/team-slug endpoint needs no number at all.
		const team = await this.getTeamByName(teamName);
		const teamNumber = team !== null ? team.githubTeamNumber : -1;

		// sanity check (members should be githubIds, not other ids)
		// NOTE: warn rather than throw. Not every legitimate team member is a Person in the
		// datastore (e.g., the bot, or the live GitHub accounts GitHubActionSpec operates on),
		// so this cannot be a hard assertion; it is here to surface id/githubId mixups.
		for (const member of members) {
			const person = await this.dc.getGitHubPerson(member);
			if (person === null) {
				Log.warn(
					"GitHubAction::addMembersToTeam( .. ) - githubId: " + member + " is unknown; is this actually an id instead of a githubId?"
				);
			}
		}

		const promises: Array<Promise<{ member: string; ok: boolean; status: number; body: string }>> = [];
		for (const member of members) {
			Log.info("GitHubAction::addMembersToTeam(..) - adding member: " + member);

			// PUT /orgs/{org}/teams/{team_slug}/memberships/{username}
			const uri = this.apiPath + "/orgs/" + this.org + "/teams/" + teamName + "/memberships/" + member;
			Log.trace("GitHubAction::addMembersToTeam(..) - uri: " + uri);
			const opts: RequestInit = {
				method: "PUT",
				headers: {
					Authorization: this.gitHubAuthToken,
					"User-Agent": this.gitHubUserName,
					Accept: "application/vnd.github+json",
					"X-GitHub-Api-Version": "2022-11-28",
				},
				body: JSON.stringify({ role: "member" }),
			};
			promises.push(
				fetch(uri, opts).then(async (response) => {
					const text = response.ok === false ? await response.text() : "";
					return { member: member, ok: response.ok, status: response.status, body: text };
				})
			);
		}

		const results = await Promise.all(promises);

		// NOTE: these responses used to be discarded, so a member that was never added looked
		// exactly like success. Fail loudly instead: a team missing its members is not usable.
		const failures = results.filter((r) => r.ok === false);
		if (failures.length > 0) {
			const msg =
				"GitHubAction::addMembersToTeam( " +
				teamName +
				" ) - failed to add " +
				failures.length +
				" of " +
				members.length +
				" member(s): " +
				failures.map((f) => f.member + " (" + f.status + ")").join(", ");
			Log.error(msg + "; first response: " + failures[0].body.substring(0, 200));
			throw new Error(msg);
		}

		Log.info("GitHubAction::addMembersToTeam(..) - success; # members: " + members.length + "; took: " + Util.took(start));

		return { teamName: teamName, githubTeamNumber: teamNumber };
	}

	/**
	 * Remove a set of GitHub members (their usernames) from a given team.
	 *
	 * @param teamName
	 * @param members GitHub usernames to remove from the team
	 * @returns {Promise<GitTeamTuple>}
	 */
	public async removeMembersFromTeam(teamName: string, members: string[]): Promise<GitTeamTuple> {
		Log.info(
			"GitHubAction::removeMembersFromTeam( " + teamName + ", ..) - start; teamName: " + teamName + "; members: " + JSON.stringify(members)
		);
		const start = Date.now();

		// see addMembersToTeam: org/team-slug endpoint, no team number lookup required
		const team = await this.getTeamByName(teamName);
		const teamNumber = team !== null ? team.githubTeamNumber : -1;

		// sanity check (members should be githubIds, not other ids)
		// NOTE: the bot is exempt; createTeam removes it from every new team, but it is
		// a GitHub account rather than a Person so it is legitimately not in the datastore
		const botName = Config.getInstance().getProp(ConfigKey.githubBotName);
		for (const member of members) {
			if (member === botName) {
				continue;
			}
			const person = await this.dc.getGitHubPerson(member);
			if (person === null) {
				Log.warn(
					"GitHubAction::removeMembersFromTeam( .. ) - githubId: " + member + " is unknown; is this actually an id instead of a githubId?"
				);
			}
		}

		const promises: Array<Promise<{ member: string; ok: boolean; status: number }>> = [];
		for (const member of members) {
			Log.info("GitHubAction::removeMembersFromTeam(..) - removing member: " + member);

			// DELETE /orgs/{org}/teams/{team_slug}/memberships/{username}
			const uri = this.apiPath + "/orgs/" + this.org + "/teams/" + teamName + "/memberships/" + member;
			Log.trace("GitHubAction::removeMembersFromTeam(..) - uri: " + uri);
			const opts: RequestInit = {
				method: "DELETE",
				headers: {
					Authorization: this.gitHubAuthToken,
					"User-Agent": this.gitHubUserName,
					Accept: "application/vnd.github+json",
					"X-GitHub-Api-Version": "2022-11-28",
				},
			};
			promises.push(fetch(uri, opts).then((response) => ({ member: member, ok: response.ok, status: response.status })));
		}

		const results = await Promise.all(promises);

		// NOTE: unlike adding, a failed removal is warned about rather than thrown: removing
		// someone who is not on the team is harmless, and createTeam always tries to remove the
		// bot whether or not it ended up as a member.
		const failures = results.filter((r) => r.ok === false);
		if (failures.length > 0) {
			Log.warn(
				"GitHubAction::removeMembersFromTeam( " +
					teamName +
					" ) - could not remove: " +
					failures.map((f) => f.member + " (" + f.status + ")").join(", ")
			);
		}

		Log.info("GitHubAction::removeMembersFromTeam(..) - done; took: " + Util.took(start));

		return { teamName: teamName, githubTeamNumber: teamNumber };
	}

	/**
	 * NOTE: needs the team teamId (number), not the team name (string)!
	 *
	 * @param {string} teamName
	 * @param repoName
	 * @param permission ("pull", "push", "admin")
	 * @returns {Promise<GitTeamTuple>}
	 */
	public async addTeamToRepo(teamName: string, repoName: string, permission: string): Promise<GitTeamTuple> {
		Log.trace("GitHubAction::addTeamToRepo( " + teamName + ", " + repoName + " ) - start");
		if (permission !== "push" && permission !== "pull" && permission !== "admin") {
			throw new Error("GitHubAction::addTeamToRepo(..) - invalid permission: " + permission);
		}

		const start = Date.now();
		try {
			const team = await this.getTeamByName(teamName);
			if (team === null) {
				throw new Error("GitHubAction::addTeamToRepo(..) - team does not exist: " + teamName);
			}

			// confirmAbsence: this throws on a false negative, and a transient 404 here is what
			// broke CI builds 4281 and 4314 against a repo that demonstrably existed
			const repoExists = await this.repoExists(repoName, true);
			if (repoExists === false) {
				throw new Error("GitHubAction::addTeamToRepo(..) - repo does not exist: " + repoName);
			}

			// with teamId:
			// PUT /teams/:team_id/repos/:owner/:repo (OLD)
			// const uri = this.apiPath + "/teams/" + teamId + "/repos/" + this.org + "/" + repoName;

			// with teamName: DOES NOT WORK in v3
			// PUT /orgs/:org/teams/:team_slug/repos/:owner/:repo (NEW)
			// const teamName = await this.getTeam(teamId);
			const uri = this.apiPath + "/orgs/" + this.org + "/teams/" + teamName + "/repos/" + this.org + "/" + repoName;
			Log.trace("GitHubAction::addTeamToRepo(..) - uri: " + uri);
			const options: RequestInit = {
				method: "PUT",
				headers: {
					Authorization: this.gitHubAuthToken,
					"User-Agent": this.gitHubUserName,
					// "Accept": "application/json"
					Accept: "application/vnd.github+json",
				},
				body: JSON.stringify({
					permission: permission,
				}),
			};

			const response = await this.fetchWithRetry(uri, options);
			if (!response.ok) {
				GitHubActions.throwIfFatal(response.status, await response.text(), "addTeamToRepo( " + teamName + ", " + repoName + " )");
				throw new Error(response.statusText);
			}

			Log.info("GitHubAction::addTeamToRepo(..) - success; team: " + teamName + "; repo: " + repoName + "; took: " + Util.took(start));

			// const teamId = await this.getTeamNumber(teamName);
			return { githubTeamNumber: team.githubTeamNumber, teamName: "NOTSETHERE" }; // TODO: why NOTSETHERE?
		} catch (err) {
			Log.error("GitHubAction::addTeamToRepo(..) - ERROR: " + err);
			throw err;
		}
	}

	/**
	 * Removes a team from a repository. The inverse of addTeamToRepo.
	 *
	 * NOTE: for a private repository this revokes the team's access outright; it does not downgrade
	 * it to read-only. Making a repo readable-but-not-writable would mean re-adding the team with
	 * "pull" instead, which is a different operation from un-releasing.
	 *
	 * @param {string} teamName
	 * @param {string} repoName
	 * @returns {Promise<boolean>}
	 */
	public async removeTeamFromRepo(teamName: string, repoName: string): Promise<boolean> {
		Log.trace("GitHubAction::removeTeamFromRepo( " + teamName + ", " + repoName + " ) - start");
		const start = Date.now();

		try {
			const team = await this.getTeamByName(teamName);
			if (team === null) {
				// nothing on GitHub to detach; the caller's records are ahead of the org
				Log.warn("GitHubAction::removeTeamFromRepo(..) - team does not exist: " + teamName);
				return false;
			}

			// DELETE /orgs/:org/teams/:team_slug/repos/:owner/:repo
			const uri = this.apiPath + "/orgs/" + this.org + "/teams/" + teamName + "/repos/" + this.org + "/" + repoName;
			Log.trace("GitHubAction::removeTeamFromRepo(..) - uri: " + uri);
			const options: RequestInit = {
				method: "DELETE",
				headers: {
					Authorization: this.gitHubAuthToken,
					"User-Agent": this.gitHubUserName,
					Accept: "application/vnd.github+json",
				},
			};

			const response = await this.fetchWithRetry(uri, options);
			if (!response.ok) {
				GitHubActions.throwIfFatal(response.status, await response.text(), "removeTeamFromRepo( " + teamName + ", " + repoName + " )");
				throw new Error(response.statusText);
			}

			Log.info("GitHubAction::removeTeamFromRepo(..) - success; team: " + teamName + "; repo: " + repoName + "; took: " + Util.took(start));
			return true;
		} catch (err) {
			Log.error("GitHubAction::removeTeamFromRepo(..) - ERROR: " + err);
			throw err;
		}
	}

	/**
	 * Gets the internal number for a team.
	 *
	 * Returns -1 if the team does not exist.
	 *
	 * NOTE: most clients will want to use TeamController::getTeamNumber instead.
	 *
	 * @param {string} teamName
	 * @returns {Promise<number>}
	 */
	public async getTeamNumber(teamName: string): Promise<number> {
		Log.info("GitHubAction::getTeamNumber( " + teamName + " ) - start");
		const start = Date.now();
		try {
			// NOTE: this cannot use TeamController::getTeamNumber because that causes an infinite loop
			const team = await this.getTeamByName(teamName);
			let teamId = -1;
			if (team !== null) {
				teamId = team.githubTeamNumber;
			}

			if (teamId <= 0) {
				Log.info("GitHubAction::getTeamNumber(..) - WARN: Could not find team: " + teamName + "; took: " + Util.took(start));
				return -1;
			} else {
				Log.info("GitHubAction::getTeamNumber(..) - Found team: " + teamName + "; teamId: " + teamId + "; took: " + Util.took(start));
				return teamId;
			}
		} catch (err) {
			Log.warn("GitHubAction::getTeamNumber(..) - could not match team: " + teamName + "; ERROR: " + err);
			return -1;
		}
	}

	/**
	 * Gets the list of users on a team.
	 *
	 * Returns [] if the team does not exist or nobody is on the team.
	 *
	 * @param {string} teamName
	 * @returns {Promise<string[]>}
	 */
	public async getTeamMembers(teamName: string): Promise<string[]> {
		Log.trace("GitHubAction::getTeamMembers( " + teamName + " ) - start");

		if (teamName === null) {
			throw new Error("GitHubAction::getTeamMembers( null ) - null team requested");
		}

		const start = Date.now();
		try {
			// /orgs/{org}/teams/{team_slug}/members
			const uri = this.apiPath + "/orgs/" + this.org + "/teams/" + teamName + "/members";
			const options: RequestInit = {
				method: "GET",
				headers: {
					Authorization: this.gitHubAuthToken,
					"User-Agent": this.gitHubUserName,
					Accept: "application/vnd.github+json",
				},
			};

			const teamMembersRaw: any = await this.handlePagination(uri, options);
			const ids: string[] = [];
			for (const teamMember of teamMembersRaw) {
				ids.push(teamMember.login);
			}

			Log.info("GitHubAction::getTeamMembers( " + teamName + " ) - done; # results: " + ids.length + "; took: " + Util.took(start));

			return ids;
		} catch (err) {
			// err.message, not JSON.stringify(err): an Error stringifies to "{}", which is what this
			// used to log, so a failed fetch was indistinguishable from an empty team
			Log.warn(
				"GitHubAction::getTeamMembers( " + teamName + " ) - ERROR: " + (err?.message ?? String(err)) + "; answering with an empty list"
			);
			// just return empty [] rather than failing
			return [];
		}
	}

	/**
	 * Gets the team associated with the team name.
	 *
	 * Returns null if the team does not exist.
	 *
	 * @param {string} teamName
	 * @returns {Promise<number>}
	 */
	public async getTeamByName(teamName: string): Promise<GitTeamTuple | null> {
		if (teamName === null) {
			throw new Error("GitHubAction::getTeamByName( null ) - null team requested");
		}

		const start = Date.now();
		// /orgs/{org}/teams/{team_slug}
		const uri = this.apiPath + "/orgs/" + this.org + "/teams/" + teamName;
		const options: RequestInit = {
			method: "GET",
			headers: {
				Authorization: this.gitHubAuthToken,
				"User-Agent": this.gitHubUserName,
				Accept: "application/json",
			},
		};

		const response = await this.fetchWithRetry(uri, options);

		if (response.status === 404) {
			Log.warn("GitHubAction::getTeam( " + teamName + " ) - team does not exist; status: " + response.status);
			return null;
		}

		const body = await response.json();
		const ret = { githubTeamNumber: body.id, teamName: body.name };
		Log.info("GitHubAction::getTeam( " + teamName + " ) - found: " + JSON.stringify(ret) + "; took: " + Util.took(start));
		return ret;
	}

	/**
	 * Gets the team associated with the team number.
	 *
	 * Returns null if the team does not exist.
	 *
	 * @param {string} teamNumber
	 * @returns {Promise<number>}
	 */
	public async getTeam(teamNumber: number): Promise<GitTeamTuple | null> {
		Log.info("GitHubAction::getTeam( " + teamNumber + " ) - start");

		if (teamNumber === null) {
			throw new Error("GitHubAction::getTeam( null ) - null team requested");
		}

		const start = Date.now();
		const uri = this.apiPath + "/teams/" + teamNumber;
		const options: RequestInit = {
			method: "GET",
			headers: {
				Authorization: this.gitHubAuthToken,
				"User-Agent": this.gitHubUserName,
				Accept: "application/json",
			},
		};

		const response = await this.fetchWithRetry(uri, options);

		if (response.status === 404) {
			Log.warn("GitHubAction::getTeam( " + teamNumber + " ) - ERROR: Github Team " + response.status);
			return null;
		}

		const body = await response.json();
		const ret = { githubTeamNumber: body.id, teamName: body.name };
		Log.info("GitHubAction::getTeam( " + teamNumber + " ) - found: " + JSON.stringify(ret) + "; took: " + Util.took(start));
		return ret;
	}

	public async isOnAdminTeam(userName: string): Promise<boolean> {
		const isAdmin = await this.isOnTeam(TeamController.ADMIN_NAME, userName);
		Log.trace("GitHubAction::isOnAdminTeam( " + userName + " ) - result: " + isAdmin);
		return isAdmin;
	}

	public async isOnStaffTeam(userName: string): Promise<boolean> {
		const isStaff = await this.isOnTeam(TeamController.STAFF_NAME, userName);
		Log.trace("GitHubAction::isOnStaffTeam( " + userName + " ) - result: " + isStaff);
		return isStaff;
	}

	public async isOnTeam(teamName: string, userName: string): Promise<boolean> {
		const gh = this;
		const start = Date.now();

		if (teamName !== TeamController.STAFF_NAME && teamName !== TeamController.ADMIN_NAME) {
			// sanity-check non admin/staff teams
			await GitHubActions.checkDatabase(null, teamName);
		}

		const teamMembers = await gh.getTeamMembers(teamName);
		for (const member of teamMembers) {
			if (member === userName) {
				Log.info("GitHubAction::isOnTeam( " + userName + " ) - IS on team: " + teamName + "; took: " + Util.took(start));
				return true;
			}
		}

		// only info by default if you are _on_ a team
		Log.trace("GitHubAction::isOnTeam( " + userName + " ) - is NOT on team: " + teamName + "; took: " + Util.took(start));
		return false;
	}

	public async listRepoBranches(repoId: string): Promise<string[]> {
		const repoExists = await this.repoExists(repoId); // ensure the repo exists
		if (repoExists === false) {
			Log.error("GitHubAction::listRepoBranches( " + repoId + " ) - failed; repo does not exist");
			return null;
		}

		return this.listRepoBranchesUnchecked(repoId);
	}

	/**
	 * listRepoBranches without the repoExists round trip; for callers that have already
	 * established the repo exists (e.g. deleteBranches, which checks once up front).
	 *
	 * @param repoId
	 * @returns {Promise<string[]>} null if the branches could not be listed
	 */
	private async listRepoBranchesUnchecked(repoId: string): Promise<string[]> {
		const start = Date.now();

		// get branches
		// GET /repos/{owner}/{repo}/branches
		const listUri = this.apiPath + "/repos/" + this.org + "/" + repoId + "/branches";
		Log.info("GitHubAction::listRepoBranches(..) - list branch uri: " + listUri);
		const listOptions: RequestInit = {
			method: "GET",
			headers: {
				Authorization: this.gitHubAuthToken,
				"User-Agent": this.gitHubUserName,
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
			},
		};

		const listResp = await this.fetchWithRetry(listUri, listOptions);
		Log.trace("GitHubAction::listRepoBranches(..) - list response code: " + listResp.status); // 201 success
		const listRespBody = await listResp.json();

		if (listResp.status !== 200) {
			Log.warn("GitHubAction::listRepoBranches(..) - failed to list branches for repo; response: " + JSON.stringify(listRespBody));
			return null;
		}

		Log.trace("GitHubAction::listRepoBranches(..) - branch list: " + JSON.stringify(listRespBody));

		const branches: string[] = [];
		for (const githubBranch of listRespBody) {
			branches.push(githubBranch.name);
		}
		Log.trace("GitHubAction::listRepoBranches(..) - branches: " + JSON.stringify(branches) + "; took: " + Util.took(start));
		return branches;
	}

	/**
	 * NOTE: This method will delete all branches EXCEPT those in the branchesToKeep list.
	 *
	 * The repo default branch is _always_ retained, whether or not it is in branchesToKeep:
	 * GitHub refuses to delete it, so attempting to would only guarantee a false return.
	 *
	 * @param repoId
	 * @param branchesToKeep
	 */
	public async deleteBranches(repoId: string, branchesToKeep: string[], attemptsRemaining: number = 5): Promise<boolean> {
		const start = Date.now();

		const repoExists = await this.repoExists(repoId); // ensure the repo exists
		if (repoExists === false) {
			Log.error("GitHubAction::deleteBranches(..) - failed; repo does not exist");
			return false;
		}

		// NOTE: unchecked variants below; repoExists was already confirmed above
		const allBranches = await this.listRepoBranchesUnchecked(repoId);
		if (allBranches === null) {
			Log.error("GitHubAction::deleteBranches(..) - failed; could not list branches for repo: " + repoId);
			return false;
		}

		// GitHub will not delete a repo default branch, so it must be retained; if it cannot be
		// determined we carry on without the extra protection rather than failing the whole call
		const defaultBranch = await this.getDefaultBranch(repoId);
		const branchesToRetain = branchesToKeep.slice();
		if (defaultBranch === null) {
			Log.warn("GitHubAction::deleteBranches(..) - could not determine default branch for repo: " + repoId);
		} else if (branchesToRetain.indexOf(defaultBranch) < 0) {
			Log.warn("GitHubAction::deleteBranches(..) - retaining default branch (not requested): " + defaultBranch);
			branchesToRetain.push(defaultBranch);
		}

		// NOTE: two different lists on purpose. branchesToKeepThatExist validates the _caller_ named
		// a real branch (so deleteBranches(repo, []) is still rejected below), while branchesToRetain
		// decides what actually survives (the default branch survives whether it was asked for or not).
		const branchesToKeepThatExist: string[] = [];
		const branchesToDelete: string[] = [];
		for (const githubBranch of allBranches) {
			if (branchesToKeep.indexOf(githubBranch) >= 0) {
				branchesToKeepThatExist.push(githubBranch);
			}
			if (branchesToRetain.indexOf(githubBranch) < 0) {
				branchesToDelete.push(githubBranch);
			}
		}

		Log.info("GitHubAction::deleteBranches(..) - branches to delete: " + JSON.stringify(branchesToDelete));

		// make sure there will be at least one branch left on the repo
		// requires a real branchToKeep or that all of the existing branches are not in branchesToKeep
		if (branchesToKeepThatExist.length < 1) {
			Log.error("GitHubAction::deleteBranches(..) - none of the branchesToKeep actually exist (one must remain)");
			return false;
		}

		// delete branches we do not want
		let deleteSucceeded = true;
		for (const branch of branchesToDelete) {
			const branchDeleted = await this.deleteBranchUnchecked(repoId, branch);
			deleteSucceeded = deleteSucceeded && branchDeleted; // must not short-circuit the deletion
		}

		// This is an unsatisfying check. But GitHub Enterprise often returns repo provisioning
		// before it is actually complete. This means that all of the branches may not be found
		// at the time this method runs the first time. Hopefully after some deletions enough time
		// has passed that this will work correctly. An alternative would have been to put a wait
		// into the repo provisioning workflow, but the whole reason to change to templates was for
		// performance. Hopefully this is good enough.

		Log.info("GitHubAction::deleteBranches(..) - verifying remaining branches");
		const branchesAfter = await this.listRepoBranchesUnchecked(repoId);
		if (branchesAfter !== null && branchesAfter.length > branchesToRetain.length) {
			// retry, but bounded: a branch that cannot be deleted (e.g., protected) would
			// otherwise recurse forever
			if (attemptsRemaining > 0) {
				Log.info("GitHubAction::deleteBranches(..) - branches still remain; retry removal (" + attemptsRemaining + " left)");
				deleteSucceeded = await this.deleteBranches(repoId, branchesToKeep, attemptsRemaining - 1);
			} else {
				Log.error("GitHubAction::deleteBranches(..) - branches still remain; giving up (retries exhausted)");
				deleteSucceeded = false;
			}
		} else {
			Log.info("GitHubAction::deleteBranches(..) - extra branches not found");
		}

		Log.info("GitHubAction::deleteBranches(..) - done; success: " + deleteSucceeded + "; took: " + Util.took(start));
		return deleteSucceeded;
	}

	/**
	 * NOTE: If a repo has a branch, it will be deleted.
	 *
	 * @param repoId
	 * @param branchToDelete
	 * @returns {Promise<boolean>} true if the branch was deleted, false otherwise; throws error if something bad happened.
	 */
	public async deleteBranch(repoId: string, branchToDelete: string): Promise<boolean> {
		const repoExists = await this.repoExists(repoId); // ensure the repo exists
		if (repoExists === false) {
			Log.error("GitHubAction::deleteBranch(..) - failed; repo does not exist");
			return false;
		}

		return this.deleteBranchUnchecked(repoId, branchToDelete);
	}

	/**
	 * deleteBranch without the repoExists round trip; for callers that have already
	 * established the repo exists (e.g. deleteBranches, which checks once up front).
	 *
	 * @param repoId
	 * @param branchToDelete
	 * @returns {Promise<boolean>}
	 */
	private async deleteBranchUnchecked(repoId: string, branchToDelete: string): Promise<boolean> {
		const start = Date.now();

		Log.info("GitHubAction::deleteBranch( " + repoId + ", " + branchToDelete + " ) - start");

		// DELETE /repos/{owner}/{repo}/git/refs/{ref}
		const delUri = this.apiPath + "/repos/" + this.org + "/" + repoId + "/git/refs/" + "heads/" + branchToDelete;
		Log.info("GitHubAction::deleteBranch(..) - delete branch; uri: " + delUri);

		const delOptions: RequestInit = {
			method: "DELETE",
			headers: {
				Authorization: this.gitHubAuthToken,
				"User-Agent": this.gitHubUserName,
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
			},
		};

		const deleteResp = await this.fetchWithRetry(delUri, delOptions);
		Log.trace("GitHubAction::deleteBranch(..) - delete response code: " + deleteResp.status);

		if (deleteResp.status !== 204) {
			const delRespBody = await deleteResp.json();
			// NOTE: name the branch and the status here; without them a failure is undiagnosable
			// (422 default-branch and 403 protected-branch both just become `false` to the caller)
			Log.warn(
				"GitHubAction::deleteBranch( " +
					repoId +
					", " +
					branchToDelete +
					" ) - failed; status: " +
					deleteResp.status +
					"; response: " +
					JSON.stringify(delRespBody)
			);
			return false;
		} else {
			Log.info(
				"GitHubAction::deleteBranch(..) - successfully deleted branch: " +
					branchToDelete +
					" from repo: " +
					repoId +
					"; took: " +
					Util.took(start)
			);
			return true;
		}
	}

	public async renameBranch(repoId: string, oldName: string, newName: string): Promise<boolean> {
		Log.info("GitHubAction::renameBranch( " + repoId + ", " + oldName + ", " + newName + " ) - start");

		const repoExists = await this.repoExists(repoId); // ensure the repo exists
		if (repoExists === false) {
			Log.error("GitHubAction::renameBranch(..) - failed; repo does not exist");
			return false;
		}

		const start = Date.now();
		// /repos/{owner}/{repo}/branches/{branch}/rename
		const uri = this.apiPath + "/repos/" + this.org + "/" + repoId + "/branches/" + oldName + "/rename";
		Log.info("GitHubAction::renameBranch(..) - uri: " + uri);
		const options: RequestInit = {
			method: "POST",
			headers: {
				Authorization: this.gitHubAuthToken,
				"User-Agent": this.gitHubUserName,
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
			},
			body: JSON.stringify({
				new_name: newName,
			}),
		};

		const response = await this.fetchWithRetry(uri, options);
		Log.trace("GitHubAction::renameBranch(..) - response code: " + response.status); // 201 success

		if (response.status === 201) {
			Log.info("GitHubAction::renameBranch(..) - success; took: " + Util.took(start));
			return true;
		} else {
			const body = await response.json();
			Log.warn("GitHubAction::renameBranch(..) - failed; response: " + JSON.stringify(body));
			return false;
		}
	}

	public async importRepoFS(importRepo: string, studentRepo: string, seedFilePath?: string): Promise<boolean> {
		Log.info("GitHubAction::importRepoFS( " + importRepo + ", " + studentRepo + " ) - start");

		// if we do not need to do this step, just skip it rather than crashing later on
		if (
			typeof importRepo === "undefined" ||
			typeof studentRepo === "undefined" ||
			importRepo === null ||
			studentRepo === null ||
			importRepo === "" ||
			studentRepo === ""
		) {
			Log.info("GitHubAction::importRepoFS(..) - FS import skipped; missing import or student repo");
			return true;
		}

		const importer = new RepoImporter(importRepo, studentRepo, this.gitHubAuthToken, seedFilePath);
		return importer.import();
	}

	public addGithubAuthToken(url: string): string {
		return addAuthTokenToUrl(url, this.gitHubAuthToken);
	}

	/**
	 * Adds a file with the data given, to the specified repository.
	 * If force is set to true, will overwrite old files
	 * @param {string} repoURL - name of repository
	 * @param {string} fileName - name of file to write
	 * @param {string} fileContent - the content of the file to write to repo
	 * @param {boolean} force - allow for overwriting of old files
	 * @returns {Promise<boolean>} - true if write was successful
	 */
	public async writeFileToRepo(repoURL: string, fileName: string, fileContent: string, force?: boolean): Promise<boolean> {
		Log.info("GithubAction::writeFileToRepo( " + repoURL + " , " + fileName + " , " + force + " ) - start");
		// NOTE: fileContent is omitted above; it can be large and can carry sensitive content.
		// Uncomment only for local debugging.
		// Log.info("GithubAction::writeFileToRepo( " + repoURL + " , " + fileName + "" + " , " + fileContent + " , " + force + " ) - start");
		if (typeof force === "undefined") {
			force = false;
		}
		// TAKEN FROM importFS

		// generate temp path
		const exec = require("child-process-promise").exec;
		const tempDir = await tmp.dir({ dir: "/tmp", unsafeCleanup: true });
		const tempPath = tempDir.path;
		const authedRepo = this.addGithubAuthToken(repoURL);

		// clone repository
		// NOTE: these were function declarations placed after the try block, relying on hoisting,
		// with a `const that = this` because both the declaration and its .then() callback rebind
		// `this`. As arrow functions they close over `this` directly, but they are no longer
		// hoisted, so they have to be defined before the calls below.
		const run = async (command: string, label: string): Promise<void> => {
			const result = await exec(command);
			Log.info("GitHubActions::writeFileToRepo(..)::" + label + "() - done");
			this.reportStdOut(result.stdout, "GitHubActions::writeFileToRepo(..)::" + label + "()");
			this.reportStdErr(result.stderr, "writeFileToRepo(..)::" + label + "()");
		};

		const cloneRepo = async (repoPath: string): Promise<void> => {
			const cloneStart = Date.now();
			Log.info("GitHubActions::writeFileToRepo(..)::cloneRepo() - cloning: " + repoURL);
			await run(`git clone -q ${authedRepo} ${repoPath}`, "cloneRepo");
			Log.info("GitHubActions::writeFileToRepo(..)::cloneRepo() - took: " + Util.took(cloneStart));
		};

		const enterRepoPath = async (): Promise<void> => {
			Log.info("GitHubActions::writeFileToRepo(..)::enterRepoPath() - entering: " + tempPath);
			await run(`cd ${tempPath}`, "enterRepoPath");
		};

		const createNewFileForce = async (): Promise<void> => {
			Log.info("GitHubActions::writeFileToRepo(..)::createNewFileForce() - writing: " + fileName);
			await run(
				`cd ${tempPath} && if [ -f ${fileName} ]; then rm ${fileName};  fi; echo "${fileContent}" >> ${fileName};`,
				"createNewFileForce"
			);
		};

		const createNewFile = async (): Promise<void> => {
			Log.info("GitHubActions::writeFileToRepo(..)::createNewFile() - writing: " + fileName);
			await run(`cd ${tempPath} && if [ ! -f ${fileName} ]; then echo \"${fileContent}\" >> ${fileName};fi`, "createNewFile");
		};

		const addFilesToRepo = async (): Promise<void> => {
			Log.info("GitHubActions::writeFileToRepo(..)::addFilesToRepo() - start");
			await run(`cd ${tempPath} && git add ${fileName}`, "addFilesToRepo");
		};

		const commitFilesToRepo = async (): Promise<void> => {
			Log.info("GitHubActions::writeFileToRepo(..)::commitFilesToRepo() - start");
			await run(`cd ${tempPath} && git commit -q -m "Update ${fileName}"`, "commitFilesToRepo");
		};

		const pushToRepo = async (): Promise<void> => {
			Log.info("GitHubActions::writeFileToRepo(..)::pushToRepo() - start");
			await run(`cd ${tempPath} && git push -q`, "pushToNewRepo");
		};

		try {
			await cloneRepo(tempPath);
			await enterRepoPath();
			if (force) {
				await createNewFileForce();
			} else {
				await createNewFile();
			}
			await addFilesToRepo();
			try {
				await commitFilesToRepo();
			} catch (_err) {
				Log.warn("GithubActions::writeFileToRepo(..) - No file differences; " + "Did not write file to repo");
				// this only fails when the files have not changed,
				return true; // we technically "wrote" the file still
			}
			await pushToRepo();
		} catch (err) {
			// NOTE: redact; the failed git command carries the bot token in its remote URL
			Log.error("GithubActions::writeFileToRepo(..) - Error: " + this.redact(String(err)));
			return false;
		}

		return true;
	}

	/**
	 * Changes permissions for all teams for the given repository
	 * @param {string} repoName
	 * @param {string} permission - one of: "push" "pull"
	 * @returns {Promise<boolean>}
	 */
	public async setRepoPermission(repoName: string, permission: string): Promise<boolean> {
		Log.info("GithubAction::setRepoPermission( " + repoName + ", " + permission + " ) - start");

		try {
			// Check if permission is one of: {push, pull}
			// We do not want to be able to grant a team admin access!
			if (permission !== "pull" && permission !== "push") {
				const msg = "GitHubAction::setRepoPermission(..) - ERROR, Invalid permission: " + permission;
				Log.error(msg);
				throw new Error(msg);
			}

			// Make sure the repo exists
			const repoExists = await this.repoExists(repoName);
			if (repoExists) {
				Log.info("GitHubAction::setRepoPermission(..) - repo exists");
				Log.info("GitHubAction::setRepoPermission(..) - getting teams associated with repo");
				const teamsUri = this.apiPath + "/repos/" + this.org + "/" + repoName + "/teams";
				Log.trace("GitHubAction::setRepoPermission(..) - URI: " + teamsUri);
				const teamOptions: RequestInit = {
					method: "GET",
					headers: {
						Authorization: this.gitHubAuthToken,
						"User-Agent": this.gitHubUserName,
						Accept: "application/json",
					},
				};

				// Change each team"s permission
				const response = await this.fetchWithRetry(teamsUri, teamOptions); // .then(function(responseData: any) {
				const body = await response.json();
				Log.info("GitHubAction::setRepoPermission(..) - setting permission for teams on repo");
				for (const team of body) {
					// Do not change teams that have admin permission
					if (team.permission !== "admin") {
						Log.info("GitHubAction::setRepoPermission(..) - set team: " + team.name + " to " + permission);
						const permissionUri = this.apiPath + "/teams/" + team.id + "/repos/" + this.org + "/" + repoName;
						Log.trace("GitHubAction::setRepoPermission(..) - URI: " + permissionUri);
						const permissionOptions: RequestInit = {
							method: "PUT",
							headers: {
								Authorization: this.gitHubAuthToken,
								"User-Agent": this.gitHubUserName,
								Accept: "application/json",
							},
							body: JSON.stringify({
								permission: permission,
							}),
						};

						await this.fetchWithRetry(permissionUri, permissionOptions); // TODO: evaluate statusCode from this call
						Log.info("GitHubAction::setRepoPermission(..) - changed team: " + team.id + " permissions");
					}
				}
				return true;
			} else {
				Log.info("GitHubAction::setRepoPermission(..) - repo does not exist; unable to revoke push");
				return false;
			}
		} catch (err) {
			// If we get an error; something went wrong
			Log.error("GitHubAction::setRepoPermission(..) - ERROR: " + err.message);
			throw err;
		}
	}

	/**
	 * Adds a single branch protection rule to a repo
	 * @param repoId
	 * @param rule
	 */
	public async addBranchProtectionRule(repoId: string, rule: BranchRule): Promise<boolean> {
		// TODO this code has no unit tests
		Log.info("GitHubAction::addBranchProtectionRule(..) - start; repo:", repoId, "; branch:", rule.name);
		const start = Date.now();
		try {
			const uri = `${this.apiPath}/repos/${this.org}/${repoId}/branches/${rule.name}/protection`;
			const body = JSON.stringify({
				required_status_checks: null,
				enforce_admins: null,
				required_pull_request_reviews: {
					dismissal_restrictions: {},
					dismiss_stale_reviews: true,
					require_code_owner_reviews: false,
					required_approving_review_count: rule.reviews,
				},
				restrictions: null,
			});
			const options: RequestInit = {
				method: "PUT",
				headers: {
					Authorization: this.gitHubAuthToken,
					"User-Agent": this.gitHubUserName,
					// TODO this API is being used in a beta state. Get off the beta!
					// https://developer.github.com/enterprise/2.19/v3/repos/branches/#update-branch-protection
					Accept: "application/vnd.github.luke-cage-preview+json",
				},
				body,
			};
			const response = await this.fetchWithRetry(uri, options);
			if (response.ok === false) {
				// fetch does not reject on 4xx/5xx, so the status must be checked explicitly
				const respBody = await response.text();
				Log.warn(
					"GitHubAction::addBranchProtectionRule(",
					repoId,
					",",
					rule.name,
					") - failed; status:",
					response.status,
					"; response:",
					respBody
				);
				return false;
			}
			Log.info("GitHubAction::addBranchProtectionRule(", repoId, ",", rule.name, ") - Success! took: ", Util.took(start));
			return true;
		} catch (err) {
			Log.warn("GitHubAction::addBranchProtectionRule(", repoId, ",", rule.name, ") - ERROR:", err.message);
		}
		return false;
	}

	/**
	 * Creates a new issue on the specified repo.
	 *
	 * @param repoId
	 * @param issue
	 * @returns the issue's html_url, or null if it was not created
	 */
	public async makeIssue(repoId: string, issue: Issue): Promise<string | null> {
		Log.info("GitHubAction::makeIssue(..) - start; repo:", repoId, "; issue:", issue.title);
		const start = Date.now();
		try {
			const uri = `${this.apiPath}/repos/${this.org}/${repoId}/issues`;
			const payload: { title: string; body: string; assignees?: string[]; labels?: string[] } = {
				title: issue.title,
				body: issue.body,
			};
			if (Array.isArray(issue.assignees) && issue.assignees.length > 0) {
				payload.assignees = issue.assignees;
			}
			if (Array.isArray(issue.labels) && issue.labels.length > 0) {
				payload.labels = issue.labels;
			}
			const body = JSON.stringify(payload);
			const options: RequestInit = {
				method: "POST",
				headers: {
					Authorization: this.gitHubAuthToken,
					"User-Agent": this.gitHubUserName,
					Accept: "application/json",
				},
				body,
			};
			const response = await this.fetchWithRetry(uri, options);
			if (response.ok === false) {
				// fetch does not reject on 4xx/5xx, so the status must be checked explicitly
				const respBody = await response.text();
				Log.warn("GitHubAction::makeIssue(", repoId, ",", issue.title, ") - failed; status:", response.status, "; response:", respBody);
				return null;
			}
			const created: any = await response.json();
			const url: string = typeof created?.html_url === "string" ? created.html_url : "";
			Log.info("GitHubAction::makeIssue(", repoId, ",", issue.title, ") - Success! url:", url, "; took: ", Util.took(start));
			return url;
		} catch (err) {
			Log.warn("GitHubAction::makeIssue(", repoId, ",", issue.title, ") - ERROR:", err.message);
		}
		return null;
	}

	/**
	 * Lists the issues in a repo, open and closed. GitHub returns pull requests from the issues
	 * endpoint too; those are dropped here.
	 *
	 * @param repoId
	 */
	public async listIssues(repoId: string): Promise<GitIssueTuple[]> {
		Log.info("GitHubAction::listIssues( " + repoId + " ) - start");
		const start = Date.now();

		const uri = this.apiPath + "/repos/" + this.org + "/" + repoId + "/issues?state=all&per_page=" + this.pageSize;
		const options: RequestInit = {
			method: "GET",
			headers: {
				Authorization: this.gitHubAuthToken,
				"User-Agent": this.gitHubUserName,
				Accept: "application/json",
			},
		};

		const raw: any[] = await this.handlePagination(uri, options);

		const rows: GitIssueTuple[] = [];
		for (const entry of raw) {
			if (typeof entry.pull_request !== "undefined") {
				continue;
			}
			const labels: string[] = [];
			for (const label of entry.labels ?? []) {
				labels.push(typeof label === "string" ? label : label.name);
			}
			rows.push({ number: entry.number, title: entry.title, state: entry.state, labels: labels, url: entry.html_url });
		}

		Log.info("GitHubAction::listIssues( " + repoId + " ) - done; # issues: " + rows.length + "; took: " + Util.took(start));
		return rows;
	}

	public async simulateWebhookComment(projectName: string, sha: string, message: string): Promise<boolean> {
		try {
			if (typeof projectName === "undefined" || projectName === null) {
				Log.error("GitHubActions::simulateWebhookComment(..)  - url is required");
				return Promise.resolve(false);
			}

			if (typeof sha === "undefined" || sha === null) {
				Log.error("GitHubActions::simulateWebhookComment(..)  - sha is required");
				return Promise.resolve(false);
			}

			if (typeof message === "undefined" || message === null) {
				Log.error("GitHubActions::simulateWebhookComment(..)  - message is required");
				return Promise.resolve(false);
			}

			// find a better short string for logging
			let messageToPrint = message;
			if (messageToPrint.indexOf("\n") > 0) {
				messageToPrint = messageToPrint.substring(0, messageToPrint.indexOf("\n"));
			}
			if (messageToPrint.length > 80) {
				messageToPrint = messageToPrint.substring(0, 80) + "...";
			}

			Log.info(
				"GitHubActions::simulateWebhookComment(..) - Simulating comment to project: " +
					projectName +
					"; sha: " +
					sha +
					"; message: " +
					messageToPrint
			);

			const c = Config.getInstance();
			// const repoUrl = "https://github.ugrad.cs.ubc.ca/CPSC310-2018W-T1/project_r2d2_c3p0";
			const repoUrl = c.getProp(ConfigKey.githubHost) + "/" + c.getProp(ConfigKey.org) + "/" + projectName;
			// const apiUrl= "https://github.ugrad.cs.ubc.ca/api/v3/repos/CPSC310-2018W-T1/project_r2d2_c3p0";
			const apiUrl = c.getProp(ConfigKey.githubAPI) + "/api/v3/repos/" + c.getProp(ConfigKey.org) + "/" + projectName;

			const body = {
				comment: {
					commit_id: sha,
					html_url: repoUrl + "/commit/" + sha + "#fooWillBeStripped", // https://github.ugrad.cs.ubc.ca/CPSC310-2018W-T1/project_r2d2_c3p0/commit/82ldl2731c665c364ad979c9135688d1c206462c#commitcomment-285811"
					user: {
						login: Config.getInstance().getProp(ConfigKey.botName), // userId // autobot
					},
					body: message,
				},
				repository: {
					commits_url: apiUrl + "/commits{/sha}", // https://github.ugrad.cs.ubc.ca/api/v3/repos/CPSC310-2018W-T1/project_r2d2_c3p0/commits{/sha}
					clone_url: repoUrl + ".git", // https://github.ugrad.cs.ubc.ca/CPSC310-2018W-T1/project_r2d2_c3p0.git
					name: projectName,
				},
			};

			const urlToSend = Config.getInstance().getProp(ConfigKey.publichostname) + "/portal/githubWebhook";
			Log.info("GitHubService::simulateWebhookComment(..) - url: " + urlToSend + "; body: " + JSON.stringify(body));

			const options: RequestInit = {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"User-Agent": "UBC-AutoTest",
					"X-GitHub-Event": "commit_comment",
					Authorization: Config.getInstance().getProp(ConfigKey.githubBotToken), // TODO: support auth from github
				},
				body: JSON.stringify(body),
			};

			if (Config.getInstance().getProp(ConfigKey.postback) === true) {
				try {
					await this.fetchWithRetry(urlToSend, options); // NOTE: should we check return?
					Log.trace("GitHubService::simulateWebhookComment(..) - success"); // : " + res);
					return Promise.resolve(true);
				} catch (err) {
					Log.error("GitHubService::simulateWebhookComment(..) - ERROR: " + err);
					return Promise.resolve(false);
				}
			} else {
				Log.trace("GitHubService::simulateWebhookComment(..) - send skipped (config.postback === false)");
				return Promise.resolve(true);
			}
		} catch (err) {
			Log.error("GitHubService::simulateWebhookComment(..) - ERROR: " + err);
			return Promise.resolve(false);
		}
	}

	public async makeComment(url: string, message: string): Promise<boolean> {
		try {
			if (typeof url === "undefined" || url === null) {
				Log.error("GitHubActions::makeComment(..)  - message.url is required");
				return Promise.resolve(false);
			}

			if (typeof message === "undefined" || message === null || message.length < 1) {
				Log.error("GitHubActions::makeComment(..)  - message.message is required");
				return Promise.resolve(false);
			}

			// find a better short string for logging
			let messageToPrint = message;
			if (messageToPrint.indexOf("\n") > 0) {
				messageToPrint = messageToPrint.substring(0, messageToPrint.indexOf("\n"));
			}
			if (messageToPrint.length > 80) {
				messageToPrint = messageToPrint.substring(0, 80) + "...";
			}

			Log.info("GitHubActions::makeComment(..) - Posting markdown to url: " + url + "; message: " + messageToPrint);

			const body = { body: message };
			const options: RequestInit = {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"User-Agent": "UBC-AutoTest",
					Authorization: Config.getInstance().getProp(ConfigKey.githubBotToken),
				},
				body: JSON.stringify(body),
			};

			Log.trace("GitHubService::makeComment(..) - url: " + url);

			if (Config.getInstance().getProp(ConfigKey.postback) === true) {
				try {
					const res = await this.fetchWithRetry(url, options);
					if (res.status === 201) {
						Log.trace("GitHubService::makeComment(..) - success");
						return Promise.resolve(true);
					} else {
						Log.trace("GitHubService::makeComment(..) - failed; code: " + res.status);
						return Promise.resolve(false);
					}
				} catch (err) {
					Log.error("GitHubService::makeComment(..) - ERROR: " + err);
					return Promise.resolve(false);
				}
			} else {
				Log.trace("GitHubService::makeComment(..) - send skipped (config.postback === false)");
				return Promise.resolve(true);
			}
		} catch (err) {
			Log.error("GitHubService::makeComment(..) - ERROR: " + err);
			return Promise.resolve(false);
		}
	}

	public async getTeamsOnRepo(repoId: string): Promise<GitTeamTuple[]> {
		// GET /repos/:owner/:repo/teams
		Log.trace("GitHubActions::getTeamsOnRepo( " + repoId + " ) - start");
		const start = Date.now();
		const uri = this.apiPath + "/repos/" + this.org + "/" + repoId + "/teams";
		const options: RequestInit = {
			method: "GET",
			headers: {
				Authorization: this.gitHubAuthToken,
				"User-Agent": this.gitHubUserName,
				Accept: "application/json",
			},
		};

		try {
			const response = await this.fetchWithRetry(uri, options);
			const results = await response.json();
			Log.trace("GitHubAction::getTeamsOnRepo( " + repoId + " ) - response received");

			const toReturn: GitTeamTuple[] = [];
			for (const result of results) {
				toReturn.push({ teamName: result.name, githubTeamNumber: result.id });
			}

			Log.trace("GitHubAction::getTeamsOnRepo( " + repoId + " ) - done; # teams: " + toReturn.length + "; took: " + Util.took(start));
			return toReturn;
		} catch (_err) {
			Log.trace("GitHubAction::getTeamsOnRepo( " + repoId + " ) - failed; took: " + Util.took(start));
			return [];
		}
	}

	/**
	 * Returns the name of the repo default branch, or null if it could not be determined.
	 *
	 * GitHub refuses to delete a repo default branch, so any operation that removes branches
	 * needs to know which one to leave alone.
	 *
	 * @param repoId
	 * @returns {Promise<string | null>}
	 */
	private async getDefaultBranch(repoId: string): Promise<string | null> {
		const uri = this.apiPath + "/repos/" + this.org + "/" + repoId;
		const options: RequestInit = {
			method: "GET",
			headers: {
				Authorization: this.gitHubAuthToken,
				"User-Agent": this.gitHubUserName,
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
			},
		};

		try {
			const response = await this.fetchWithRetry(uri, options);
			if (response.status !== 200) {
				Log.warn("GitHubAction::getDefaultBranch( " + repoId + " ) - could not read repo; status: " + response.status);
				return null;
			}
			const body = await response.json();
			if (typeof body.default_branch !== "string" || body.default_branch.length < 1) {
				Log.warn("GitHubAction::getDefaultBranch( " + repoId + " ) - repo has no default_branch");
				return null;
			}
			Log.trace("GitHubAction::getDefaultBranch( " + repoId + " ) - default: " + body.default_branch);
			return body.default_branch;
		} catch (err) {
			Log.warn("GitHubAction::getDefaultBranch( " + repoId + " ) - ERROR: " + err.message);
			return null;
		}
	}

	private async handlePagination(uri: string, options: RequestInit): Promise<object[]> {
		Log.trace("GitHubActions::handlePagination(..) - start; PAGE_SIZE: " + this.pageSize);
		const start = Date.now();

		try {
			Log.trace("GitHubActions::handlePagination(..) - requesting: " + uri);
			let response = await this.fetchWithRetry(uri, options);
			// A non-JSON answer used to surface only as "Unexpected token '<'" with ten characters of
			// body; say what page it was instead (see describeNonJson), then fail as before.
			if ((response.headers.get("content-type") ?? "").toLowerCase().indexOf("json") < 0) {
				const text = await response.clone().text();
				Log.error(
					"GitHubActions::handlePagination(..) - not an API answer for " + uri + "; " + GitHubActions.describeNonJson(response, text)
				);
			}
			let body = await response.json();
			let results: any[] = body; // save the first page of values

			if (response.headers.has("link") === false) {
				// single page, save the results and keep going
				Log.trace("GitHubActions::handlePagination(..) - single page");
			} else {
				Log.trace("GitHubActions::handlePagination(..) - multiple pages");

				let linkText = response.headers.get("link");
				Log.trace("GitHubActions::handlePagination(..) - outer linkText: " + linkText);
				let links = parseLinkHeader(linkText);
				Log.trace("GitHubActions::handlePagination(..) - outer parsed Links: " + JSON.stringify(links));

				// when on the last page links.last will not be present
				while (typeof links.last !== "undefined") {
					// process current body
					uri = links.next.url;
					Log.trace("GitHubActions::handlePagination(..) - requesting: " + uri);

					// NOTE: this needs to be slowed down to prevent DNS problems
					// (issuing 10+ concurrent dns requests can be problematic)
					await Util.delay(100);

					response = await this.fetchWithRetry(uri, options);
					body = await response.json();
					results = results.concat(body); // append subsequent pages of values to the first page

					linkText = response.headers.get("link");
					Log.trace("GitHubActions::handlePagination(..) - inner linkText: " + linkText);
					links = parseLinkHeader(linkText);
					Log.trace("GitHubActions::handlePagination(..) - parsed Links: " + JSON.stringify(links));
				}
			}

			if (Array.isArray(results) === false) {
				// GitHub reports a failure (e.g., 404 for a missing repo) as an object rather than a list;
				// every caller iterates the result, so hand back an empty list instead
				const message = (results as any)?.message;
				Log.error("GitHubActions::handlePagination(..) - not a list for " + uri + "; message: " + message);
				if (message === "Bad credentials") {
					// a good canary for uncovering credential problems
					Log.error("GitHubActions::handlePagination(..) - Bad Credentials encountered");
					Log.error("GitHubActions::handlePagination(..) - .env GH_BOT_TOKEN is incorrect"); // probably
				}
				return [];
			}

			Log.trace("GitHubActions::handlePagination(..) - done; elements: " + results.length + "; took: " + Util.took(start));
			return results;
		} catch (err) {
			Log.error("GitHubActions::handlePagination(..) - ERROR: " + err.message);
			return [];
		}
	}

	/**
	 * Strips the bot token out of text that is about to be logged. Both forms are removed: the
	 * configured value ("token abc...") and the bare token that gets embedded in git remote URLs.
	 *
	 * @param text
	 * @returns {string}
	 */
	private redact(text: string): string {
		const bare = this.gitHubAuthToken.substring(this.gitHubAuthToken.indexOf("token ") + 6);
		return Util.redactSecrets(text, [this.gitHubAuthToken, bare]);
	}

	private reportStdOut(stdout: any, prefix: string) {
		// NOTE: git echoes the authenticated remote URL, so redact before logging
		if (stdout) {
			Log.warn("GitHubActions::stdOut(..) - " + prefix + ": " + this.redact(String(stdout)));
		}
	}

	private reportStdErr(stderr: any, prefix: string) {
		if (stderr) {
			Log.warn("GitHubActions::stdErr(..) - " + prefix + ": " + this.redact(String(stderr)));
		}
	}
}
