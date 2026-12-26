import { randomUUID } from "node:crypto";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
	type AuthInfo,
	type McpRequestContext,
	McpServer,
	ProtocolError,
	ProtocolErrorCode,
	ResourceNotFoundError,
	ResourceTemplate,
	createMcpHandler,
} from "@modelcontextprotocol/server";
import express, { type Request, type Response } from "express";
import { bearerAuthMiddleware } from "./auth.js";
import { httpSecurityMiddleware } from "./http-security.js";
import { logger } from "./logger.js";
import { confirmEdit, withNotAskedNote } from "./tools/confirm.js";
import type { ToolRegistry } from "./tools/index.js";
import {
	type Access,
	type AccessOptions,
	RefusalLog,
	type TierTokens,
	hasTokens,
	resolveAccess,
	toolAllowed,
} from "./tools/tiers.js";
import type {
	CompletionDefinition,
	ResourceDefinition,
} from "./tools/types.js";
import { WRITTEN_META_KEY } from "./tools/vault-tools.js";
import { AccessRefusal, CallerError } from "./vault/vault-service.js";

/** JSON-RPC internal-error code (per the spec). */
const JSONRPC_INTERNAL_ERROR = -32603;
/** JSON-RPC implementation-defined server error, used for the rate limit. */
const JSONRPC_RATE_LIMITED = -32000;

/** The protocol's limit on suggestions in one `completion/complete` result. */
const MAX_COMPLETION_VALUES = 100;

/** Audit-line labels for resource requests, which name no tool. */
const RESOURCE_LIST = "resources/list";
const RESOURCE_READ = "resources/read";

/** Server-assigned per-request id; any client-supplied value is replaced. */
const REQUEST_ID_HEADER = "x-obaass-request-id";
/** Shape a gateway-supplied correlation id must have to be recorded. */
const UPSTREAM_REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * JSON-RPC messages per minute allowed to each non-`full` access level, across
 * all its clients. Every message in a batch counts.
 */
export const RESTRICTED_REQUESTS_PER_MINUTE = 120;
const RATE_WINDOW_MS = 60_000;

export interface McpAppOptions {
	/** Configured bearer tokens. With any set, every MCP request needs one. */
	tokens?: TierTokens;
	/** MCP_ALLOW_UNAUTHENTICATED with no token: serve the anonymous read set. */
	anonymous?: boolean;
	/** Header a gateway may send with its own request id (correlation only). */
	upstreamRequestIdHeader?: string;
	/** Messages per minute for each non-`full` access level; defaults to RESTRICTED_REQUESTS_PER_MINUTE. */
	restrictedRequestsPerMinute?: number;
}

const KNOWN_APP_OPTIONS: ReadonlySet<string> = new Set([
	"tokens",
	"anonymous",
	"upstreamRequestIdHeader",
	"restrictedRequestsPerMinute",
]);

interface CallIds {
	requestId: string;
	upstreamRequestId?: string;
}

/** First protocol revision whose tool results may hold `resource_link` blocks. */
const RESOURCE_LINK_SINCE = "2025-06-18";

/**
 * Whether the client's protocol revision has `resource_link`. Clients send the
 * version header from that same revision on, so a 2025-era request without it
 * is older, and may reject a whole result over an unknown content type.
 */
function acceptsResourceLinks(ctx: McpRequestContext): boolean {
	if (ctx.era === "modern") return true;
	const version = ctx.requestInfo?.headers.get("mcp-protocol-version");
	return !!version && version >= RESOURCE_LINK_SINCE;
}

/** Fixed-window request counter per access level. */
class RateLimiter {
	private windows = new Map<Access, { start: number; count: number }>();

	constructor(
		private readonly cap: number,
		private readonly now: () => number = Date.now,
	) {}

	/** Counts `messages` JSON-RPC messages, so one batch POST cannot carry 100 calls as one. */
	allow(access: Access, messages: number): boolean {
		const now = this.now();
		let window = this.windows.get(access);
		if (!window || now - window.start >= RATE_WINDOW_MS) {
			window = { start: now, count: 0 };
			this.windows.set(access, window);
		}
		window.count += messages;
		return window.count <= this.cap;
	}
}

function callIds(
	headers: Headers | undefined,
	upstreamHeader: string | undefined,
): CallIds {
	const requestId = headers?.get(REQUEST_ID_HEADER) ?? "unassigned";
	const upstream = upstreamHeader ? headers?.get(upstreamHeader) : undefined;
	return upstream && UPSTREAM_REQUEST_ID.test(upstream)
		? { requestId, upstreamRequestId: upstream }
		: { requestId };
}

