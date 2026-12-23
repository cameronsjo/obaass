import { rm } from "node:fs/promises";
import type { Server } from "node:http";
import { join } from "node:path";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config.js";
import { logger } from "../src/logger.js";
import { type McpAppOptions, createMcpApp } from "../src/server.js";
import { ToolRegistry } from "../src/tools/index.js";
import { completionAllowed } from "../src/tools/tiers.js";
import { rankPaths } from "../src/tools/vault-completions.js";
import { VaultToolProvider } from "../src/tools/vault-tools.js";
import { VaultService } from "../src/vault/vault-service.js";
import { cleanupVault, makeTempVault, writeVaultFile } from "./helpers.js";

const FULL_TOKEN = "f".repeat(64);
const LIMITED_TOKEN = "l".repeat(64);
const TOKENS = { tokens: { full: FULL_TOKEN, limited: LIMITED_TOKEN } };
const TEMPLATE = "vault:///{+path}";

type Mode = "legacy" | "modern";
const MODES: Mode[] = ["legacy", "modern"];

let vaultPath: string;
let server: Server;
let closeMcp: () => Promise<void>;
let port: number;
let clients: Client[];

async function start(options: McpAppOptions = {}): Promise<void> {
	const registry = new ToolRegistry();
	registry.register(
		new VaultToolProvider(new VaultService(vaultPath), {} as Config),
	);
	const { app, close } = createMcpApp(registry, "/mcp", options);
	closeMcp = close;
	await new Promise<void>((resolve) => {
		server = app.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("no port");
	port = address.port;
}

async function connect(token?: string, mode: Mode = "modern"): Promise<Client> {
	const client = new Client(
		{ name: "completions-test", version: "1.0.0" },
		{
			versionNegotiation: {
				mode: mode === "modern" ? { pin: "2026-07-28" } : "legacy",
			},
		},
	);
	await client.connect(
		new StreamableHTTPClientTransport(
			new URL(`http://127.0.0.1:${port}/mcp`),
			token
				? { requestInit: { headers: { authorization: `Bearer ${token}` } } }
				: {},
		),
	);
	clients.push(client);
	return client;
}

async function complete(
	client: Client,
	value: string,
	{ uri = TEMPLATE, name = "path" } = {},
) {
	const result = await client.complete({
		ref: { type: "ref/resource", uri },
		argument: { name, value },
	});
	return result.completion;
}

beforeEach(async () => {
	vaultPath = await makeTempVault();
	clients = [];
});

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(clients.map((client) => client.close()));
	await closeMcp?.();
	if (server?.listening)
		await new Promise<void>((resolve) => server.close(() => resolve()));
	await cleanupVault(vaultPath);
});

describe("rankPaths", () => {
	it("orders path prefix, name prefix, name substring, path substring, then subsequence", () => {
		const ranked = [
			"plan/zz-long-name.md",
			"work/plan-with-a-longer-name.md",
			"work/my-plan.md",
			"old-plans/x.md",
			"p/l/a/n.md",
		];
		expect(rankPaths("plan", [...ranked].reverse())).toEqual(ranked);
	});

	it("breaks ties by length, then by code-unit order", () => {
		expect(rankPaths("a", ["ab-long.md", "ac.md", "ab.md"])).toEqual([
			"ab.md",
			"ac.md",
			"ab-long.md",
		]);
	});

	it("drops paths that do not contain the characters in order", () => {
		expect(rankPaths("ba", ["ab.txt", "b/a.md"])).toEqual(["b/a.md"]);
	});

	it("matches the .md extension only when the partial has a dot", () => {
		const paths = ["foo.md", "docs/cmd/note.md"];
		expect(rankPaths("md", paths)).toEqual(["docs/cmd/note.md"]);
		expect(rankPaths("food", paths)).toEqual([]);
		expect(rankPaths("foo.md", paths)).toEqual(["foo.md"]);
	});

	it("ignores case and Unicode composition, and returns the stored spelling", () => {
		const nfd = "Cafe\u0301.md";
		expect(rankPaths("CAF\u00c9", [nfd])).toEqual([nfd]);
	});
});

