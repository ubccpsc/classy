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
	 * A plugin's override replaces the base file's database image, so one left behind on an older
	 * version would start that version on the newer one's data folder, which MongoDB refuses to do.
	 * CI is included so the tests run against the version a deployment runs.
	 */
	it("Should run the same MongoDB version in every compose file and on CI.", function () {
		const images: { [file: string]: string[] } = {};
		for (const file of [...composeFiles(), ".circleci/config.yml"]) {
			// e.g. `image: mongo:8.0.40`, or `- image: mongo:8.0.40` on CI
			images[file] = fs.readFileSync(root + "/" + file, "utf8").match(/\bimage:\s*\S*mongo\S*/g) ?? [];
			images[file] = images[file].map((line) => line.replace(/^image:\s*/, ""));
		}
		const expected = images["docker-compose.yml"];
		expect(expected, "setup: the base file names one database image").to.have.length(1);
		expect(expected[0]).to.match(/^mongo:\d+\.\d+\.\d+$/, "an exact version, not a moving tag");
		for (const file of Object.keys(images)) {
			expect(images[file], file).to.deep.equal(expected);
		}
	});

	/**
	 * A bare `mongo` in a documented command means whatever is newest, and a newer server will not
	 * open a data folder written by an older one.
	 */
	it("Should name the deployed MongoDB version in every documented command that starts a database.", function () {
		const deployed = fs.readFileSync(root + "/docker-compose.yml", "utf8").match(/\bimage:\s*(mongo\S*)/)[1];
		const commands: string[] = [];
		for (const file of fs.readdirSync(root + "/docs", { recursive: true }) as string[]) {
			if (file.endsWith(".md")) {
				// e.g. `docker run -p 27017:27017 mongo:8.0.40`
				const found = fs.readFileSync(root + "/docs/" + file, "utf8").match(/docker run [^`\n]*\bmongo\b[^\s`]*/g) ?? [];
				commands.push(...found.map((command) => file + ": " + command));
			}
		}
		expect(commands, "setup: found the documented commands").to.have.length.greaterThan(3);
		for (const command of commands) {
			expect(command.endsWith(" " + deployed), command).to.equal(true);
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
	 * The data folder also holds the database's files and its backups. The portal is the service
	 * the internet reaches and it serves files from disk, so it is given only the two folders it
	 * uses: run output, which it only reads, and handbacks, which it also writes.
	 */
	it("Should mount only run output (read-only) and handbacks into the portal, not the whole data folder.", function () {
		for (const file of composeFiles()) {
			// the portal's service block: from its container_name to the next service
			const portal = fs
				.readFileSync(root + "/" + file, "utf8")
				.split(/^ {4}(?=\w+:\s*$)/m)
				.find((block) => /container_name: portal\b/.test(block));
			expect(portal, file + ": has a portal service").to.be.a("string");
			// every mount of the data folder or something in it, such as `- "${HOST_DIR}/runs:..."`, quoted or not
			const mounts = (portal.match(/^\s*-\s*["']?\$\{?HOST_DIR\b.*$/gm) ?? []).map((line) => line.replace(/^\s*-\s*|["'\s]/g, ""));
			expect(mounts.sort(), file).to.deep.equal([
				"${HOST_DIR}/handbacks:${PERSIST_DIR}/handbacks",
				"${HOST_DIR}/runs:${PERSIST_DIR}/runs:ro",
			]);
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
