import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { cleanupVault, makeTempVault } from "./helpers.js";

describe("loadConfig", () => {
	let vaultPath: string;
	const saved = { ...process.env };

	beforeEach(async () => {
		vaultPath = await makeTempVault();
		// Reset the env keys loadConfig reads.
		for (const k of [
			"VAULT_PATH",
			"MCP_HTTP_PORT",
			"MCP_HTTP_HOST",
			"MCP_HTTP_PATH",
			"LOG_LEVEL",
			"BACKUP_URL",
			"PLUGIN_MCP_URL",
			"DAILY_NOTE_FOLDER",
			"DAILY_NOTE_TEMPLATE",
			"MCP_AUTH_TOKEN",
			"MCP_AUTH_TOKEN_LIMITED",
			"MCP_UPSTREAM_REQUEST_ID_HEADER",
			"MCP_LIMITED_WRITE_DIRS",
			"MCP_ALLOW_UNAUTHENTICATED",
			"MCP_ALLOWED_HOSTS",
		]) {
			delete process.env[k];
		}
	});

	afterEach(async () => {
		process.env = { ...saved };
		await cleanupVault(vaultPath);
	});

	it("loads defaults when only VAULT_PATH is set", () => {
		process.env.VAULT_PATH = vaultPath;
		const config = loadConfig();
		expect(config.vaultPath).toBe(vaultPath);
		expect(config.httpPort).toBe(3000);
		expect(config.httpHost).toBe("127.0.0.1");
		expect(config.authToken).toBeUndefined();
		expect(config.anonymous).toBe(false);
		expect(config.httpPath).toBe("/mcp");
		expect(config.logLevel).toBe("info");
		expect(config.backupUrl).toBeUndefined();
	});

	it("coerces and overrides from env", () => {
		process.env.VAULT_PATH = vaultPath;
		process.env.MCP_HTTP_PORT = "8080";
		process.env.LOG_LEVEL = "debug";
		process.env.BACKUP_URL = "http://backup:9000";
		const config = loadConfig();
		expect(config.httpPort).toBe(8080);
		expect(config.logLevel).toBe("debug");
		expect(config.backupUrl).toBe("http://backup:9000");
	});

	it("throws when VAULT_PATH is missing entirely", () => {
		// zod rejects the undefined value (invalid_type on the vaultPath field).
		expect(() => loadConfig()).toThrow(/vaultPath/i);
	});

	it("throws a clear error when VAULT_PATH does not exist", () => {
		process.env.VAULT_PATH = join(vaultPath, "does-not-exist");
		expect(() => loadConfig()).toThrow(/does not exist/i);
	});

	it("throws when VAULT_PATH points at a file, not a directory", async () => {
		const filePath = join(vaultPath, "afile.md");
		await writeFile(filePath, "x", "utf-8");
		process.env.VAULT_PATH = filePath;
		expect(() => loadConfig()).toThrow(/not a directory/i);
	});

	it("rejects an invalid LOG_LEVEL", () => {
		process.env.VAULT_PATH = vaultPath;
		process.env.LOG_LEVEL = "verbose";
		expect(() => loadConfig()).toThrow();
	});

	describe("MCP access policy", () => {
		const token = "k".repeat(32);

		beforeEach(() => {
			process.env.VAULT_PATH = vaultPath;
		});

		it("refuses to start on a non-loopback bind without a token", () => {
			process.env.MCP_HTTP_HOST = "0.0.0.0";
			expect(() => loadConfig()).toThrow(/MCP_AUTH_TOKEN/);
		});

		it("starts on a non-loopback bind when a token is set", () => {
			process.env.MCP_HTTP_HOST = "0.0.0.0";
			process.env.MCP_AUTH_TOKEN = token;
			const config = loadConfig();
			expect(config.authToken).toBe(token);
			expect(config.anonymous).toBe(false);
		});

		it("starts read-only on a non-loopback bind with the explicit opt-out", () => {
			process.env.MCP_HTTP_HOST = "0.0.0.0";
			process.env.MCP_ALLOW_UNAUTHENTICATED = "true";
			const config = loadConfig();
			expect(config.authToken).toBeUndefined();
			expect(config.anonymous).toBe(true);
			expect(config.accessWarning).toMatch(/anonymous read tools/);
		});

		it("refuses a tokenless loopback bind when MCP_ALLOWED_HOSTS is set", () => {
			process.env.MCP_ALLOWED_HOSTS = "vault.example.ts.net";
			expect(() => loadConfig()).toThrow(/MCP_ALLOWED_HOSTS/);
			process.env.MCP_AUTH_TOKEN = token;
			expect(loadConfig().anonymous).toBe(false);
		});

		it("refuses a localhost name bind without a token", () => {
			process.env.MCP_HTTP_HOST = "localhost";
			expect(() => loadConfig()).toThrow(/MCP_AUTH_TOKEN/);
		});

		it.each([
			"/",
			"/health",
			"/HEALTH",
			"/health/x",
			"mcp",
			"/mcp?x",
			"/*splat",
			"/:x",
			"/mcp/",
		])("rejects MCP_HTTP_PATH %j", (value) => {
			process.env.MCP_HTTP_PATH = value;
			expect(() => loadConfig()).toThrow(/MCP_HTTP_PATH/);
		});

		it("accepts a nested literal MCP_HTTP_PATH", () => {
			process.env.MCP_HTTP_PATH = "/api/mcp-v2";
			expect(loadConfig().httpPath).toBe("/api/mcp-v2");
		});

		it("treats an empty MCP_AUTH_TOKEN as unset", () => {
			process.env.MCP_AUTH_TOKEN = "";
			expect(loadConfig().authToken).toBeUndefined();
		});

		it("treats an empty MCP_AUTH_TOKEN_LIMITED as unset", () => {
			process.env.MCP_AUTH_TOKEN_LIMITED = "";
			expect(loadConfig().limitedAuthToken).toBeUndefined();
		});

		it("an empty limited token leaves full alone and never opens unauthenticated access", () => {
			process.env.MCP_HTTP_HOST = "0.0.0.0";
			process.env.MCP_AUTH_TOKEN_LIMITED = "";
			expect(() => loadConfig()).toThrow(/MCP_AUTH_TOKEN/);
			process.env.MCP_AUTH_TOKEN = "f".repeat(64);
			const config = loadConfig();
			expect(config.limitedAuthToken).toBeUndefined();
			expect(config.authToken).toBe("f".repeat(64));
			expect(config.anonymous).toBe(false);
		});

		it.each(["short", " ".repeat(40)])(
			"a malformed limited token refuses startup even with a valid full token (%j)",
			(value) => {
				process.env.MCP_AUTH_TOKEN = "f".repeat(64);
				process.env.MCP_AUTH_TOKEN_LIMITED = value;
				expect(() => loadConfig()).toThrow(/MCP_AUTH_TOKEN_LIMITED/);
			},
		);

		it("starts on a non-loopback bind with only the limited token", () => {
			process.env.MCP_HTTP_HOST = "0.0.0.0";
			process.env.MCP_AUTH_TOKEN_LIMITED = "q".repeat(64);
			const config = loadConfig();
			expect(config.authToken).toBeUndefined();
			expect(config.limitedAuthToken).toBe("q".repeat(64));
			expect(config.anonymous).toBe(false);
		});

		it("refuses equal full and limited tokens, naming both and echoing neither", () => {
			const value = "z".repeat(64);
			process.env.MCP_AUTH_TOKEN = value;
			process.env.MCP_AUTH_TOKEN_LIMITED = value;
			let message = "";
			try {
				loadConfig();
			} catch (err) {
				message = (err as Error).message;
			}
			expect(message).toMatch(/MCP_AUTH_TOKEN_LIMITED.*MCP_AUTH_TOKEN/);
			expect(message).not.toContain("zzzz");
		});

		it.each(["short", " ".repeat(40), `${"k".repeat(31)} x`])(
			"rejects a weak or malformed MCP_AUTH_TOKEN_LIMITED %j",
			(value) => {
				process.env.MCP_AUTH_TOKEN_LIMITED = value;
				expect(() => loadConfig()).toThrow(/MCP_AUTH_TOKEN_LIMITED/);
			},
		);

		it("parses MCP_LIMITED_WRITE_DIRS and refuses unsafe entries", () => {
			expect(loadConfig().limitedWriteDirs).toBeUndefined();
			process.env.MCP_LIMITED_WRITE_DIRS = " Inbox/ , ./Claude/Notes ,";
			expect(loadConfig().limitedWriteDirs).toEqual(["Inbox", "Claude/Notes"]);
			for (const bad of [
				"../x",
				"/abs",
				"a/../b",
				".obsidian",
				"a//b",
				"Inbox~1",
				"Inbox,a:b",
				"a\\b",
			]) {
				process.env.MCP_LIMITED_WRITE_DIRS = bad;
				expect(() => loadConfig(), bad).toThrow(/MCP_LIMITED_WRITE_DIRS/);
			}
			process.env.MCP_LIMITED_WRITE_DIRS = "";
			expect(loadConfig().limitedWriteDirs).toBeUndefined();
			for (const empty of [" , ", ",", "/", "./"]) {
				process.env.MCP_LIMITED_WRITE_DIRS = empty;
				expect(() => loadConfig(), empty).toThrow(/names no folder/);
			}
		});

		it("defaults and validates the upstream request id header", () => {
			expect(loadConfig().upstreamRequestIdHeader).toBe("x-request-id");
			process.env.MCP_UPSTREAM_REQUEST_ID_HEADER = "X-Gateway-Id";
			expect(loadConfig().upstreamRequestIdHeader).toBe("x-gateway-id");
			process.env.MCP_UPSTREAM_REQUEST_ID_HEADER = "bad header";
			expect(() => loadConfig()).toThrow(/MCP_UPSTREAM_REQUEST_ID_HEADER/);
		});

		it.each(["short", " ".repeat(40), `${"k".repeat(31)} x`])(
			"rejects a weak or malformed MCP_AUTH_TOKEN %j",
			(value) => {
				process.env.MCP_AUTH_TOKEN = value;
				expect(() => loadConfig()).toThrow(/MCP_AUTH_TOKEN/);
			},
		);

		it.each(["yes", "1", "TRUE "])(
			"rejects an ambiguous MCP_ALLOW_UNAUTHENTICATED value %j",
			(value) => {
				process.env.MCP_ALLOW_UNAUTHENTICATED = value;
				expect(() => loadConfig()).toThrow(/MCP_ALLOW_UNAUTHENTICATED/);
			},
		);
	});
});
