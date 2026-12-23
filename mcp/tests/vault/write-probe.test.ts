import { type FileHandle, mkdir, open, readdir, rm } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VaultService } from "../../src/vault/vault-service.js";
import {
	WRITE_PROBE_PREFIX,
	createWriteProbe,
} from "../../src/vault/write-probe.js";
import { cleanupVault, makeTempVault, writeVaultFile } from "../helpers.js";

// Call-through spies: a test run as root ignores permission bits, so failures
// are injected as errnos.
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		mkdir: vi.fn(actual.mkdir),
		open: vi.fn(actual.open),
		rm: vi.fn(actual.rm),
	};
});

function errno(code: string): Error {
	return Object.assign(new Error(code), { code });
}

describe("createWriteProbe", () => {
	let vault: string;

	beforeEach(async () => {
		vault = await makeTempVault();
		vi.clearAllMocks();
	});
	afterEach(async () => {
		vi.useRealTimers();
		await cleanupVault(vault);
	});

	it("writes and syncs a self-ignoring file at the root, then leaves nothing behind", async () => {
		const actual =
			await vi.importActual<typeof import("node:fs/promises")>(
				"node:fs/promises",
			);
		let written = "";
		let synced = false;
		vi.mocked(open).mockImplementationOnce(async (path, flags) => {
			const handle: FileHandle = await actual.open(path, flags);
			const sync = handle.sync.bind(handle);
			handle.sync = async () => {
				await sync();
				written = await actual.readFile(path, "utf-8");
				synced = true;
			};
			return handle;
		});

		expect(await createWriteProbe(vault)()).toBe(true);
		expect(synced).toBe(true);
		expect(written).toBe("*\n");
		const file = String(vi.mocked(open).mock.calls[0]?.[0]);
		expect(basename(file)).toBe(".gitignore");
		expect(basename(dirname(file)).startsWith(WRITE_PROBE_PREFIX)).toBe(true);
		expect(dirname(dirname(file))).toBe(vault);
		expect(await readdir(vault)).toEqual([]);
	});

	it("uses a different folder for each instance", async () => {
		await Promise.all([createWriteProbe(vault)(), createWriteProbe(vault)()]);
		const [a, b] = vi.mocked(mkdir).mock.calls.map(([path]) => path);
		expect(a).toBeDefined();
		expect(b).toBeDefined();
		expect(a).not.toBe(b);
	});

	it.each([
		["mkdir", () => vi.mocked(mkdir).mockRejectedValueOnce(errno("EACCES"))],
		["open", () => vi.mocked(open).mockRejectedValueOnce(errno("ENOSPC"))],
	])("reports false and cleans up when %s fails", async (_name, inject) => {
		inject();
		expect(await createWriteProbe(vault)()).toBe(false);
		expect(await readdir(vault)).toEqual([]);
	});

	it("reports false when removal fails, and makes no new folder until it succeeds", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = Date.now();
		const probe = createWriteProbe(vault);
		vi.mocked(rm)
			.mockRejectedValueOnce(errno("EPERM"))
			.mockRejectedValueOnce(errno("EPERM"));
		expect(await probe()).toBe(false);
		vi.setSystemTime(start + 60_000);
		expect(await probe()).toBe(false);
		expect(mkdir).toHaveBeenCalledTimes(1);
		expect(await readdir(vault)).toHaveLength(1);

		vi.setSystemTime(start + 120_000);
		expect(await probe()).toBe(true);
		expect(await readdir(vault)).toEqual([]);
	});

	it("reuses success and failure for 60 seconds, then probes again", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = Date.now();
		const probe = createWriteProbe(vault);
		expect(await probe()).toBe(true);

		vi.mocked(mkdir).mockRejectedValueOnce(errno("EROFS"));
		vi.setSystemTime(start + 59_999);
		expect(await probe()).toBe(true);
		expect(mkdir).toHaveBeenCalledTimes(1);

		vi.setSystemTime(start + 60_000);
		expect(await probe()).toBe(false);
		vi.setSystemTime(start + 119_999);
		expect(await probe()).toBe(false);
		expect(mkdir).toHaveBeenCalledTimes(2);

		vi.setSystemTime(start + 120_000);
		expect(await probe()).toBe(true);
	});

	it("shares one probe between concurrent callers", async () => {
		const probe = createWriteProbe(vault);
		expect(await Promise.all([probe(), probe(), probe()])).toEqual([
			true,
			true,
			true,
		]);
		expect(mkdir).toHaveBeenCalledTimes(1);
	});

	it("keeps the probe folder out of vault listings", async () => {
		await writeVaultFile(vault, "a.md", "# A");
		await writeVaultFile(vault, `${WRITE_PROBE_PREFIX}x/b.md`, "# B");
		const service = new VaultService(vault);
		expect((await service.listMarkdownFiles()).map((f) => f.path)).toEqual([
			"a.md",
		]);
		expect((await service.getStructure()).map((e) => e.name)).toEqual(["a.md"]);
	});
});
