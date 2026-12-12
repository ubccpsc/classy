import * as crypto from "crypto";

/**
 * Outcome of a webhook signature check.
 */
export interface WebhookSignatureResult {
	verified: boolean;
	/**
	 * Outcome details. Should not contain keys or secrets.
	 */
	detail: string;
}

/**
 * Verifies the HMAC signature GitHub attaches to each webhook delivery.
 *
 * https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
 *
 * GitHub signs the exact bytes it sent, so the check needs the body as received. A parsed and
 * re-serialised body does not work.
 */
export class WebhookSignature {
	/**
	 * The secret registered on each webhook (see GitHubActions.addWebhook / updateWebhook): the
	 * SHA-256 of the AutoTest secret.
	 */
	public static keyFor(autotestSecret: string): string {
		return crypto.createHash("sha256").update(autotestSecret, "utf8").digest("hex");
	}

	/**
	 * The signature header GitHub would send for this body. This is for testing and tools,
	 * verification does not use it.
	 */
	public static sign(rawBody: string, autotestSecret: string, algorithm: "sha256" | "sha1" = "sha256"): string {
		const key = WebhookSignature.keyFor(autotestSecret);
		return algorithm + "=" + crypto.createHmac(algorithm, key).update(rawBody, "utf8").digest("hex");
	}

	/**
	 * @param rawBody the request body exactly as received
	 * @param headers the request headers, lower-cased (as Node provides them)
	 * @param autotestSecret the configured AutoTest secret
	 * @returns {WebhookSignatureResult} whether it verified, and why not if it did not
	 */
	public static verify(rawBody: unknown, headers: { [name: string]: unknown }, autotestSecret: unknown): WebhookSignatureResult {
		// GitHub sends both; sha256 is current, sha1 is the legacy header older GHE still uses
		const sha256Header = headers?.["x-hub-signature-256"];
		const sha1Header = headers?.["x-hub-signature"];
		const headersSeen = "sha256Header: " + (typeof sha256Header === "string") + "; sha1Header: " + (typeof sha1Header === "string");

		const algorithm = typeof sha256Header === "string" ? "sha256" : "sha1";
		const provided = typeof sha256Header === "string" ? sha256Header : sha1Header;

		if (typeof provided !== "string" || provided.length === 0) {
			return { verified: false, detail: "no signature header present; " + headersSeen };
		}

		if (typeof rawBody !== "string" || rawBody.length === 0) {
			// the content type parser did not run, or ran on a body it could not retain
			return { verified: false, detail: "raw body unavailable; " + headersSeen };
		}

		if (typeof autotestSecret !== "string" || autotestSecret.length === 0) {
			// fail closed: an unset secret must not become a key anyone can compute
			return { verified: false, detail: "autotestSecret is not configured; " + headersSeen };
		}

		try {
			const computed = WebhookSignature.sign(rawBody, autotestSecret, algorithm);
			const providedBuffer = Buffer.from(provided, "utf8");
			const computedBuffer = Buffer.from(computed, "utf8");
			// timingSafeEqual throws on a length mismatch, so the lengths are compared first; the
			// expected length is public (it follows from the algorithm), so that leaks nothing
			const verified = providedBuffer.length === computedBuffer.length && crypto.timingSafeEqual(providedBuffer, computedBuffer) === true;

			return { verified: verified, detail: "algorithm: " + algorithm + "; rawBodyLen: " + rawBody.length + "; " + headersSeen };
		} catch (err) {
			return { verified: false, detail: "ERROR computing HMAC: " + err.message };
		}
	}
}
