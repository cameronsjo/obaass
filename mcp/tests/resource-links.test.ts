import type { Server } from "node:http";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { createMcpApp } from "../src/server.js";
import { ToolRegistry } from "../src/tools/index.js";
import {
	MAX_RESOURCE_LINKS,
	VaultToolProvider,
} from "../src/tools/vault-tools.js";
import { VaultService } from "../src/vault/vault-service.js";
import { cleanupVault, makeTempVault, writeVaultFile } from "./helpers.js";

const FULL_TOKEN = "f".repeat(64);
const LIMITED_TOKEN = "l".repeat(64);
const NOTE = "C# notes/what?.md";
const NOTE_LINK = {
	type: "resource_link",
	uri: "vault:///C%23%20notes/what%3F.md",
	name: NOTE,
	title: "what?",
	mimeType: "text/markdown",
};

type Block = { type: string; text?: string; uri?: string; name?: string };

let vaultPath: string;
let server: Server;
let closeMcp: () => Promise<void>;
let url: URL;
let clients: Client[];

async function connect(
	mode: "legacy" | "modern" = "modern",
	token = FULL_TOKEN,
): Promise<Client> {
	const client = new Client(
		{ name: "links-test", version: "1.0.0" },
		{
			versionNegotiation: {
				mode: mode === "modern" ? { pin: "2026-07-28" } : "legacy",
			},
		},
	);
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
) {
	const result = await client.callTool({ name, arguments: args });
	expect(result.isError).not.toBe(true);
	const [text, ...links] = result.content as Block[];
	expect(text.type).toBe("text");
	return { result, json: JSON.parse(text.text ?? ""), links };
}

beforeEach(async () => {
	clients = [];
	vaultPath = await makeTempVault();
	await writeVaultFile(
		vaultPath,
		NOTE,
		"---\ntags: [work]\nrank: 2\n---\n# Note\n  first needle  \nsecond needle\n",
	);
	const registry = new ToolRegistry();
	registry.register(
		new VaultToolProvider(new VaultService(vaultPath), {} as Config),
	);
	const { app, close } = createMcpApp(registry, "/mcp", {
		tokens: { full: FULL_TOKEN, limited: LIMITED_TOKEN },
	});
	closeMcp = close;
	await new Promise<void>((resolve) => {
		server = app.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("no port");
	url = new URL(`http://127.0.0.1:${address.port}/mcp`);
});

afterEach(async () => {
	for (const client of clients) await client.close();
	await closeMcp();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	await cleanupVault(vaultPath);
});

describe("resource links in tool results", () => {
	it.each(["legacy", "modern"] as const)(
		"links each matching note once, with a summary, and the link reads (%s)",
		async (mode) => {
			const client = await connect(mode);
			const { result, json, links } = await call(client, "search_content", {
				query: "needle",
			});
			expect(json.count).toBe(2);
			expect(result.structuredContent).toEqual(json);
			expect(links).toEqual([
				{ ...NOTE_LINK, description: "2 matches; line 6: first needle" },
			]);
			const { contents } = await client.readResource({
				uri: String(links[0].uri),
			});
			expect((contents[0] as { text: string }).text).toContain("first needle");
		},
	);

	it.each([
		["search_by_tag", { tag: "work" }],
		["search_by_property", { property: "rank" }],
		["recent_files", {}],
	])("%s links the notes it finds", async (name, args) => {
		const { links } = await call(await connect(), name, args);
		expect(links).toEqual([NOTE_LINK]);
	});

	it("returns only the JSON text when nothing matches", async () => {
		const { json, links } = await call(await connect(), "search_content", {
			query: "absent",
		});
		expect(json).toEqual({ count: 0, results: [] });
		expect(links).toEqual([]);
	});

	it("shortens a long matching line without splitting a character", async () => {
		await writeVaultFile(
			vaultPath,
			"long.md",
			`${"x".repeat(199)}🎉 tail-marker`,
		);
		const { links } = await call(await connect(), "search_content", {
			query: "tail-marker",
		});
		expect(links).toMatchObject([
			{ description: `1 match; line 1: ${"x".repeat(199)}…` },
		]);
	});

	it("caps the links but not the JSON results", async () => {
		const total = MAX_RESOURCE_LINKS + 5;
		await Promise.all(
			Array.from({ length: total }, (_, i) =>
				writeVaultFile(vaultPath, `many/${i}.md`, "#bulk"),
			),
		);
		const { json, links } = await call(await connect(), "search_by_tag", {
			tag: "bulk",
		});
		expect(json.files).toHaveLength(total);
		expect(links.map((l) => l.name)).toEqual(
			json.files.slice(0, MAX_RESOURCE_LINKS),
		);
	});

	it("does not link a hidden note for the limited tier", async () => {
		await writeVaultFile(vaultPath, ".private/n.md", "needle");
		const names = async (token: string) =>
			(
				await call(await connect("modern", token), "search_content", {
					query: "needle",
				})
			).links.map((l) => l.name);
		expect(await names(LIMITED_TOKEN)).toEqual([NOTE]);
		expect((await names(FULL_TOKEN)).sort()).toEqual([".private/n.md", NOTE]);
	});

	it.each([
		[undefined, false],
		["2025-03-26", false],
		["2025-06-18", true],
		["2025-11-25", true],
	])("protocol version header %s gets links: %s", async (version, linked) => {
		const res = await fetch(url, {
			method: "POST",
			headers: {
				authorization: `Bearer ${FULL_TOKEN}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				...(version && { "mcp-protocol-version": version }),
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "search_content", arguments: { query: "needle" } },
			}),
		});
		const body = await res.text();
		const data = /^data: (\{.*)$/m.exec(body)?.[1] ?? body;
		const { content } = JSON.parse(data).result as { content: Block[] };
		expect(content.map((c) => c.type)).toEqual(
			linked ? ["text", "resource_link"] : ["text"],
		);
	});
});