/** Out-of-tier `tools/call` names in a parsed JSON-RPC body (single or batch). */
function outOfTierCalls(body: unknown, access: Access | undefined): string[] {
	const messages = Array.isArray(body) ? body : [body];
	return messages.flatMap((message) => {
		const m = message as { method?: unknown; params?: { name?: unknown } };
		const name = m?.method === "tools/call" ? m.params?.name : undefined;
		return typeof name === "string" && !toolAllowed(access, name) ? [name] : [];
	});
}

export function createMcpApp(
	registry: ToolRegistry,
	mcpPath: string,
	options: McpAppOptions = {},
) {
	// An unrecognized key (such as the retired `authToken`) would otherwise be
	// ignored and leave the endpoint without authentication.
	const unknownKeys = Object.keys(options).filter(
		(key) => !KNOWN_APP_OPTIONS.has(key),
	);
	if (unknownKeys.length > 0) {
		throw new Error(
			`createMcpApp: unknown option(s) ${unknownKeys.join(", ")}; expected ${[...KNOWN_APP_OPTIONS].join(", ")}`,
		);
	}
	const accessOptions: AccessOptions = {
		tokens: options.tokens ?? {},
		anonymous: options.anonymous,
	};
	const refusals = new RefusalLog(
		new Set([...registry.getToolNames(), RESOURCE_LIST, RESOURCE_READ]),
	);
	const flushTimer = setInterval(() => refusals.flush(), RATE_WINDOW_MS);
	flushTimer.unref();
	const cap =
		options.restrictedRequestsPerMinute ?? RESTRICTED_REQUESTS_PER_MINUTE;
	if (!Number.isInteger(cap) || cap < 1) {
		throw new Error(
			"createMcpApp: restrictedRequestsPerMinute must be a positive integer",
		);
	}
	const limiter = new RateLimiter(cap);

	const app = express();
	app.use(httpSecurityMiddleware());
	app.use(mcpPath, (req, _res, next) => {
		req.headers[REQUEST_ID_HEADER] = randomUUID();
		next();
	});
	// Before body parsing so an unauthenticated request never reaches the parser.
	if (hasTokens(accessOptions.tokens)) {
		app.use(mcpPath, bearerAuthMiddleware(accessOptions.tokens));
	}
	app.use(express.json());
	const onerror = (error: Error) => {
		logger.error("MCP request handling failed", { error: error.message });
	};
	// Fresh server per request for both 2026-07-28 and older stateless clients.
	const handler = createMcpHandler(
		(ctx: McpRequestContext) =>
			createServer(
				registry,
				resolveAccess(accessOptions, ctx.authInfo),
				callIds(ctx.requestInfo?.headers, options.upstreamRequestIdHeader),
				refusals,
				acceptsResourceLinks(ctx),
			),
		{
			legacy: "stateless",
			// This app publishes no events; do not retain idle subscription streams.
			maxSubscriptions: 0,
			onerror,
		},
	);
	const nodeHandler = toNodeHandler(handler, { onerror });
	// Keep express.json's existing body limit and pass its consumed body explicitly.
	app.post(mcpPath, (req: Request, res: Response) => {
		const auth = (req as Request & { auth?: AuthInfo }).auth;
		const access = resolveAccess(accessOptions, auth);
		const requestId = String(req.headers[REQUEST_ID_HEADER]);
		const messages = Array.isArray(req.body) ? Math.max(req.body.length, 1) : 1;
		if (access && access !== "full" && !limiter.allow(access, messages)) {
			refusals.record(access, undefined, "rate_limited", requestId);
			res.status(429).json({
				jsonrpc: "2.0",
				error: {
					code: JSONRPC_RATE_LIMITED,
					message: `Rate limit exceeded for this access tier (${cap} messages per minute, shared by every client of the tier, batches counted per message); retry later.`,
				},
				id: null,
			});
			return;
		}
		// The SDK refuses an unregistered tool with no callback, so the audit
		// line for an out-of-tier call is taken from the parsed body here.
		for (const name of outOfTierCalls(req.body, access)) {
			refusals.record(access ?? "none", name, "out_of_tier", requestId);
		}
		return nodeHandler(req, res, req.body);
	});

	// GET-based SSE and session resumption remain unsupported; modern exchanges
	// and legacy stateless requests are served through POST.
	app.get(mcpPath, methodNotAllowed);
	app.delete(mcpPath, methodNotAllowed);

	const close = async () => {
		clearInterval(flushTimer);
		refusals.flush();
		await handler.close();
	};
	return { app, close };
}

