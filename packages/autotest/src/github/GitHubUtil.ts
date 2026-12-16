import Config, { ConfigKey } from "@common/Config";
import Log from "@common/Log";
import { CommitTarget } from "@common/types/ContainerTypes";
import { AutoTestAuthTransport } from "@common/types/PortalTypes";
import Util from "@common/Util";
import fetch, { RequestInit } from "node-fetch";

import { ClassPortal, IClassPortal } from "../autotest/ClassPortal";
import { GitHubUrls } from "./GitHubUrls";

export interface IGitHubMessage {
	/**
	 * Commit where comment should be made (should be commitURL)
	 */
	url: string;

	/**
	 * Markdown format
	 */
	message: string;
}

/**
 * Translator class to turn REST payloads into IPushEvent and ICommentEvents.
 */
export class GitHubUtil {
	/**
	 * Identifies all deliverables mentioned in a string.
	 * Deliverables _must_ be of the form #d1, #d1223, etc.
	 * The "#" is required, the "d" is required, and a number is required.
	 *
	 * @param message
	 * @param {string[]} delivIds
	 * @returns {string | null}
	 */
	public static parseDeliverableFromComment(message: any, delivIds: string[]): string | null {
		// const matches = message.match("\\S*#d\\d+\\S*"); // just deliverables
		// from https://stackoverflow.com/a/25693471
		const regexp = /(\s|^)#\w\w+\b/gm;
		const matches = message.match(regexp);

		let msg = message;
		if (msg.length > 40) {
			msg = msg.substr(0, 40) + "...";
			if (msg.indexOf("\n") > 0) {
				msg = msg.substr(0, msg.indexOf("\n"));
			}
		}

		Log.trace(
			"GitHubUtil::parseDeliverableFromComment(..) - ids: " +
				JSON.stringify(delivIds) +
				"; matches: " +
				JSON.stringify(matches) +
				" for msg: " +
				msg
		);

		let parsedDelivId = null;
		if (matches) {
			for (const delivId of delivIds) {
				for (let match of matches) {
					if (parsedDelivId === null) {
						match = match.replace("#", "");
						match = match.trim();
						if (match === delivId) {
							// present in message and valid
							parsedDelivId = match;
						}
					}
				}
			}
		}

		if (parsedDelivId === null) {
			Log.trace("GitHubUtil::parseDeliverableFromComment() - NO MATCH; input: " + msg + "; options: " + JSON.stringify(delivIds));
		} else {
			Log.trace("GitHubUtil::parseDeliverableFromComment() - input: " + msg + "; output: " + parsedDelivId);
		}
		return parsedDelivId;
	}