describe("completion/complete", () => {
	it.each(MODES)("suggests note paths to a %s client", async (mode) => {
		await writeVaultFile(vaultPath, "Projects/My note.md", "x");
		await writeVaultFile(vaultPath, "daily-notes/2024.md", "x");
		await writeVaultFile(vaultPath, "Projects/image.png", "x");
		await start();
		const client = await connect(undefined, mode);

		expect(client.getServerCapabilities()?.completions).toBeDefined();
		expect(await complete(client, "proj")).toEqual({
			values: ["Projects/My note.md"],
			total: 1,
			hasMore: false,
		});
		expect((await complete(client, "dn24")).values).toEqual([
			"daily-notes/2024.md",
		]);
		expect((await complete(client, "")).total).toBe(2);
		expect((await complete(client, "zzz")).values).toEqual([]);
	});

	it("returns a path read_note accepts", async () => {
		await writeVaultFile(vaultPath, "C# notes/100% what?.md", "body text");
		await start();
		const client = await connect();
		const { values } = await complete(client, "what");
		const result = await client.callTool({
			name: "read_note",
			arguments: { path: values[0] },
		});
		expect(result.isError).not.toBe(true);
		expect(JSON.stringify(result.content)).toContain("body text");
	});

	it("caps values at 100 and reports the full count", async () => {
		for (let i = 0; i < 101; i++) {
			await writeVaultFile(vaultPath, `n${String(i).padStart(3, "0")}.md`, "");
		}
		await start();
		const client = await connect();
		const all = await complete(client, "n");
		expect(all.values).toHaveLength(100);
		expect(all.values[0]).toBe("n000.md");
		expect(all).toMatchObject({ total: 101, hasMore: true });
		// Exactly at the cap, nothing is cut.
		await rm(join(vaultPath, "n100.md"));
		expect(await complete(client, "n")).toMatchObject({
			total: 100,
			hasMore: false,
		});
	});

	it("refuses an unknown template, argument, or prompt as invalid params", async () => {
		await start();
		const client = await connect();
		const invalid = { code: -32602 };
		await expect(
			complete(client, "", { uri: "vault:///{other}" }),
		).rejects.toMatchObject(invalid);
		await expect(complete(client, "", { name: "other" })).rejects.toMatchObject(
			invalid,
		);
		await expect(
			client.complete({
				ref: { type: "ref/prompt", name: TEMPLATE },
				argument: { name: "path", value: "" },
			}),
		).rejects.toMatchObject(invalid);
	});
});

describe("completion access", () => {
	it("hides dot paths from limited and anonymous, not from full", async () => {
		await writeVaultFile(vaultPath, ".private/secret.md", "x");
		await writeVaultFile(vaultPath, "open/secret.md", "x");
		await start(TOKENS);
		expect(
			(await complete(await connect(FULL_TOKEN), "secret")).values,
		).toEqual(["open/secret.md", ".private/secret.md"]);
		expect(await complete(await connect(LIMITED_TOKEN), "secret")).toEqual({
			values: ["open/secret.md"],
			total: 1,
			hasMore: false,
		});
		await closeMcp();
		await new Promise<void>((resolve) => server.close(() => resolve()));

		await start({ anonymous: true });
		expect((await complete(await connect(), "secret")).values).toEqual([
			"open/secret.md",
		]);
	});

	it("fails closed for an unknown completion or access", () => {
		expect(completionAllowed("limited", "vault-note-path")).toBe(true);
		expect(completionAllowed("anonymous", "vault-note-path")).toBe(true);
		expect(completionAllowed("limited", "added-later")).toBe(false);
		expect(completionAllowed("anonymous", "added-later")).toBe(false);
		expect(completionAllowed(undefined, "vault-note-path")).toBe(false);
	});

	it("keeps the vault path out of a restricted caller's error, and the partial out of logs", async () => {
		const error = vi.spyOn(logger, "error").mockImplementation(() => {});
		const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
		await start(TOKENS);
		const limited = await connect(LIMITED_TOKEN);
		const full = await connect(FULL_TOKEN);
		await cleanupVault(vaultPath);

		await expect(complete(limited, "private-partial")).rejects.toMatchObject({
			code: -32603,
			message: expect.not.stringContaining(vaultPath),
		});
		expect(error).toHaveBeenCalledWith(
			"Completion request failed",
			expect.objectContaining({ tier: "limited", error: "ENOENT" }),
		);
		await expect(complete(full, "private-partial")).rejects.toMatchObject({
			message: expect.stringContaining(vaultPath),
		});
		expect(
			JSON.stringify([...error.mock.calls, ...debug.mock.calls]),
		).not.toContain("private-partial");
	});
});
