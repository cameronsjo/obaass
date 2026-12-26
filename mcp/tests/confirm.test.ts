import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { join } from "node:path";
import {
	Client,
	type ClientCapabilities,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config.js";
import type { BackupClient } from "../src/integrations/backup-client.js";
import { logger } from "../src/logger.js";
import { createMcpApp } from "../src/server.js";
import { BackupToolProvider } from "../src/tools/backup-tools.js";
import { quoteName } from "../src/tools/confirm.js";
import { ToolRegistry } from "../src/tools/index.js";
import { VaultToolProvider } from "../src/tools/vault-tools.js";
import { VaultService } from "../src/vault/vault-service.js";
import { cleanupVault, makeTempVault, writeVaultFile } from "./helpers.js";

/*
 * The confirm step over real HTTP: the SDK's own client is asked, answers, and
 * retries the call.
 */

const FULL_TOKEN = "f".repeat(64);
const LIMITED_TOKEN = "l".repeat(64);
const NOT_ASKED = /No confirmation was asked/;

type Action = "accept" | "decline" | "cancel";

let vaultPath: string;
let server: Server;
let closeMcp: () => Promise<void>;
let url: URL;
let clients: Client[];
/** Every question the client was shown. */
let questions: string[];
let head: string;

/** Runs in the client when it is asked, before it answers. */
type OnAsk = (round: number) => Promise<void> | void;

async function connect({
	answer,
	mode = "modern",
	token = FULL_TOKEN,
	elicitation = { form: {} },
	onAsk,
}: {
	/** Omit for a client that declares no elicitation support. */
	answer?: Action;
	mode?: "legacy" | "modern";
	token?: string;
	elicitation?: ClientCapabilities["elicitation"];
	onAsk?: OnAsk;
} = {}): Promise<Client> {
	const client = new Client(
		{ name: "confirm-test", version: "1.0.0" },
		{
			capabilities: answer ? { elicitation } : {},
			versionNegotiation: {
				mode: mode === "modern" ? { pin: "2026-07-28" } : "legacy",
			},
		},
	);
	if (answer) {
		client.setRequestHandler("elicitation/create", async (request) => {
			questions.push(request.params.message);
			await onAsk?.(questions.length);
			return answer === "accept"
				? { action: "accept", content: {} }
				: { action: answer };
		});
	}
	await client.connect(
		new StreamableHTTPClientTransport(url, {
			requestInit: { headers: { authorization: `Bearer ${token}` } },
		}),
	);
	clients.push(client);
	return client;
}

async function call(
	client: Client,
	name: string,
	args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
	const result = await client.callTool({ name, arguments: args });
	const blocks = result.content as Array<{ type: string; text?: string }>;
	return {
		isError: result.isError === true,
		text: blocks.map((b) => b.text ?? "").join("\n"),
	};
}

/** A note's text, or null when there is no such note. */
async function note(rel: string): Promise<string | null> {
	return readFile(join(vaultPath, rel), "utf-8").catch(() => null);
}

const git = (...args: string[]) =>
	execFileSync(
		"git",
		[
			"-C",
			vaultPath,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"-c",
			"commit.gpgsign=false",
			"-c",
			"core.hooksPath=/dev/null",
			...args,
		],
		{ encoding: "utf-8" },
	).trim();

beforeEach(async () => {
	clients = [];
	questions = [];
	vaultPath = await makeTempVault();
	await writeVaultFile(vaultPath, "note.md", "backed up");
	git("init", "-q");
	git("add", ".");
	git("commit", "-q", "-m", "backup");
	head = git("rev-parse", "HEAD");
	await writeVaultFile(vaultPath, "note.md", "current");
	await writeVaultFile(vaultPath, "taken.md", "already here");
	await writeVaultFile(vaultPath, "links.md", "see [[note]]");

	const registry = new ToolRegistry();
	registry.register(
		new VaultToolProvider(new VaultService(vaultPath), {
			vaultPath,
		} as Config),
	);
	registry.register(
		new BackupToolProvider({} as unknown as BackupClient, vaultPath),
	);
	const mcp = createMcpApp(registry, "/mcp", {
		tokens: { full: FULL_TOKEN, limited: LIMITED_TOKEN },
	});
	closeMcp = mcp.close;
	server = await new Promise<Server>((resolve) => {
		const s = mcp.app.listen(0, "127.0.0.1", () => resolve(s));
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("no port");
	url = new URL(`http://127.0.0.1:${address.port}/mcp`);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(clients.map((c) => c.close()));
	await closeMcp();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	await cleanupVault(vaultPath);
});

/** Each destructive call, its question, and how to see whether it ran. */
const EDITS = [
	{
		label: "delete_note",
		tool: "delete_note",
		args: () => ({ path: "note.md" }),
		question: () => "Delete 'note.md'? This is permanent.",
		ran: async () => (await note("note.md")) === null,
	},
	{
		label: "delete (deprecated alias)",
		tool: "delete",
		args: () => ({ path: "note.md" }),
		question: () => "Delete 'note.md'? This is permanent.",
		ran: async () => (await note("note.md")) === null,
	},
	{
		label: "rename",
		tool: "rename",
		args: () => ({ oldPath: "note.md", newPath: "moved.md" }),
		question: () =>
			"Move 'note.md' to 'moved.md'? Links to it in other notes will be updated.",
		ran: async () => (await note("moved.md")) === "current",
	},
	{
		label: "rename onto an existing note",
		tool: "rename",
		args: () => ({
			oldPath: "note.md",
			newPath: "taken.md",
			updateLinks: false,
		}),
		question: () =>
			"Move 'note.md' to 'taken.md'? This replaces the note already there.",
		ran: async () => (await note("taken.md")) === "current",
	},
	{
		label: "create_note with overwrite",
		tool: "create_note",
		args: () => ({ path: "note.md", content: "new", overwrite: true }),
		question: () =>
			"Replace the note 'note.md'? Its current text will be lost.",
		ran: async () => (await note("note.md")) === "new",
	},
	{
		label: "backup_restore",
		tool: "backup_restore",
		args: () => ({ commit: head, path: "note.md" }),
		question: () =>
			`Restore 'note.md' from backup ${head}? The current version will be replaced.`,
		ran: async () => (await note("note.md")) === "backed up",
	},
];

describe.each(EDITS)("confirming $label", (edit) => {
	it("asks once, and runs after accept", async () => {
		const client = await connect({ answer: "accept" });
		const { isError, text } = await call(client, edit.tool, edit.args());
		expect(isError).toBe(false);
		expect(text).not.toMatch(NOT_ASKED);
		expect(questions).toEqual([edit.question()]);
		expect(await edit.ran()).toBe(true);
	});

	it.each([
		["decline", /declined, so nothing was changed/],
		["cancel", /closed without an answer, so nothing was changed/],
	] as const)("changes nothing after %s", async (answer, message) => {
		const client = await connect({ answer });
		const { isError, text } = await call(client, edit.tool, edit.args());
		expect(isError).toBe(true);
		expect(text).toMatch(message);
		expect(questions).toHaveLength(1);
		expect(await edit.ran()).toBe(false);
		expect(await note("note.md")).toBe("current");
		expect(await note("taken.md")).toBe("already here");
	});

	it.each(["modern", "legacy"] as const)(
		"runs, and says nobody was asked, for a %s client without elicitation",
		async (mode) => {
			const client = await connect({ mode });
			const { isError, text } = await call(client, edit.tool, edit.args());
			expect(isError).toBe(false);
			expect(text).toMatch(NOT_ASKED);
			expect(await edit.ran()).toBe(true);
		},
	);
});

describe("when a client can be asked", () => {
	it("treats an empty elicitation capability as form support", async () => {
		const client = await connect({ answer: "decline", elicitation: {} });
		await call(client, "delete_note", { path: "note.md" });
		expect(questions).toHaveLength(1);
		expect(await note("note.md")).toBe("current");
	});

	it("does not ask a client that supports only URL elicitation", async () => {
		const client = await connect({
			answer: "decline",
			elicitation: { url: {} },
		});
		const { text } = await call(client, "delete_note", { path: "note.md" });
		expect(text).toMatch(NOT_ASKED);
		expect(questions).toEqual([]);
		expect(await note("note.md")).toBeNull();
	});

	it("does not ask a 2025-era client that declares elicitation, which this stateless server cannot reach", async () => {
		const client = await connect({ answer: "decline", mode: "legacy" });
		const { isError, text } = await call(client, "delete_note", {
			path: "note.md",
		});
		expect(isError).toBe(false);
		expect(text).toMatch(NOT_ASKED);
		expect(questions).toEqual([]);
	});
});

describe("calls that destroy nothing are not asked about", () => {
	it.each([
		["create_note", { path: "fresh.md", content: "x" }],
		["create_note", { path: "fresh.md", content: "x", overwrite: true }],
		["append_to_note", { path: "note.md", content: "more" }],
		["set_frontmatter", { path: "note.md", properties: { a: 1 } }],
		["read_note", { path: "note.md" }],
	])("%s %o", async (tool, args) => {
		const client = await connect({ answer: "decline" });
		const { isError, text } = await call(client, tool, args);
		expect(isError).toBe(false);
		expect(text).not.toMatch(NOT_ASKED);
		expect(questions).toEqual([]);
	});

	it.each([
		["delete_note", { path: "missing.md" }],
		["delete_note", { path: ".obsidian/app.json" }],
		["delete_note", { path: "../outside.md" }],
		["rename", { oldPath: "missing.md", newPath: "b.md" }],
		["rename", { oldPath: "note.md", newPath: ".git/config" }],
		["delete_note", { path: "folder" }],
		["create_note", { path: "folder", content: "x", overwrite: true }],
		["rename", { oldPath: "note.md", newPath: "folder" }],
		["rename", { oldPath: "folder", newPath: "note.md" }],
		["create_note", { path: ".git/config", content: "x", overwrite: true }],
		["backup_restore", { commit: "--force", path: "note.md" }],
	])("%s %o fails without a question", async (tool, args) => {
		await mkdir(join(vaultPath, ".obsidian"));
		await writeVaultFile(vaultPath, "folder/inner.md", "inner");
		await writeFile(join(vaultPath, ".obsidian/app.json"), "{}");
		const config = await note(".git/config");
		const client = await connect({ answer: "accept" });
		const { text } = await call(client, tool, args);
		expect(text).toMatch(/^Error/);
		expect(questions).toEqual([]);
		expect(await note(".git/config")).toBe(config);
		expect(await note(".obsidian/app.json")).toBe("{}");
		expect(await note("note.md")).toBe("current");
		expect(await note("folder/inner.md")).toBe("inner");
	});

	it("backup_restore of a note the backup does not hold fails without a question", async () => {
		const client = await connect({ answer: "accept" });
		const { isError, text } = await call(client, "backup_restore", {
			commit: head,
			path: "taken.md",
		});
		expect(isError).toBe(true);
		expect(text).toMatch(/'taken\.md' is not in backup/);
		expect(questions).toEqual([]);
		expect(await note("taken.md")).toBe("already here");
	});

	it("refuses overwrite for limited without a question", async () => {
		const client = await connect({ answer: "accept", token: LIMITED_TOKEN });
		const { isError, text } = await call(client, "create_note", {
			path: "note.md",
			content: "x",
			overwrite: true,
		});
		expect(isError).toBe(true);
		expect(text).toMatch(/overwrite is not permitted/);
		expect(questions).toEqual([]);
		expect(await note("note.md")).toBe("current");
	});
});

describe("things that can still be asked about", () => {
	it("a note missing from the vault but held in the backup", async () => {
		await rm(join(vaultPath, "note.md"));
		const client = await connect({ answer: "accept" });
		await call(client, "backup_restore", { commit: head, path: "note.md" });
		expect(questions).toHaveLength(1);
		expect(await note("note.md")).toBe("backed up");
	});

	it("moving a folder", async () => {
		await writeVaultFile(vaultPath, "folder/inner.md", "inner");
		const client = await connect({ answer: "accept" });
		await call(client, "rename", { oldPath: "folder", newPath: "moved" });
		expect(questions).toHaveLength(1);
		expect(await note("moved/inner.md")).toBe("inner");
	});

	it("deleting a link to a folder, which removes only the link", async () => {
		await writeVaultFile(vaultPath, "folder/inner.md", "inner");
		await symlink(join(vaultPath, "folder"), join(vaultPath, "link"));
		const client = await connect({ answer: "accept" });
		await call(client, "delete_note", { path: "link" });
		expect(questions).toEqual(["Delete 'link'? This is permanent."]);
		expect(await note("link/inner.md")).toBeNull();
		expect(await note("folder/inner.md")).toBe("inner");
	});
});

describe("the vault changes while the prompt is open", () => {
	it.each(["decline", "cancel"] as const)(
		"%s writes nothing when the note was deleted meanwhile",
		async (answer) => {
			const client = await connect({
				answer,
				onAsk: () => rm(join(vaultPath, "note.md")),
			});
			const { isError, text } = await call(client, "create_note", {
				path: "note.md",
				content: "rejected",
				overwrite: true,
			});
			expect(isError).toBe(true);
			expect(text).toMatch(/nothing was changed/);
			expect(await note("note.md")).toBeNull();
		},
	);

	it("never replaces, unasked, a note that appears after the check", async () => {
		const createFile = VaultService.prototype.createFile;
		vi.spyOn(VaultService.prototype, "createFile").mockImplementationOnce(
			async function (this: VaultService, path, content) {
				await writeVaultFile(vaultPath, path, "someone else's");
				return createFile.call(this, path, content);
			},
		);
		const client = await connect({ answer: "accept" });
		const args = { path: "fresh.md", content: "mine", overwrite: true };
		const first = await call(client, "create_note", args);
		expect(first.isError).toBe(true);
		expect(first.text).toMatch(/appeared at that path/);
		expect(questions).toEqual([]);
		expect(await note("fresh.md")).toBe("someone else's");

		await call(client, "create_note", args);
		expect(questions).toHaveLength(1);
		expect(await note("fresh.md")).toBe("mine");
	});
});

describe("an answer counts only for the question it was given to", () => {
	it("asks again when a note appears at the destination before the answer", async () => {
		const client = await connect({
			answer: "accept",
			onAsk: async (round) => {
				if (round === 1) await writeVaultFile(vaultPath, "moved.md", "late");
			},
		});
		await call(client, "rename", {
			oldPath: "note.md",
			newPath: "moved.md",
			updateLinks: false,
		});
		expect(questions).toEqual([
			"Move 'note.md' to 'moved.md'?",
			"Move 'note.md' to 'moved.md'? This replaces the note already there.",
		]);
		expect(await note("moved.md")).toBe("current");
	});

	it("asks, rather than deletes, when an accept arrives with no question behind it", async () => {
		const response = await fetch(url, {
			method: "POST",
			headers: {
				authorization: `Bearer ${FULL_TOKEN}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": "2026-07-28",
				"mcp-method": "tools/call",
				"mcp-name": "delete_note",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "delete_note",
					arguments: { path: "note.md" },
					inputResponses: { confirm: { action: "accept", content: {} } },
					_meta: {
						"io.modelcontextprotocol/protocolVersion": "2026-07-28",
						"io.modelcontextprotocol/clientInfo": {
							name: "raw",
							version: "1",
						},
						"io.modelcontextprotocol/clientCapabilities": {
							elicitation: { form: {} },
						},
					},
				},
			}),
		});
		expect(await response.text()).toContain("input_required");
		expect(await note("note.md")).toBe("current");
	});
});

describe("the audit line", () => {
	it.each([
		["accept", ["asked", "accepted"]],
		["decline", ["asked", "declined"]],
		["cancel", ["asked", "dismissed"]],
		[undefined, ["unsupported"]],
	] as const)(
		"records %s without naming the note",
		async (answer, expected) => {
			const info = vi.spyOn(logger, "info");
			const client = await connect({ answer });
			await call(client, "delete_note", { path: "note.md" });
			const lines = info.mock.calls.filter(
				([message]) => message === "Destructive edit confirmation",
			);
			expect(
				lines.map(([, fields]) => (fields as { outcome: string }).outcome),
			).toEqual(expected);
			expect(JSON.stringify(info.mock.calls)).not.toContain("note.md");
		},
	);
});

describe("quoteName", () => {
	it("keeps an ordinary name as it is", () => {
		expect(quoteName("Projects/Café 計画 👩‍💻.md")).toBe(
			"'Projects/Café 計画 👩‍💻.md'",
		);
	});

	it("escapes characters that could add a line or hide text", () => {
		expect(quoteName("a\nb\u0007\u2028\u202Ec.md")).toBe(
			"'a\\u000ab\\u0007\\u2028\\u202ec.md'",
		);
	});
});