	public static parseCommandsFromComment(message: string): string[] {
		// original pattern: /#[a-zA-Z0-9]+/g
		return [...new Set(message.match(/#[a-zA-Z0-9_:-]+/g) || [])];
	}

	/**
	 * Process a comment on an issue, and only returns if it is
	 * a comment on a PR.
	 *
	 */
	public static async processIssueComment(payload: any): Promise<CommitTarget> {
		try {
			Log.info("GitHubUtil::processIssueComment(..) - start");

			let markdown: any = null;

			// if bot not mentioned, do nothing (or else it will comment on all comments)
			const message = payload?.comment?.body ?? ""; // "" if message does not exist
			const botName = "@" + Config.getInstance().getProp(ConfigKey.botName).toLowerCase();
			const botMentioned = message.toLowerCase().indexOf(botName) >= 0;

			Log.info("GitHubUtil::processIssueComment(..) - botMentioned: " + botMentioned + "; body: " + message);

			if (botMentioned === false) {
				Log.info("GitHubUtil::processIssueComment(..) - skipped; bot not mentioned");
				return;
			}

			// NOTE: the reply address is built here, not read from payload.issue.comments_url. The
			// reply carries the bot token, so it goes to the configured GitHub API and nowhere
			// else; see GitHubUrls. A payload that does not name a repository and an issue number
			// throws, which the catch below turns into "no reply".
			const { org, repo } = GitHubUrls.orgAndRepo(payload?.repository);
			const postbackURL = GitHubUrls.issueCommentsURL(org, repo, payload?.issue?.number);

			if (payload?.issue?.pull_request) {
				// is pr comment
				markdown = {
					url: postbackURL,
					message: "AutoTest cannot be invoked from pull requests. Please make a comment on a commit on GitHub.",
				};
				Log.trace("GitHubUtil::processIssueComment(..) - PR payload: " + JSON.stringify(payload, null, 2));
			} else if (payload?.issue) {
				// is issue comment (after PR, since that is an instance of a comment)
				markdown = {
					url: postbackURL,
					message: "AutoTest cannot be invoked from issues. Please make a comment on a commit on GitHub.",
				};
			} else {
				// unknown kind of issue comment
				Log.warn("GitHubUtil::processIssueComment(..) - unknown issue_comment type; payload:\n" + JSON.stringify(payload));
			}

			if (markdown !== null) {
				Log.info("GitHubUtil::processIssueComment(..) - comment: " + markdown.message);
				await this.postMarkdownToGithub(markdown);
			}
		} catch (err) {
			Log.error("GitHubUtil::processIssueComment(..) - ERROR: " + err.message + "\n" + JSON.stringify(payload));
		}
		return; // not null, which is treated differently (which also is not a good design choice)
	}

	/**
	 * Processes a comment on a commit. Sent by GitHub.
	 *
	 * https://developer.github.com/v3/activity/events/types/#commitcommentevent
	 *
	 * Throws exception if something goes wrong.
	 *
	 * @param payload
	 * @returns {Promise<CommitTarget>}
	 */
	public static async processComment(payload: any): Promise<CommitTarget> {
		try {
			Log.trace("GitHubUtil::processComment(..) - start");
			const start = Date.now();

			// NOTE: three identifiers are taken from the payload -- org, repository, commit -- and
			// each must be a plain GitHub name or id, or this throws. Every URL is then built from
			// configuration around them (see GitHubUrls). The payload's own URLs
			// (repository.commits_url, repository.clone_url, comment.html_url) are not read: the
			// first two are where the bot token gets sent.
			const { org: orgId, repo: repoId } = GitHubUrls.orgAndRepo(payload.repository);
			const commitSHA = GitHubUrls.requireSha(payload.comment.commit_id);
			const cloneURL = GitHubUrls.cloneURL(orgId, repoId);
			const commitURL = GitHubUrls.commitURL(orgId, repoId, commitSHA);
			const postbackURL = GitHubUrls.commitCommentsURL(orgId, repoId, commitSHA);

			const requester = String(payload.comment.user.login); // .toLowerCase();
			const message = payload.comment.body;

			Log.info("GitHubUtil::processComment(..) - start; repo: " + repoId + "; person: " + requester + "; SHA: " + Util.shaHuman(commitSHA));

			// Log.trace("GitHubUtil::processComment(..) - 1");

			const cp = new ClassPortal();
			const config = await cp.getConfiguration();
			const delivId = GitHubUtil.parseDeliverableFromComment(message, config.deliverableIds);

			// Log.trace("GitHubUtil::processComment(..) - 2");

			const flags: string[] = GitHubUtil.parseCommandsFromComment(message);

			const botName = "@" + Config.getInstance().getProp(ConfigKey.botName).toLowerCase();
			const botMentioned: boolean = message.toLowerCase().indexOf(botName) >= 0;

			// Log.trace("GitHubUtil::processComment(..) - 3");

			// const timestamp = new Date(payload.comment.updated_at).getTime(); // updated so they cannot add requests to a past comment
			const timestamp = Date.now(); // set timestamp to the time the commit was made

			// need to get this from portal backend (this is a gitHubId, not a personId)
			const personResponse = await cp.getPersonId(requester); // NOTE: this returns Person.id, id, not Person.gitHubId!
			const personId = personResponse.personId;

			let adminRequest = false;
			const authLevel: AutoTestAuthTransport = await cp.isStaff(personId);
			if (authLevel.isStaff === true || authLevel.isAdmin === true) {
				adminRequest = true;
			}
			// Log.trace("GitHubUtil::processComment(..) - 4");

			const kind = "standard";
			const shouldPromote = false; // will be set later if needed
			const commentEvent: CommitTarget = {
				delivId,
				repoId,
				orgId,
				botMentioned,
				commitSHA,
				commitURL,
				postbackURL,
				cloneURL,
				adminRequest,
				shouldPromote,
				personId,
				kind,
				timestamp,
				flags,
			};

			let msg = message;
			if (msg.length > 40) {
				msg = msg.substr(0, 40) + "...";
				if (msg.indexOf("\n") > 0) {
					msg = msg.substring(0, msg.indexOf("\n"));
				}
			}

			Log.info(
				"GitHubUtil.processComment(..) - done" +
					"; repo: " +
					payload.repository.name +
					"; person: " +
					requester +
					"; SHA: " +
					Util.shaHuman(commitSHA) +
					"; message: " +
					msg +
					"; took: " +
					Util.took(start)
			);
			// Log.trace("GitHubUtil::processComment(..) - handling: " + JSON.stringify(commentEvent, null, 2));
			return commentEvent;
		} catch (err) {
			Log.error("GitHubUtil::processComment(..) - ERROR parsing: " + err);
			Log.error("GitHubUtil::processComment(..) - ERROR payload: ", payload);
			throw err; // re-throw on error, null is "ignore comment"
		}
	}

	/**
	 *
	 * Processes a push event. Sent by GitHub.
	 *
	 * https://developer.github.com/v3/activity/events/types/#pushevent
	 *
	 * Throw an exception if something goes wrong.
	 *
	 * Returns null for push operations we do not need to handle (like branch deletion).
	 *
	 * @param {any} payload
	 * @param {IClassPortal} portal
	 * @returns {CommitTarget | null} null for pushes that should be ignored
	 */
	public static async processPush(payload: any, portal: IClassPortal): Promise<CommitTarget | null> {
		try {
			Log.trace("GitHubUtil::processPush(..) - start");
			const start = Date.now();

			// NOTE: as in processComment, only identifiers are taken from the payload and each is
			// checked; the clone, commit and comment URLs are built from configuration (GitHubUrls).
			const { org, repo } = GitHubUrls.orgAndRepo(payload.repository);
			const cloneURL = GitHubUrls.cloneURL(org, repo);
			const ref = payload.ref;

			const cp = new ClassPortal();
			const pusher = await cp.getPersonId(payload.pusher.name);
			// Log.trace("GitHubUtil::processPush(..) - processing - repo: " + repo + "; ref: " + ref);

			if (payload.deleted === true && payload.head_commit === null) {
				// commit deleted a branch, do nothing
				Log.info("GitHubUtil::processPush(..) - skipped; repo: " + repo + "; branch removed");
				return null;
			}

			let pushedSHA: unknown;

			if (typeof payload.commits !== "undefined" && payload.commits.length > 0) {
				pushedSHA = payload.commits[payload.commits.length - 1].id;
				let shas = "";
				for (const sha of payload.commits) {
					shas += Util.shaHuman(sha.id) + " ";
				}
				shas = shas.trim();
				Log.trace(
					"GitHubUtil::processPush(..) - regular push; repo: " +
						repo +
						"; # commits: " +
						payload.commits.length +
						", all commits: [" +
						shas +
						"]"
				);
			} else {
				// use this one when creating a new branch (may not have any commits)
				pushedSHA = payload.head_commit.id;
				Log.trace("GitHubUtil::processPush(..) - branch added; repo: " + repo);
			}
			const commitSHA = GitHubUrls.requireSha(pushedSHA);
			const commitURL = GitHubUrls.commitURL(org, repo, commitSHA);

			Log.info(
				"GitHubUtil::processPush(..) - start; repo: " + repo + "; person: " + pusher?.personId + "; SHA: " + Util.shaHuman(commitSHA)
			);
			Log.trace("GitHubUtil::processPush(..) - repo: " + repo + "; sha: " + commitSHA);

			// this gives the timestamp of the last commit (which could be forged), not the time of the push
			// const timestamp = payload.repository.pushed_at * 1000;
			const timestamp = Date.now(); // it does not matter when the work was done, what matters is when it was submitted
			const backendConfig = await portal.getConfiguration();
			if (backendConfig === null) {
				Log.warn("GitHubUtil::processPush() - no default deliverable for course");
				return null;
			}

			let isAdmin = false;
			if (pusher?.personId) {
				// see if this pusher is an admin so their requests can be prioritized
				// (many admin scripts cause push events, and we do not want these
				// to be put on the low priority queue)
				const perms = await cp.isStaff(pusher.personId);
				if (perms.isStaff === true || perms.isAdmin === true) {
					isAdmin = true;
				}
			}

			const postbackURL = GitHubUrls.commitCommentsURL(org, repo, commitSHA);
			const pushEvent: CommitTarget = {
				delivId: backendConfig.defaultDeliverable,
				repoId: repo,
				orgId: org,
				botMentioned: false, // not explicitly invoked
				adminRequest: isAdmin, // let us prioritize admin pushes
				shouldPromote: false, // will be set later if needed
				personId: pusher?.personId ?? null,
				kind: "push",
				cloneURL,
				commitSHA,
				commitURL,
				postbackURL,
				timestamp,
				ref,
			};

			Log.info(
				"GitHubUtil::processPush(..) - done; person: " +
					pusher?.personId +
					"; repo: " +
					repo +
					"; SHA: " +
					Util.shaHuman(commitSHA) +
					"; ref: " +
					ref +
					"; took: " +
					Util.took(start)
			);
			// Log.trace("GitHubUtil::processPush(..) - done; pushEvent:", pushEvent);
			return pushEvent;
		} catch (err) {
			Log.error("GitHubUtil::processPush(..) - ERROR parsing: " + err);
			Log.error("GitHubUtil::processPush(..) - ERROR payload: " + JSON.stringify(payload, null, 2));
			throw err; // re-throw on error, null is "ignore push"
		}
	}

	public static async postMarkdownToGithub(message: IGitHubMessage): Promise<boolean> {
		const start = Date.now();
		try {
			// sanity checking
			if (message === null) {
				Log.error("GitHubUtil::postMarkdownToGithub(..)  - message is required");
				return false;
			}
			if (typeof message.url === "undefined" || message.url === null) {
				Log.error("GitHubUtil::postMarkdownToGithub(..)  - message.url is required");
				return false;
			}
			if (typeof message.message === "undefined" || message.message === null || message.message.length < 1) {
				Log.error("GitHubUtil::postMarkdownToGithub(..)  - message.message is required");
				return false;
			}
			try {
				// find a better short string for logging
				let loggingMessage = message.message;
				if (loggingMessage.indexOf("\n") > 0) {
					loggingMessage = loggingMessage.substr(0, loggingMessage.indexOf("\n"));
				}
				if (loggingMessage.length > 80) {
					loggingMessage = loggingMessage.substr(0, 60) + "...";
				}

				const sha = GitHubUtil.commitURLtoSHA(message.url);
				const repo = GitHubUtil.commitURLtoRepoName(message.url);
				Log.info("GitHubUtil::postMarkdownToGithub(..) - posting to repo: " + repo + "; SHA: " + sha + "; message: " + loggingMessage);
			} catch (err) {
				Log.error("GitHubUtil::postMarkdownToGithub(..) - ERROR: " + err.message);
			}

			const body: string = JSON.stringify({ body: message.message });
			const options: RequestInit = {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"User-Agent": "UBC-AutoTest",
					Authorization: Config.getInstance().getProp(ConfigKey.githubBotToken),
				},
				body: body,
			};

			if (Config.getInstance().getProp(ConfigKey.postback) === true) {
				// NOTE: this request carries the bot token, so the address must be under the
				// configured GitHub API whatever supplied it: a webhook, a stored record, a caller's
				// mistake. Checked here, beside the request, rather than trusted from further up.
				if (GitHubUrls.isApiUrl(message.url) === false) {
					Log.error("GitHubUtil::postMarkdownToGithub(..) - refused; not under the configured GitHub API: " + message.url);
					return false;
				}
				try {
					await fetch(message.url, options);
					const repo = GitHubUtil.commitURLtoRepoName(message.url);
					Log.info("GitHubUtil::postMarkdownToGithub(..) - posted to: " + repo + "; took: " + Util.took(start));
				} catch (err) {
					Log.error("GitHubUtil::postMarkdownToGithub(..) - ERROR: " + err);
					return false;
				}
			} else {
				Log.info("GitHubUtil::postMarkdownToGithub(..) - send skipped (config.AUTOTEST_POSTBACK === false)");
			}
		} catch (err) {
			Log.error("GitHubUtil::postMarkdownToGithub(..) - ERROR: " + err);
			return false;
		}
		return true;
	}

	/**
	 * Returns the repo name from a full commit url.
	 * If the parse does not work, the URL itself is returned again.
	 *
	 * Should work on URLs like:
	 * https://github.students.cs.ubc.ca/CPSC310-2022W-T1/project_team094/commit/47046cae35a31083761788d9fce80e85ca77f6d5
	 * https://github.students.cs.ubc.ca/CPSC310-2022W-T1/project_team094/commits/47046cae35a31083761788d9fce80e85ca77f6d5/comments
	 *
	 * @param commitURL
	 */
	public static commitURLtoRepoName(commitURL: string): string {
		try {
			if (commitURL.indexOf("/commit") > 0) {
				let repo = commitURL;
				repo = repo.substring(repo.lastIndexOf("/", repo.indexOf("/commit") - 1) + 1, repo.indexOf("/commit"));
				return repo;
			}
		} catch (_err) {
			// ignored
		}
		return commitURL;
	}

	/**
	 * Returns the repo name from a full commit url.
	 * If the parse does not work, the URL itself is returned again.
	 *
	 * Should work on URLs like:
	 * https://github.students.cs.ubc.ca/CPSC310-2022W-T1/project_team094/commits/47046cae35a31083761788d9fce80e85ca77f6d5/comments
	 *
	 * @param commitURL
	 */
	public static commitURLtoSHA(commitURL: string): string {
		try {
			if (commitURL.indexOf("commits/") > 0 && commitURL.indexOf("/comments") > 0) {
				let sha = commitURL;
				sha = sha.substring(sha.indexOf("/commits/") + 9, sha.indexOf("/comments"));
				sha = Util.shaHuman(sha);
				return sha;
			}
		} catch (_err) {
			// ignored
		}
		return commitURL;
	}

	public static isMain(ref: string): boolean {
		return ref === "refs/heads/main" || ref === "refs/heads/master";
	}
}
