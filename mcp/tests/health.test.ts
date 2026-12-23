import { access } from "node:fs/promises";
import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config.js";
import { createHealthHandler } from "../src/health.js";
import type { BackupClient } from "../src/integrations/backup-client.js";
import type { VaultService } from "../src/vault/vault-service.js";
import { cleanupVault, makeTempVault } from "./helpers.js";

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return { ...actual, access: vi.fn(actual.access) };
});

const TOKEN = "h".repeat(32);

describe("/health with a configured token", () => {
	let vaultPath: string;
	let listMarkdownFiles: ReturnType<typeof vi.fn>;
	let isHealthy: ReturnType<typeof vi.fn>;

	beforeEach(async () => {
		vaultPath = await makeTempVault();
		listMarkdownFiles = vi.fn(async () => ["a.md"]);
		isHealthy = vi.fn(async () => true);
	});
	afterEach(() => cleanupVault(vaultPath));

	async function probe(
		authorization?: string,
		path = vaultPath,
		extra: Partial<Config> = {},
	) {
		const handler = createHealthHandler({
			config: {
				vaultPath: path,
				authToken: TOKEN,
				backupUrl: "http://user:pass@backup:8080",
				...extra,
			} as Config,
			vault: { listMarkdownFiles } as unknown as VaultService,
			backupClient: { isHealthy } as unknown as BackupClient,
			startTime: Date.now(),
		});
		let status = 200;
		let body: unknown;
		const res = {
			status(code: number) {
				status = code;
				return res;
			},
			json(value: unknown) {
				body = value;
				return res;
			},
		} as unknown as Response;
		await handler(
			{ headers: authorization ? { authorization } : {} } as Request,
			res,
		);
		return { status, body };
	}

	it("gives callers without the token status only, with no scan or probes", async () => {
		const { status, body } = await probe();
		expect(status).toBe(200);
		expect(body).toEqual({ status: "ok", name: "obaass-mcp" });
		expect(listMarkdownFiles).not.toHaveBeenCalled();
		expect(isHealthy).not.toHaveBeenCalled();
	});

	it("still reports a missing vault to callers without the token", async () => {
		const { status, body } = await probe(undefined, `${vaultPath}/missing`);
		expect(status).toBe(503);
		expect(body).toEqual({ status: "degraded", name: "obaass-mcp" });
	});

	it("gives callers with the token the full report", async () => {
		const { status, body } = await probe(`Bearer ${TOKEN}`);
		expect(status).toBe(200);
		expect(body).toMatchObject({
			status: "ok",
			vault: { path: vaultPath, fileCount: 1, writable: true },
			integrations: { backup: { healthy: true } },
		});
	});

	it("gives everyone status only in unauthenticated read-only mode", async () => {
		const { body } = await probe(undefined, vaultPath, {
			authToken: undefined,
			anonymous: true,
		});
		expect(body).toEqual({ status: "ok", name: "obaass-mcp" });
		expect(listMarkdownFiles).not.toHaveBeenCalled();
	});

	it("keeps the full report on a tokenless loopback bind", async () => {
		const { body } = await probe(undefined, vaultPath, {
			authToken: undefined,
			anonymous: false,
		});
		expect(body).toMatchObject({ vault: { path: vaultPath } });
	});

	describe("when the vault is readable but not writable", () => {
		// A mocked errno, because a test run as root ignores permission bits.
		beforeEach(() => {
			vi.mocked(access).mockRejectedValueOnce(
				Object.assign(new Error(`EROFS: read-only, access '${vaultPath}'`), {
					code: "EROFS",
				}),
			);
		});

		it("returns 503 with only a fixed code to callers without the token", async () => {
			const { status, body } = await probe();
			expect(status).toBe(503);
			expect(body).toEqual({
				status: "degraded",
				name: "obaass-mcp",
				code: "vault_not_writable",
			});
		});

		it("returns 503 with the code in the full report", async () => {
			const { status, body } = await probe(`Bearer ${TOKEN}`);
			expect(status).toBe(503);
			expect(body).toMatchObject({
				status: "degraded",
				code: "vault_not_writable",
				vault: { accessible: true, writable: false },
			});
			expect(JSON.stringify(body)).not.toContain("EROFS");
		});
	});
});
