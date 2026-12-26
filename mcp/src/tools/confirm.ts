/**
 * Asks the person before an edit removes, moves, or replaces a note.
 *
 * This protects against a model's mistake, not against a hostile client: the
 * answer arrives from the client, which could always claim "accept". Access
 * tiers (`tiers.ts`) are the control on what a credential may do.
 */
import { createHash } from "node:crypto";
import {
	CLIENT_CAPABILITIES_META_KEY,
	type CallToolResult,
	type ClientCapabilities,
	type InputRequiredResult,
	type ServerContext,
	inputRequired,
	inputResponse,
} from "@modelcontextprotocol/server";

const CONFIRM_KEY = "confirm";

/** How a confirmation ended; recorded on the audit line. */
export type ConfirmOutcome =
	| "asked"
	| "accepted"
	| "declined"
	| "dismissed"
	| "unsupported"
	| "not_needed";

export interface Confirmation {
	outcome: ConfirmOutcome;
	/** Set when the edit must not run now: return this result instead. */
	stop?: CallToolResult | InputRequiredResult;
}

const NOT_ASKED_NOTE = "No confirmation was asked: this client can't show one.";

/**
 * A caller-supplied name, quoted for a prompt. Line breaks, control characters,
 * and text-direction overrides are escaped so a name cannot add lines to the
 * question or hide part of itself.
 */
export function quoteName(name: string): string {
	const visible = name.replace(
		/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
	return `'${visible}'`;
}

/**
 * True when this request can carry a form question. Only the 2026-07-28
 * revision can: a 2025-era client is served statelessly here, so the server has
 * no channel to send it a question on.
 */
function canAsk(ctx: ServerContext): boolean {
	const envelope: Record<string, unknown> = { ...ctx.mcpReq.envelope };
	const capabilities = envelope[CLIENT_CAPABILITIES_META_KEY] as
		| ClientCapabilities
		| undefined;
	const elicitation = capabilities?.elicitation;
	// Per the spec, an empty `elicitation` object means form support.
	return !!elicitation && (!!elicitation.form || !elicitation.url);
}

/** Tells the caller that the edit it just made was not confirmed by anyone. */
export function withNotAskedNote(result: CallToolResult): CallToolResult {
	return {
		...result,
		content: [...result.content, { type: "text", text: NOT_ASKED_NOTE }],
	};
}

function stopped(text: string): CallToolResult {
	return { content: [{ type: "text", text }], isError: true };
}

/**
 * Asks `question`, or reads the answer when the client has retried the call with
 * one. A decline or cancel always stops the edit, even when there is no longer
 * anything to ask about (the note was deleted while the prompt was open). An
 * accept counts only for the question it was given to: if the vault
 * changed so that the question now reads differently (a note appeared at the
 * destination of a move, say), the person is asked again.
 */
export function confirmEdit(
	question: string | undefined,
	ctx: ServerContext,
): Confirmation {
	const answer = inputResponse(ctx.mcpReq.inputResponses, CONFIRM_KEY);
	if (answer.kind === "elicit") {
		if (answer.action === "decline") {
			return {
				outcome: "declined",
				stop: stopped(
					"The user declined, so nothing was changed. Do not retry unless they ask.",
				),
			};
		}
		if (answer.action === "cancel") {
			return {
				outcome: "dismissed",
				stop: stopped(
					"The confirmation was closed without an answer, so nothing was changed. Ask the user before you retry.",
				),
			};
		}
	}
	if (question === undefined) return { outcome: "not_needed" };
	if (!canAsk(ctx)) return { outcome: "unsupported" };

	// Not signed: a client that forged it could as easily send "accept".
	const questionId = createHash("sha256").update(question).digest("hex");
	if (
		answer.kind === "elicit" &&
		answer.action === "accept" &&
		ctx.mcpReq.requestState() === questionId
	) {
		return { outcome: "accepted" };
	}
	return {
		outcome: "asked",
		stop: inputRequired({
			inputRequests: {
				[CONFIRM_KEY]: inputRequired.elicit({
					message: question,
					// No fields: accepting the form is the answer.
					requestedSchema: { type: "object", properties: {} },
				}),
			},
			requestState: questionId,
		}),
	};
}
