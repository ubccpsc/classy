// biome-ignore-all lint/style/useFilenamingConvention: IREST is an interface name (the I-prefix convention this codebase uses), not camelCase or PascalCase

import type { FastifyInstance, FastifyRequest } from "fastify";

declare module "fastify" {
	interface FastifyRequest {
		/**
		 * The unparsed request body, stashed by the JSON content type parser in BackendServer.
		 *
		 * GitHub signs the exact bytes it sends, so the webhook signature check needs the original
		 * string; and so does AutoTest, which checks the same signature when the portal forwards it.
		 */
		rawBody?: string;
	}
}

/**
 * The request type Classy route handlers take.
 *
 * Fastify types params/body/querystring as `unknown` unless a route declares generics for them,
 * which would mean spelling out a type for each of the ~56 routes. This alias instead states the
 * shape they all actually have: string path parameters, an arbitrary JSON body, and single-valued
 * headers. That is enough for `req.params.delivId` and `req.headers.user` to type as `string`
 * rather than `any`, without per-route churn.
 *
 * `Body` is not declared; handlers that read a body cast it (`req.body as XTransport`).
 */
export type ClassyRequest = FastifyRequest<{
	Params: Record<string, string>;
	Querystring: Record<string, string>;
	Headers: Record<string, string>;
}>;

export default interface IREST {
	// NOTE: this used to take a restify.Server. Forks that implement this interface need to
	// update their signature once; the handler bodies are (req, res, next) => ... in both, but
	// the second argument is now a FastifyReply and the third is gone. See the route files in
	// server/common/ for what the ported handlers look like.
	registerRoutes(server: FastifyInstance): void;
}