function methodNotAllowed(_req: Request, res: Response): void {
	res.status(405).json({
		jsonrpc: "2.0",
		error: { code: JSONRPC_INTERNAL_ERROR, message: "Method not allowed." },
		id: null,
	});
}

/** Summarize an input object as a sorted key list, truncated — never dump values. */
function describeInputKeys(input: unknown): string {
	if (!input || typeof input !== "object") return "";
	const keys = Object.keys(input as Record<string, unknown>).sort();
	if (keys.length === 0) return "";
	const shown = keys.slice(0, 10);
	const suffix = keys.length > shown.length ? ", …" : "";
	return ` (args: ${shown.join(", ")}${suffix})`;
}

const FS_ERROR_TEXT: Readonly<Record<string, string>> = {
	ENOENT: "note or folder not found",
	ENOTDIR: "a path component is a file, not a folder",
	EISDIR: "the path is a folder, not a note",
	EEXIST: "a note already exists at that path",
	EACCES: "permission denied",
	EPERM: "permission denied",
};

function describeFsError(code: string): string {
	return FS_ERROR_TEXT[code] ?? `file system error (${code})`;
}

/**
 * Failure text for the caller and for the log. Restricted callers (and their
 * log lines) never see a raw message: a filesystem error embeds the absolute
 * vault path, and other errors can embed caller text or note content. Only
 * CallerError text is safe.
 */
function describeFailure(
	err: unknown,
	access: Access,
): { shown: string; logged: string } {
	const message = err instanceof Error ? err.message : String(err);
	if (access === "full" || err instanceof CallerError) {
		return { shown: message, logged: message };
	}
	const code = (err as NodeJS.ErrnoException | undefined)?.code;
	if (typeof code === "string") {
		return { shown: describeFsError(code), logged: code };
	}
	const name = err instanceof Error ? err.name : "Error";
	return { shown: `the call failed (${name})`, logged: name };
}

function errorResult(toolName: string, keys: string, message: string) {
	return {
		content: [
			{
				type: "text" as const,
				text: `Error in '${toolName}'${keys}: ${message}`,
			},
		],
		isError: true,
	};
}

function createServer(
	registry: ToolRegistry,
	access: Access | undefined,
	ids: CallIds,
	refusals: RefusalLog,
	resourceLinks: boolean,
): McpServer {
	const server = new McpServer({
		name: "obaass-mcp",
		version: "0.2.0",
	});
	// No valid access (auth configured, tier missing or unknown): register nothing.
	if (!access) return server;

	for (const tool of registry.getServedTools(access)) {
		server.registerTool(
			tool.name,
			{
				description: tool.description,
				inputSchema: tool.inputSchema,
				...(tool.outputSchema && { outputSchema: tool.outputSchema }),
				annotations: { readOnlyHint: tool.readOnly === true },
			},
			async (params, ctx) => {
				// Keys only, never values: they may carry secrets or note content.
				const keys = describeInputKeys(params);
				const fields = { tool: tool.name, tier: access, ...ids, args: keys };
				if (tool.readOnly) logger.debug("Dispatching read tool", fields);
				else logger.info("Dispatching write tool", fields);
				try {
					const args = params as Record<string, unknown>;
					let notAsked = false;
					let nothingToReplace = false;
					if (tool.confirm) {
						const question = await tool.confirm(args, { access });
						const { outcome, stop } = confirmEdit(question, ctx);
						if (outcome !== "not_needed") {
							// Never the question: it names a note.
							logger.info("Destructive edit confirmation", {
								...fields,
								outcome,
							});
						}
						if (stop) return stop;
						notAsked = outcome === "unsupported";
						nothingToReplace = outcome === "not_needed";
					}
					let result = await tool.handler(args, {
						access,
						...(nothingToReplace && { nothingToReplace }),
					});
					if (notAsked) result = withNotAskedNote(result);
					const written = result._meta?.[WRITTEN_META_KEY];
					if (access !== "full" && typeof written === "string") {
						// The one place a restricted write's target is recorded, so a misused
						// credential's writes can be reconstructed. Content is never logged.
						logger.info("Restricted write applied", {
							...fields,
							target: written,
						});
					}
					if (resourceLinks) return result;
					return {
						...result,
						content: result.content.filter((c) => c.type !== "resource_link"),
					};
				} catch (err) {
					if (err instanceof AccessRefusal) {
						// Refusal messages carry no path; the audit line carries the kind.
						refusals.record(access, tool.name, err.kind, ids.requestId);
						return errorResult(tool.name, keys, err.message);
					}
					const { shown, logged } = describeFailure(err, access);
					logger.error(`Tool '${tool.name}' failed`, {
						...fields,
						error: logged,
					});
					return errorResult(tool.name, keys, shown);
				}
			},
		);
	}

	const completions = registry.getServedCompletions(access);
	if (completions.length > 0) {
		registerCompletions(server, completions, access, ids);
	}
	const resources = registry.getServedResources(access);
	if (resources.length > 0) {
		// The SDK advertises listChanged by default; this app publishes no events.
		server.server.registerCapabilities({ resources: { listChanged: false } });
	}
	for (const resource of resources) {
		registerResource(server, resource, access, ids, refusals);
	}

	return server;
}

