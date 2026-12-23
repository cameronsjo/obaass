import { mkdir, symlink } from "node:fs/promises";
import type { Server } from "node:http";
import { join } from "node:path";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { UriTemplate } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config.js";
import { logger } from "../src/logger.js";
import { type McpAppOptions, createMcpApp } from "../src/server.js";
import { ToolRegistry } from "../src/tools/index.js";
import { resourceAllowed } from "../src/tools/tiers.js";
import { notePath, noteUri } from "../src/tools/vault-resources.js";
import { VaultToolProvider } from "../src/tools/vault-tools.js";
import { VaultService } from "../src/vault/vault-service.js";
import { cleanupVault, makeTempVault, writeVaultFile } from "./helpers.js";

const FULL_TOKEN = "f".repeat(64);
const LIMITED_TOKEN = "l".repeat(64);
const TOKENS = { tokens: { full: FULL_TOKEN, limited: LIMITED_TOKEN } };
const TEMPLATE = "vault:///{+path}";

/** Names whose characters mean something in a URI, or need encoding. */
const AWKWARD = [
	"folder/my note.md",
	"C# notes/what?.md",
	"100%/50%25 off.md",
	"a--b/c__d.md",
	"日本語/émoji 🎉.md",
	"a&b=c;d,e+f/(x) [y] 'z'.md",
];

type Mode = "legacy" | "modern";
const MODES: Mode[] = ["legacy", "modern"];

let vaultPath: string;
let server: Server;
let closeMcp: () => Promise<void>;
let port: number;
let clients: Client[];

