import type {
	CallToolResult,
	ReadResourceResult,
	Resource,
	Variables,
} from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { Access } from "./tiers.js";

/** Per-call context the server passes to every handler. */
export interface ToolContext {
	/** The caller's access; handlers that touch the vault pick their view from it. */
	access: Access;
}

export interface ToolDefinition {
	name: string;
	description: string;
	inputSchema: z.ZodObject;
	outputSchema?: z.ZodObject;
	/**
	 * True when the tool never changes vault or external state (sent to clients
	 * as `readOnlyHint`). Access tiers do not read this flag; they are allowlists
	 * in `tiers.ts`.
	 */
	readOnly?: true;
	handler: (
		params: Record<string, unknown>,
		ctx: ToolContext,
	) => Promise<CallToolResult>;
}

/** A family of read-only resources addressed by one RFC 6570 URI template. */
export interface ResourceDefinition {
	/** Checked against the resource allowlist in `tiers.ts`. */
	name: string;
	uriTemplate: string;
	title: string;
	description: string;
	mimeType: string;
	list: (ctx: ToolContext) => Promise<Resource[]>;
	/** `variables` are the raw matched values; the SDK does not percent-decode them. */
	read: (
		uri: URL,
		variables: Variables,
		ctx: ToolContext,
	) => Promise<ReadResourceResult>;
}

export interface ToolProvider {
	id: string;
	name: string;
	getTools(): ToolDefinition[];
	getResources?(): ResourceDefinition[];
}
