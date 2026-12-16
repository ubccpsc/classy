import { Secrets } from "@common/Secrets";
import { expect } from "chai";
import * as fs from "fs-extra";
import "mocha";
import * as path from "path";

import "@common/GlobalSpec"; // load first

describe("Secrets", function () {
	describe("#matches", function () {
		it("Should accept the configured secret and nothing else.", function () {
			expect(Secrets.matches("a-configured-secret", "a-configured-secret")).to.be.true;
			expect(Secrets.matches("a-configured-secreT", "a-configured-secret")).to.be.false;
			expect(Secrets.matches("a-configured-secret-and-more", "a-configured-secret")).to.be.false;
			expect(Secrets.matches("a", "a-configured-secret")).to.be.false;
		});

		it("Should refuse a caller who provides nothing.", function () {
			for (const provided of [undefined, null, "", ["a-configured-secret"], 12]) {
				expect(Secrets.matches(provided, "a-configured-secret"), JSON.stringify(provided)).to.be.false;
			}
		});

		it("Should refuse everyone when no secret is configured.", function () {
			for (const expected of [undefined, null, ""]) {
				for (const provided of [undefined, null, ""]) {
					expect(Secrets.matches(provided, expected), JSON.stringify([provided, expected])).to.be.false;
				}
			}
		});
	});

	describe("#problemsIn", function () {
		const good = {
			AUTOTEST_SECRET: "3f9c2b7e41d8a6059e7c1b4f",
			API_TOKENS: "elms:8d1f0a6c2e9b47537a1c, dashboard:5b7e9c0d3a1f48266e4d",
			GH_BOT_TOKEN: "token ghp_0123456789",
			GH_CLIENT_SECRET: "0123456789abcdef",
			GH_DOCKER_TOKEN: "ghp_abcdef",
			CLASSLIST_PASSWORD: "issued-elsewhere",
			DB_URL: "mongodb://admin:5e2a9c7b1d4f@db:27017/?authMechanism=DEFAULT",
		};

		it("Should find nothing wrong with real values.", function () {
			expect(Secrets.problemsIn(good)).to.deep.equal([]);
		});

		it("Should require the AutoTest secret, and require it to be long.", function () {
			for (const value of [undefined, null, "", "fifteen-chars-x"]) {
				const problems = Secrets.problemsIn({ ...good, AUTOTEST_SECRET: value });
				expect(problems, JSON.stringify(value)).to.have.length(1);
				expect(problems[0]).to.contain("AUTOTEST_SECRET");
			}
		});

		it("Should require each export token to be long, and never repeat a value in its answer.", function () {
			const problems = Secrets.problemsIn({ ...good, API_TOKENS: "elms:8d1f0a6c2e9b47537a1c,dashboard:tooshort" });
			expect(problems).to.have.length(1);
			expect(problems[0]).to.contain("API_TOKENS");
			expect(problems[0]).to.not.contain("tooshort");
		});

		it("Should allow the optional and externally issued values to be unset or short.", function () {
			const problems = Secrets.problemsIn({ AUTOTEST_SECRET: good.AUTOTEST_SECRET, GH_DOCKER_TOKEN: "", CLASSLIST_PASSWORD: "pw" });
			expect(problems).to.deep.equal([]);
		});

		it("Should refuse every value .env.sample ships with.", function () {
			// read from the sample itself, so a placeholder added or changed there has to be handled here
			const sample = fs.readFileSync(path.resolve(__dirname, "../../../../.env.sample"), "utf8");
			for (const name of Object.keys(good)) {
				const shipped = new RegExp("^(?:# )?" + name + "=(.+)$", "m").exec(sample);
				expect(shipped, "setup: .env.sample has a value for " + name).to.not.be.null;
				const problems = Secrets.problemsIn({ ...good, [name]: shipped[1] });
				expect(problems.length, name).to.be.greaterThan(0);
				expect(problems[0], name).to.contain(name);
			}
		});
	});
});
