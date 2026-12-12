import { expect } from "chai";
import "mocha";

import "@common/GlobalSpec"; // load first

import { GitHubUrls } from "@autotest/github/GitHubUrls";
import Config, { ConfigKey } from "@common/Config";

/**
 * Where AutoTest is willing to send the bot token, and what it accepts from a payload to decide.
 */
describe("GitHubUrls", function () {
	const config = Config.getInstance();
	const SHA = "bbe3980fff47b7d6a921e9f89c6727bea639589c";
	let realHost: string;
	let realAPI: string;

	before(function () {
		realHost = config.getProp(ConfigKey.githubHost);
		realAPI = config.getProp(ConfigKey.githubAPI);
		// an Enterprise-style layout, where the API lives under a path on the web host
		config.setProp(ConfigKey.githubHost, "https://github.example.test");
		config.setProp(ConfigKey.githubAPI, "https://github.example.test/api/v3/");
	});

	after(function () {
		config.setProp(ConfigKey.githubHost, realHost);
		config.setProp(ConfigKey.githubAPI, realAPI);
	});

	it("Should build every address from configuration.", function () {
		expect(GitHubUrls.cloneURL("org", "repo")).to.equal("https://github.example.test/org/repo.git");
		expect(GitHubUrls.commitURL("org", "repo", SHA)).to.equal("https://github.example.test/org/repo/commit/" + SHA);
		expect(GitHubUrls.commitCommentsURL("org", "repo", SHA)).to.equal(
			"https://github.example.test/api/v3/repos/org/repo/commits/" + SHA + "/comments"
		);
		expect(GitHubUrls.issueCommentsURL("org", "repo", 7)).to.equal("https://github.example.test/api/v3/repos/org/repo/issues/7/comments");
	});

	it("Should accept the addresses it builds.", function () {
		expect(GitHubUrls.isCloneUrl(GitHubUrls.cloneURL("org", "repo"))).to.be.true;
		expect(GitHubUrls.isApiUrl(GitHubUrls.commitCommentsURL("org", "repo", SHA))).to.be.true;
		expect(GitHubUrls.isApiUrl(GitHubUrls.issueCommentsURL("org", "repo", 7))).to.be.true;
	});

	it("Should refuse addresses that only look like the configured host.", function () {
		const lookalikes = [
			"https://github.example.test.elsewhere.invalid/org/repo.git", // the host is a prefix of another host
			"https://github.example.test@elsewhere.invalid/org/repo.git", // the host is a username
			"https://user:pass@github.example.test/org/repo.git", // embedded credentials
			"https://elsewhere.invalid/github.example.test/org/repo.git", // the host is a path
			"https://elsewhere.invalid/?https://github.example.test/org/repo.git",
			"http://github.example.test/org/repo.git", // not https
			"https://github.example.test:8443/org/repo.git", // another port
			"https://GITHUB.example.test.evil/org/repo.git",
			"git@github.example.test:org/repo.git", // not a URL at all
			"//github.example.test/org/repo.git",
			"https://github.example.test", // nothing beneath the root
			"https://github.example.test/",
			"",
			null,
			undefined,
			42,
			{ href: "https://github.example.test/org/repo.git" },
		];
		for (const url of lookalikes) {
			expect(GitHubUrls.isCloneUrl(url), "clone: " + String(url)).to.be.false;
			expect(GitHubUrls.isApiUrl(url), "api: " + String(url)).to.be.false;
		}
	});

	it("Should keep the API and the web root apart when they share a host.", function () {
		// same host, but outside /api/v3: not the API
		expect(GitHubUrls.isApiUrl("https://github.example.test/org/repo/issues/7/comments")).to.be.false;
		expect(GitHubUrls.isApiUrl("https://github.example.test/api/v3")).to.be.false;
		expect(GitHubUrls.isApiUrl("https://github.example.test/api/v3evil/repos/org/repo")).to.be.false;
		expect(GitHubUrls.isApiUrl("https://github.example.test/api/v3/repos/org/repo")).to.be.true;
	});

	it("Should refuse everything when the host is not configured.", function () {
		config.setProp(ConfigKey.githubHost, "");
		try {
			expect(GitHubUrls.isCloneUrl("https://github.example.test/org/repo.git")).to.be.false;
			expect(GitHubUrls.isCloneUrl("/org/repo.git")).to.be.false;
		} finally {
			config.setProp(ConfigKey.githubHost, "https://github.example.test");
		}
	});

	it("Should accept only full commit ids.", function () {
		expect(GitHubUrls.requireSha(SHA)).to.equal(SHA);
		expect(GitHubUrls.requireSha(SHA.toUpperCase())).to.equal(SHA.toUpperCase());
		expect(GitHubUrls.requireSha("a".repeat(64)), "SHA-256 repositories").to.have.length(64);
		for (const bad of [
			"",
			"bbe3980",
			SHA + "0",
			SHA.substring(1) + "g",
			SHA + "\n",
			" " + SHA,
			"../" + SHA,
			SHA + ";x",
			null,
			undefined,
			40,
		]) {
			expect(() => GitHubUrls.requireSha(bad), String(bad)).to.throw(/commit SHA/);
		}
	});

	it("Should refuse to build an address from anything but plain names, whoever calls.", function () {
		// the builders check their own arguments rather than trusting that a caller validated them
		const builders: Array<[string, () => string]> = [
			["org with a slash", () => GitHubUrls.cloneURL("a/b", "repo")],
			["org that is a host", () => GitHubUrls.cloneURL("elsewhere.invalid", "repo")],
			["empty org", () => GitHubUrls.cloneURL("", "repo")],
			["repo that is a path", () => GitHubUrls.cloneURL("org", "../x")],
			["repo with a query", () => GitHubUrls.commitCommentsURL("org", "repo?x=1", SHA)],
			["repo with a fragment", () => GitHubUrls.commitURL("org", "repo#x", SHA)],
			["short sha", () => GitHubUrls.commitURL("org", "repo", "bbe3980")],
			["sha that is a path", () => GitHubUrls.commitCommentsURL("org", "repo", "../../x")],
			["issue number that is a string", () => GitHubUrls.issueCommentsURL("org", "repo", "7")],
			["issue number that is a path", () => GitHubUrls.issueCommentsURL("org", "repo", "7/../../x")],
			["issue number zero", () => GitHubUrls.issueCommentsURL("org", "repo", 0)],
			["fractional issue number", () => GitHubUrls.issueCommentsURL("org", "repo", 1.5)],
			["missing issue number", () => GitHubUrls.issueCommentsURL("org", "repo", undefined)],
		];
		for (const [what, build] of builders) {
			expect(build, what).to.throw(/invalid/);
		}
	});

	it("Should read the org and repository from a payload, and refuse anything that is not a plain name.", function () {
		expect(GitHubUrls.orgAndRepo({ name: "d1_project9999", full_name: "CPSC310-2017W-T2/d1_project9999" })).to.deep.equal({
			org: "CPSC310-2017W-T2",
			repo: "d1_project9999",
		});
		expect(GitHubUrls.orgAndRepo({ name: ".github", full_name: "org/.github" }).repo).to.equal(".github");

		const bad: any[] = [
			null,
			undefined,
			{},
			{ name: "repo" },
			{ name: "repo", full_name: "repo" },
			{ name: "repo", full_name: "org/other" }, // full_name names a different repository
			{ name: "repo", full_name: "a/b/repo" },
			{ name: "repo", full_name: "/repo" },
			{ name: "repo", full_name: "-org/repo" },
			{ name: "repo", full_name: "or g/repo" },
			{ name: "..", full_name: "org/.." },
			{ name: ".", full_name: "org/." },
			{ name: "a/b", full_name: "org/a/b" },
			{ name: "a b", full_name: "org/a b" },
			{ name: "repo;x", full_name: "org/repo;x" },
			{ name: "repo\n", full_name: "org/repo\n" },
			{ name: 7, full_name: "org/7" },
			{ name: "repo", full_name: { toString: () => "org/repo" } },
		];
		for (const repository of bad) {
			expect(() => GitHubUrls.orgAndRepo(repository), JSON.stringify(repository)).to.throw(/invalid/);
		}
	});
});
