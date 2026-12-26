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
	/**
	 * True when the tool's `confirm` found nothing this call would destroy, so
	 * nobody was asked. A handler that can replace a note must then not replace
	 * one that has appeared since.
	 */
	nothingToReplace?: boolean;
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
	/**
	 * For a tool that can remove, move, or replace a note: the question to put to
	 * the person before the handler runs, or undefined when this call would
	 * destroy nothing. A path the handler would refuse should throw here, so
	 * nobody is asked about an edit that cannot happen.
	 */
	confirm?: (
		params: Record<string, unknown>,
		ctx: ToolContext,
	) => Promise<string | undefined>;
	handler: (
		params: Record<string, unknown>,
		ctx: ToolContext,
	) => Promise<CallToolResult>;
}

/** Suggestions for one variable of a resource URI template (`completion/complete`). */
export interface CompletionDefinition {
	/** Checked against the completion allowlist in `tiers.ts`. */
	name: string;
	/** The template a request must name in `ref.uri`, compared literally. */
	uriTemplate: string;
	argument: string;
	/** Every match, best first; the server applies the protocol's response cap. */
	complete: (partial: string, ctx: ToolContext) => Promise<string[]>;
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
	getCompletions?(): CompletionDefinition[];
	getResources?(): ResourceDefinition[];
}
