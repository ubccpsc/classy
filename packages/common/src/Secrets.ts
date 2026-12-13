import * as crypto from "crypto";
import Config, { ConfigKey } from "./Config";

/**
 * Checks on shared secrets, such as AUTOTEST_SECRET: whether a caller presented one, and whether
 * the configured values are fit to be secrets.
 */
export class Secrets {
	/** The fewest characters a secret chosen for this deployment may have. */
	public static readonly MIN_LENGTH = 16;

	/**
	 * The placeholder values .env.sample ships with. Anyone can read them, so a configured value
	 * that contains one is not a secret (contains: GH_BOT_TOKEN and DB_URL wrap theirs in more text).
	 */
	private static readonly SAMPLES = [
		"longRandomString", // AUTOTEST_SECRET, API_TOKENS
		"anotherLongRandomString", // API_TOKENS
		"randomLongString", // CLASSLIST_PASSWORD
		"strongpasswd", // the database password, in DB_URL
		"d4951x...", // GH_BOT_TOKEN
		"1337secretTokenCharsHere...", // GH_CLIENT_SECRET
		"asb865...", // GH_DOCKER_TOKEN
	];

	/**
	 * Whether a caller provided the configured secret. Never true when no secret is configured.
	 *
	 * The digests are compared, not the values, so the comparison takes the same time whatever
	 * was provided and however long it is.
	 */
	public static matches(provided: unknown, expected: unknown): boolean {
		if (typeof provided !== "string" || typeof expected !== "string" || expected.length === 0) {
			return false;
		}
		const digest = (value: string) => crypto.createHash("sha256").update(value, "utf8").digest();
		return crypto.timingSafeEqual(digest(provided), digest(expected));
	}

	/**
	 * What is wrong with the secrets in a configuration, keyed as in .env; empty when nothing is.
	 * The messages name the variable and never contain its value.
	 *
	 * - AUTOTEST_SECRET is chosen for the deployment and required: it must be set, long enough,
	 *   and not a placeholder. So must each token in API_TOKENS, when there are any.
	 * - The others are issued elsewhere (GitHub, the classlist service) or optional, so their
	 *   length is not ours to judge and they may be unset: they must only not be a placeholder.
	 */
	public static problemsIn(env: { [name: string]: unknown }): string[] {
		const problems: string[] = [];
		const isPlaceholder = (value: string) => Secrets.SAMPLES.some((sample) => value.includes(sample));
		const isSet = (value: unknown): value is string => typeof value === "string" && value.length > 0;

		const chosen: Array<[string, unknown]> = [["AUTOTEST_SECRET", env.AUTOTEST_SECRET]];
		if (isSet(env.API_TOKENS)) {
			// consumer:token pairs, comma-separated (see ExportRoutes)
			for (const entry of env.API_TOKENS.split(",")) {
				chosen.push(["a token in API_TOKENS", entry.slice(entry.indexOf(":") + 1).trim()]);
			}
		}
		for (const [name, value] of chosen) {
			if (!isSet(value)) {
				problems.push(name + " is not set");
			} else if (isPlaceholder(value)) {
				problems.push(name + " is still the value from .env.sample");
			} else if (value.length < Secrets.MIN_LENGTH) {
				problems.push(name + " is shorter than " + Secrets.MIN_LENGTH + " characters");
			}
		}

		for (const name of ["GH_BOT_TOKEN", "GH_CLIENT_SECRET", "GH_DOCKER_TOKEN", "CLASSLIST_PASSWORD", "DB_URL"]) {
			const value = env[name];
			if (isSet(value) && isPlaceholder(value)) {
				problems.push(name + " still has the value from .env.sample");
			}
		}
		return problems;
	}

	/**
	 * problemsIn() for the configuration this process loaded.
	 */
	public static configProblems(): string[] {
		const config = Config.getInstance();
		const value = (key: ConfigKey): unknown => (config.hasProp(key) === true ? config.getProp(key) : undefined);
		return Secrets.problemsIn({
			AUTOTEST_SECRET: value(ConfigKey.autotestSecret),
			API_TOKENS: value(ConfigKey.apiTokens),
			GH_BOT_TOKEN: value(ConfigKey.githubBotToken),
			GH_CLIENT_SECRET: value(ConfigKey.githubClientSecret),
			GH_DOCKER_TOKEN: value(ConfigKey.githubDockerToken),
			CLASSLIST_PASSWORD: value(ConfigKey.classlist_password),
			DB_URL: value(ConfigKey.mongoUrl),
		});
	}
}