async function start(options: McpAppOptions): Promise<void> {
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
		{ name: "resources-test", version: "1.0.0" },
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

async function readText(client: Client, uri: string): Promise<unknown> {
	const { contents } = await client.readResource({ uri });
	expect(contents).toHaveLength(1);
	expect(contents[0]).toMatchObject({ mimeType: "text/markdown" });
	return (contents[0] as { text?: string }).text;
}

async function readError(client: Client, uri: string) {
	try {
		await client.readResource({ uri });
	} catch (err) {
		const { code, message } = err as { code: unknown; message: string };
		return { code, message };
	}
	throw new Error(`expected ${uri} to be refused`);
}

beforeEach(async () => {
	clients = [];
	vaultPath = await makeTempVault();
	await writeVaultFile(vaultPath, "note.md", "# Note");
	await writeVaultFile(vaultPath, ".private/n.md", "SECRET");
	await writeVaultFile(vaultPath, ".obsidian/app.json", "{}");
	await writeVaultFile(vaultPath, "data.json", "{}");
	await mkdir(join(vaultPath, "folder.md"));
	await symlink(join(vaultPath, ".private/n.md"), join(vaultPath, "link.md"));
	await symlink("/etc/hosts", join(vaultPath, "escape.md"));
});

afterEach(async () => {
	for (const client of clients) await client.close();
	await closeMcp?.();
	await new Promise<void>((resolve) => {
		if (server?.listening) server.close(() => resolve());
		else resolve();
	});
	await cleanupVault(vaultPath);
	vi.restoreAllMocks();
});

describe("vault note URIs", () => {
	it.each(AWKWARD)("round-trips %s through the template", (path) => {
		const uri = noteUri(path);
		const parsed = new URL(uri);
		expect(parsed.href).toBe(uri);
		expect(parsed.search + parsed.hash).toBe("");
		const matched = new UriTemplate(TEMPLATE).match(uri);
		expect(notePath(String(matched?.path))).toBe(path);
	});

	it("keeps the folder separator and encodes the rest", () => {
		expect(noteUri("a b/C#.md")).toBe("vault:///a%20b/C%23.md");
	});
});

describe("vault notes as MCP resources", () => {
	it.each(MODES)(
		"lists the template and each note, and reads each listed URI (%s)",
		async (mode) => {
			for (const path of AWKWARD) {
				await writeVaultFile(vaultPath, path, `body of ${path}`);
			}
			await start(TOKENS);
			const client = await connect(LIMITED_TOKEN, mode);
			expect(client.getServerCapabilities()?.resources).toEqual({
				listChanged: false,
			});
			const { resourceTemplates } = await client.listResourceTemplates();
			expect(resourceTemplates).toMatchObject([
				{ uriTemplate: TEMPLATE, mimeType: "text/markdown" },
			]);
			const { resources } = await client.listResources();
			expect(resources.map((r) => r.name).sort()).toEqual(
				[...AWKWARD, "note.md"].sort(),
			);
			for (const { uri, name } of resources) {
				expect(await readText(client, uri)).toBe(
					name === "note.md" ? "# Note" : `body of ${name}`,
				);
			}
			expect(resources.find((r) => r.name === "folder/my note.md")).toEqual({
				uri: "vault:///folder/my%20note.md",
				name: "folder/my note.md",
				title: "my note",
				mimeType: "text/markdown",
			});
		},
	);

	it.each(AWKWARD)(
		"reads %s from a URI a client expanded with the SDK template",
		async (path) => {
			await writeVaultFile(vaultPath, path, "expanded");
			await start(TOKENS);
			const uri = new UriTemplate(TEMPLATE).expand({ path });
			expect(await readText(await connect(FULL_TOKEN), uri)).toBe("expanded");
		},
	);

	it("refuses to leave the vault, for every tier", async () => {
		await start(TOKENS);
		for (const token of [FULL_TOKEN, LIMITED_TOKEN]) {
			const client = await connect(token);
			for (const uri of [
				"vault:///..%2F..%2Fetc%2Fhosts.md",
				"vault:///a%2F..%2F..%2Fx.md",
				"vault:////etc/hosts.md",
				"vault:///%2Fetc%2Fhosts.md",
				"vault:///escape.md",
			]) {
				expect(await readError(client, uri), uri).toMatchObject({
					code: -32602,
					message: expect.stringMatching(/Path traversal rejected/),
				});
			}
		}
	});

	it("applies the read path policy to limited and anonymous, not full", async () => {
		await start(TOKENS);
		const hidden = "vault:///.private/n.md";
		const full = await connect(FULL_TOKEN);
		expect(await readText(full, hidden)).toBe("SECRET");
		expect((await full.listResources()).resources.map((r) => r.uri)).toContain(
			hidden,
		);
		const check = async (client: Client) => {
			for (const uri of [
				hidden,
				"vault:///%2Eprivate/n.md",
				"vault:///link.md",
			]) {
				expect(await readError(client, uri), uri).toMatchObject({
					code: -32602,
					message: expect.stringMatching(/dot_segment/),
				});
			}
			const { resources } = await client.listResources();
			expect(resources.map((r) => r.name)).toEqual(["note.md"]);
		};
		await check(await connect(LIMITED_TOKEN));
		await closeMcp();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await start({ anonymous: true });
		await check(await connect());
	});

	it("serves only .md files", async () => {
		await start(TOKENS);
		const client = await connect(FULL_TOKEN);
		for (const uri of ["vault:///data.json", "vault:///.obsidian/app.json"]) {
			expect((await readError(client, uri)).message).toMatch(/only \.md/);
		}
	});

	it.each(MODES)(
		"answers a missing note as not found, without the vault's location (%s)",
		async (mode) => {
			await start(TOKENS);
			for (const token of [FULL_TOKEN, LIMITED_TOKEN]) {
				const client = await connect(token, mode);
				for (const uri of [
					"vault:///missing.md",
					"vault:///note.md/x.md",
					"vault:///folder.md",
				]) {
					const { code, message } = await readError(client, uri);
					expect({ code, message }).toEqual({
						code: -32602,
						message: `Resource not found: ${uri}`,
					});
				}
			}
		},
	);

	it("refuses a NUL or overlong name as invalid params", async () => {
		await start(TOKENS);
		const client = await connect(LIMITED_TOKEN);
		for (const uri of ["vault:///a%00.md", `vault:///${"a".repeat(300)}.md`]) {
			expect((await readError(client, uri)).code).toBe(-32602);
		}
	});

	it("reads every listed URI, including a file named only .md", async () => {
		await writeVaultFile(vaultPath, ".md", "bare");
		await start(TOKENS);
		const client = await connect(FULL_TOKEN);
		const { resources } = await client.listResources();
		const bare = resources.find((r) => r.name === ".md");
		expect(bare).toMatchObject({ uri: "vault:///.md", title: ".md" });
		expect(await readText(client, "vault:///.md")).toBe("bare");
	});

	it("rejects a malformed percent-escape as invalid params", async () => {
		await start(TOKENS);
		expect(
			await readError(await connect(LIMITED_TOKEN), "vault:///%zz.md"),
		).toMatchObject({
			code: -32602,
			message: expect.stringMatching(/percent-encoding/),
		});
	});

	it("hides raw error text from restricted callers", async () => {
		vi.spyOn(VaultService.prototype, "readFile").mockRejectedValue(
			new TypeError("note text at /abs/vault"),
		);
		const error = vi.spyOn(logger, "error").mockImplementation(() => {});
		await start(TOKENS);
		const { code, message } = await readError(
			await connect(LIMITED_TOKEN),
			"vault:///note.md",
		);
		expect(code).toBe(-32603);
		expect(message).toBe("the call failed (TypeError)");
		expect(JSON.stringify(error.mock.calls)).not.toContain("/abs/vault");
	});

	it("audits a refused read under its method, without the path", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		await start(TOKENS);
		await readError(await connect(LIMITED_TOKEN), "vault:///.private/n.md");
		expect(warn.mock.calls.map((c) => c[1])).toMatchObject([
			{ tier: "limited", tool: "resources/read", refusalKind: "dot_segment" },
		]);
		expect(JSON.stringify(warn.mock.calls)).not.toContain(".private");
	});
});

describe("resourceAllowed", () => {
	it("fails closed on an unknown access or a resource outside the allowlist", () => {
		expect(resourceAllowed(undefined, "vault-note")).toBe(false);
		expect(resourceAllowed("Full" as never, "vault-note")).toBe(false);
		expect(resourceAllowed("limited", "other")).toBe(false);
		expect(resourceAllowed("anonymous", "other")).toBe(false);
		expect(resourceAllowed("limited", "vault-note")).toBe(true);
		expect(resourceAllowed("full", "other")).toBe(true);
	});
});