/**
 * Answers `completion/complete` directly, so the reply carries the full match
 * count and a failure follows this server's rules on what a caller may see.
 */
function registerCompletions(
	server: McpServer,
	completions: CompletionDefinition[],
	access: Access,
	ids: CallIds,
): void {
	server.server.registerCapabilities({ completions: {} });
	server.server.setRequestHandler("completion/complete", async (request) => {
		const { ref, argument } = request.params;
		const completion = completions.find(
			(c) =>
				ref.type === "ref/resource" &&
				c.uriTemplate === ref.uri &&
				c.argument === argument.name,
		);
		if (!completion) {
			throw new ProtocolError(
				ProtocolErrorCode.InvalidParams,
				"No completions for that reference and argument.",
			);
		}
		// Never the partial value: it names a note.
		const fields = { completion: completion.name, tier: access, ...ids };
		logger.debug("Dispatching completion request", fields);
		try {
			const matches = await completion.complete(argument.value, { access });
			return {
				completion: {
					values: matches.slice(0, MAX_COMPLETION_VALUES),
					total: matches.length,
					hasMore: matches.length > MAX_COMPLETION_VALUES,
				},
			};
		} catch (err) {
			const { shown, logged } = describeFailure(err, access);
			logger.error("Completion request failed", { ...fields, error: logged });
			throw new ProtocolError(ProtocolErrorCode.InternalError, shown);
		}
	});
}

/** Filesystem errors that mean no note is at the requested URI. */
const NO_NOTE_CODES: ReadonlySet<unknown> = new Set([
	"ENOENT",
	"ENOTDIR",
	"EISDIR",
]);

function registerResource(
	server: McpServer,
	resource: ResourceDefinition,
	access: Access,
	ids: CallIds,
	refusals: RefusalLog,
): void {
	// Resource requests have no isError result, so failures become JSON-RPC
	// errors, under the same rules on what a caller may see as tool failures.
	const run = async <T>(
		method: string,
		uri: string | undefined,
		serve: () => Promise<T>,
	): Promise<T> => {
		// Never the URI: it names a note.
		const fields = { method, tier: access, ...ids };
		logger.debug("Dispatching resource request", fields);
		try {
			return await serve();
		} catch (err) {
			if (err instanceof AccessRefusal) {
				refusals.record(access, method, err.kind, ids.requestId);
				throw new ProtocolError(ProtocolErrorCode.InvalidParams, err.message);
			}
			const { shown, logged } = describeFailure(err, access);
			logger.error("Resource request failed", { ...fields, error: logged });
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			if (uri !== undefined && NO_NOTE_CODES.has(code)) {
				throw new ResourceNotFoundError(uri);
			}
			throw new ProtocolError(
				err instanceof CallerError
					? ProtocolErrorCode.InvalidParams
					: ProtocolErrorCode.InternalError,
				shown,
			);
		}
	};
	server.registerResource(
		resource.name,
		new ResourceTemplate(resource.uriTemplate, {
			list: () =>
				run(RESOURCE_LIST, undefined, async () => ({
					resources: await resource.list({ access }),
				})),
		}),
		{
			title: resource.title,
			description: resource.description,
			mimeType: resource.mimeType,
		},
		(uri, variables) =>
			run(RESOURCE_READ, uri.href, () =>
				resource.read(uri, variables, { access }),
			),
	);
}
