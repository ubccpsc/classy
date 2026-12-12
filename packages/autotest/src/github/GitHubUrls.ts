import Config, { ConfigKey } from "@common/Config";

/**
 * Every GitHub address AutoTest uses, built from its own configuration.
 *
 * AutoTest uses bot tokens to clone the repository being graded, and for posting
 * comments back. A webhook payload carries ready-made URLs for both
 * (repository.clone_url, repository.commits_url, issue.comments_url). Instead of
 * using these URL,s AutoTest generates the correct URLs from  GH_HOST and GH_API.
 *
 */
export class GitHubUrls {
	/**
	 * A full commit id: 40 hex characters (SHA-1), or 64 (SHA-256 repositories).
	 */
	private static readonly SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

	/**
	 * GitHub repository names: letters, digits, dot, dash, underscore.
	 */
	private static readonly REPO = /^[A-Za-z0-9_.-]{1,100}$/;

	/**
	 * GitHub organization (and user) names: letters, digits and single dashes, not leading.
	 */
	private static readonly ORG = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/;

	/**
	 * The org and repository a payload's `repository` object names.
	 *
	 * @throws if either is missing or is not a plain GitHub name
	 */
	public static orgAndRepo(repository: any): { org: string; repo: string } {
		const repo = repository?.name;
		const fullName = repository?.full_name;
		// full_name is "<org>/<repo>"; anything else (extra segments, a different repo) is refused
		const parts = typeof fullName === "string" ? fullName.split("/") : [];
		if (parts.length !== 2 || parts[1] !== repo) {
			throw new Error("GitHubUrls::orgAndRepo(..) - invalid repository full name: " + GitHubUrls.describe(fullName));
		}
		GitHubUrls.requireOrgAndRepo(parts[0], repo);
		return { org: parts[0], repo: repo };
	}

	/**
	 * @throws if the value is not a full commit id
	 */
	public static requireSha(value: unknown): string {
		if (typeof value !== "string" || GitHubUrls.SHA.test(value) === false) {
			throw new Error("GitHubUrls::requireSha(..) - invalid commit SHA: " + GitHubUrls.describe(value));
		}
		return value;
	}

	// NOTE: each builder checks its own arguments. Callers get them from orgAndRepo/requireSha
	// today, but an address the bot token is sent to should not depend on every future caller
	// remembering to.

	public static cloneURL(org: string, repo: string): string {
		GitHubUrls.requireOrgAndRepo(org, repo);
		return GitHubUrls.host() + "/" + org + "/" + repo + ".git";
	}

	public static commitURL(org: string, repo: string, sha: string): string {
		GitHubUrls.requireOrgAndRepo(org, repo);
		return GitHubUrls.host() + "/" + org + "/" + repo + "/commit/" + GitHubUrls.requireSha(sha);
	}

	public static commitCommentsURL(org: string, repo: string, sha: string): string {
		GitHubUrls.requireOrgAndRepo(org, repo);
		return GitHubUrls.api() + "/repos/" + org + "/" + repo + "/commits/" + GitHubUrls.requireSha(sha) + "/comments";
	}

	public static issueCommentsURL(org: string, repo: string, issueNumber: unknown): string {
		GitHubUrls.requireOrgAndRepo(org, repo);
		if (typeof issueNumber !== "number" || Number.isInteger(issueNumber) === false || issueNumber < 1) {
			throw new Error("GitHubUrls::issueCommentsURL(..) - invalid issue number: " + GitHubUrls.describe(issueNumber));
		}
		return GitHubUrls.api() + "/repos/" + org + "/" + repo + "/issues/" + issueNumber + "/comments";
	}

	/**
	 * Whether a URL is under the configured API root, and so may be sent the bot token.
	 */
	public static isApiUrl(url: unknown): boolean {
		return GitHubUrls.isUnder(url, GitHubUrls.api());
	}

	/**
	 * Whether a URL is under the configured web root, and so may be cloned with the bot token.
	 */
	public static isCloneUrl(url: unknown): boolean {
		return GitHubUrls.isUnder(url, GitHubUrls.host());
	}

	/**
	 * Whether `url` is `base` plus a path beneath it.
	 *
	 * NOTE: compared as parsed URLs, never as string prefixes.
	 */
	private static isUnder(url: unknown, base: string): boolean {
		if (typeof url !== "string" || base.length === 0) {
			return false;
		}
		let candidate: URL;
		let root: URL;
		try {
			candidate = new URL(url);
			root = new URL(base);
		} catch {
			return false; // not an absolute URL (e.g. git@host:org/repo.git), or GH_HOST/GH_API is not one
		}
		if (candidate.origin !== root.origin || candidate.username !== "" || candidate.password !== "") {
			return false;
		}
		const rootPath = root.pathname.endsWith("/") ? root.pathname : root.pathname + "/";
		return candidate.pathname.startsWith(rootPath) && candidate.pathname.length > rootPath.length;
	}

	private static requireOrgAndRepo(org: unknown, repo: unknown): void {
		if (typeof org !== "string" || GitHubUrls.ORG.test(org) === false) {
			throw new Error("GitHubUrls - invalid organization name: " + GitHubUrls.describe(org));
		}
		if (typeof repo !== "string" || GitHubUrls.REPO.test(repo) === false || repo === "." || repo === "..") {
			throw new Error("GitHubUrls - invalid repository name: " + GitHubUrls.describe(repo));
		}
	}

	/**
	 * GH_HOST, the web root (e.g. https://github.com), without a trailing slash.
	 */
	private static host(): string {
		return GitHubUrls.trimmed(Config.getInstance().getProp(ConfigKey.githubHost));
	}

	/**
	 * GH_API, the API root (e.g. https://api.github.com or https://host/api/v3),
	 * without a trailing slash.
	 */
	private static api(): string {
		return GitHubUrls.trimmed(Config.getInstance().getProp(ConfigKey.githubAPI));
	}

	private static trimmed(value: unknown): string {
		return typeof value === "string" ? value.replace(/\/+$/, "") : "";
	}

	/**
	 * A value for an error message: bounded, and unmistakably quoted.
	 */
	private static describe(value: unknown): string {
		const text = typeof value === "string" ? value : String(value);
		return JSON.stringify(text.length > 80 ? text.substring(0, 80) + "..." : text);
	}
}
