import { expect } from "chai";
import * as crypto from "crypto";
import "mocha";

import "@common/GlobalSpec"; // load first
import { WebhookSignature } from "@common/WebhookSignature";

/**
 * The check that tells a delivery from GitHub apart from a request anyone typed. Both the portal
 * (where deliveries arrive) and AutoTest (which acts on them) call this one function, so its
 * behaviour on every odd input is pinned here rather than through either server.
 */
describe("WebhookSignature", function () {
	const SECRET = "a-test-autotest-secret";
	const BODY = '{"zen":"Keep it logically awesome.","hook_id":1}';

	it("Should use the key GitHubActions registers on the hook: the hex SHA-256 of the AutoTest secret.", function () {
		// if these two ever disagree, every real delivery is refused
		const expected = crypto.createHash("sha256").update(SECRET, "utf8").digest("hex");
		expect(WebhookSignature.keyFor(SECRET)).to.equal(expected);
		expect(WebhookSignature.sign(BODY, SECRET)).to.equal(
			"sha256=" + crypto.createHmac("sha256", expected).update(BODY, "utf8").digest("hex")
		);
	});

	it("Should verify a sha256 signature over the exact body.", function () {
		const result = WebhookSignature.verify(BODY, { "x-hub-signature-256": WebhookSignature.sign(BODY, SECRET) }, SECRET);
		expect(result.verified).to.be.true;
	});

	it("Should verify the legacy sha1 header when it is the only one sent.", function () {
		const result = WebhookSignature.verify(BODY, { "x-hub-signature": WebhookSignature.sign(BODY, SECRET, "sha1") }, SECRET);
		expect(result.verified).to.be.true;
	});

	it("Should prefer sha256 when both headers are present, and not fall back to sha1 if it is wrong.", function () {
		const headers = { "x-hub-signature-256": "sha256=" + "0".repeat(64), "x-hub-signature": WebhookSignature.sign(BODY, SECRET, "sha1") };
		expect(WebhookSignature.verify(BODY, headers, SECRET).verified, "a valid sha1 must not rescue an invalid sha256").to.be.false;
	});

	it("Should refuse a body that differs by a single byte.", function () {
		const headers = { "x-hub-signature-256": WebhookSignature.sign(BODY, SECRET) };
		expect(WebhookSignature.verify(BODY + " ", headers, SECRET).verified).to.be.false;
		expect(WebhookSignature.verify(JSON.stringify(JSON.parse(BODY), null, 1), headers, SECRET).verified).to.be.false;
	});

	it("Should refuse a signature made with a different secret.", function () {
		const headers = { "x-hub-signature-256": WebhookSignature.sign(BODY, "some-other-secret") };
		expect(WebhookSignature.verify(BODY, headers, SECRET).verified).to.be.false;
	});

	it("Should refuse the raw AutoTest secret used as the HMAC key.", function () {
		// the hook's key is the hash of the secret, not the secret
		const direct = "sha256=" + crypto.createHmac("sha256", SECRET).update(BODY, "utf8").digest("hex");
		expect(WebhookSignature.verify(BODY, { "x-hub-signature-256": direct }, SECRET).verified).to.be.false;
	});

	it("Should refuse missing, empty and malformed signature headers.", function () {
		const valid = WebhookSignature.sign(BODY, SECRET);
		const cases: any[] = [
			{},
			{ "x-hub-signature-256": "" },
			{ "x-hub-signature-256": "sha256=" },
			{ "x-hub-signature-256": valid.replace("sha256=", "") },
			{ "x-hub-signature-256": valid.replace("sha256=", "sha1=") },
			{ "x-hub-signature-256": valid.toUpperCase() },
			{ "x-hub-signature-256": valid + "00" },
			{ "x-hub-signature-256": [valid, valid] },
			{ "X-Hub-Signature-256": valid }, // Node lower-cases header names; anything else is not a header
			null,
			undefined,
		];
		for (const headers of cases) {
			expect(WebhookSignature.verify(BODY, headers, SECRET).verified, JSON.stringify(headers)).to.be.false;
		}
	});

	it("Should refuse when there is no raw body to check.", function () {
		const headers = { "x-hub-signature-256": WebhookSignature.sign("", SECRET) };
		for (const body of ["", undefined, null, { zen: "parsed, not raw" }, 42]) {
			expect(WebhookSignature.verify(body, headers, SECRET).verified, String(body)).to.be.false;
		}
	});

	it("Should fail closed when the secret is not configured.", function () {
		// Config.getProp answers null for a missing key; that must not become a key anyone can compute
		for (const secret of [null, undefined, "", 0, {}]) {
			const headers = { "x-hub-signature-256": WebhookSignature.sign(BODY, String(secret ?? "")) };
			expect(WebhookSignature.verify(BODY, headers, secret).verified, String(secret)).to.be.false;
		}
	});

	it("Should never put the secret, the key or a digest in its detail.", function () {
		const good = WebhookSignature.sign(BODY, SECRET);
		const results = [
			WebhookSignature.verify(BODY, { "x-hub-signature-256": good }, SECRET),
			WebhookSignature.verify(BODY, { "x-hub-signature-256": "sha256=" + "a".repeat(64) }, SECRET),
			WebhookSignature.verify(BODY, {}, SECRET),
		];
		for (const result of results) {
			expect(result.detail).to.not.contain(SECRET);
			expect(result.detail).to.not.contain(WebhookSignature.keyFor(SECRET).substring(0, 8));
			expect(result.detail).to.not.contain(good.substring(7, 17));
			expect(result.detail).to.not.contain("aaaaaaaa");
		}
	});
});
