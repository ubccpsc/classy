import { expect } from "chai";
import * as fs from "fs-extra";
import "mocha";
import * as path from "path";

import "@common/GlobalSpec"; // load first

/**
 * Checks on the compose files a deployment is built from.
 *
 * Docker publishes a port on every interface unless the mapping names an address, and a published
 * port is not covered by host firewall rules on the INPUT chain. Compose merges an override's
 * `ports` with the base file's rather than replacing them, so every compose file a deployment can
 * use is checked: the base file and each plugin's override.
 */
describe("Deployment configuration", function () {
	const root = path.resolve(__dirname, "../../../..");

	function composeFiles(): string[] {
		const files = ["docker-compose.yml"];
		for (const plugin of fs.readdirSync(root + "/plugins")) {
			const override = "plugins/" + plugin + "/docker/docker-compose.override.yml";
			if (fs.existsSync(root + "/" + override)) {
				files.push(override);
			}
		}
		return files;
	}

	it("Should publish the database port on the host's loopback address only.", function () {
		// the documented SSH-tunnel workflow connects to 127.0.0.1:27017 on the host
		const files = composeFiles();
		expect(files, "setup: found the plugin overrides").to.include("plugins/default/docker/docker-compose.override.yml");
		for (const file of files) {
			// port mappings to the container's 27017, such as `- "27017:27017"`, without the dash and quotes
			const lines = fs.readFileSync(root + "/" + file, "utf8").match(/^\s*-\s*["']?[\d.:]*:27017["']?\s*$/gm) ?? [];
			for (const mapping of lines.map((line) => line.replace(/[\s"'-]/g, ""))) {
				expect(mapping, file).to.equal("127.0.0.1:27017:27017");
			}
		}
	});

	/**
	 * AutoTest calls the portal's /portal/at routes on the internal network (BACKEND_URL), and they
	 * accept the shared AutoTest secret, which can record grades. Nothing outside needs them except
	 * the grading image routes the admin pages use, so the proxy answers the rest itself.
	 */
	it("Should not pass the portal's AutoTest routes through the public proxy, except the image routes.", function () {
		const files = ["packages/proxy/nginx.rconf.default"];
		for (const plugin of fs.readdirSync(root + "/plugins")) {
			if (fs.existsSync(root + "/plugins/" + plugin + "/nginx/nginx.rconf")) {
				files.push("plugins/" + plugin + "/nginx/nginx.rconf");
			}
		}
		expect(files, "setup: found the plugin configurations").to.include("plugins/default/nginx/nginx.rconf");
		// the body of a location block, e.g. `location = /portal/at { return 404; }`
		const location = (conf: string, match: string): string => {
			const start = conf.indexOf("location " + match + " {");
			return start < 0 ? null : conf.substring(start, conf.indexOf("}", start));
		};
		for (const file of files) {
			const conf = fs.readFileSync(root + "/" + file, "utf8");
			expect(location(conf, "= /portal/at"), file).to.contain("return 404;");
			expect(location(conf, "/portal/at/"), file).to.contain("return 404;");
			expect(location(conf, "/portal/at/docker/"), file).to.contain(
				'proxy_pass         "https://portal:<%= ENV["BACKEND_PORT"] %>/portal/at/docker/";'
			);
		}
	});

	/**
	 * The pages load some scripts and stylesheets from public CDNs. Each must name an exact version
	 * and carry an integrity hash, so that what a browser runs is the file that was reviewed: without
	 * them the CDN, or a new release of the package, decides what runs in an admin's session.
	 */
	it("Should load every script and stylesheet from another host at a fixed version, with an integrity hash.", function () {
		const html = root + "/packages/portal/frontend/html";
		let checked = 0;
		for (const page of fs.readdirSync(html).filter((name) => name.endsWith(".html"))) {
			const tags = fs.readFileSync(html + "/" + page, "utf8").match(/<(script|link)\b[^>]*\b(src|href)="https?:\/\/[^>]*>/g) ?? [];
			for (const tag of tags) {
				expect(tag, page + ": version").to.match(/[@/]\d+\.\d+\.\d+\//);
				expect(tag, page + ": integrity").to.match(/\bintegrity="sha384-[A-Za-z0-9+/]{64}"/);
				// a browser only checks the hash of a file from another host when the request is anonymous
				expect(tag, page + ": crossorigin").to.match(/\bcrossorigin="anonymous"/);
				checked++;
			}
		}
		expect(checked, "setup: found the tags").to.be.greaterThan(10);
	});
});
