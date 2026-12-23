import { type FSWatcher, watch } from "node:fs";
import { constants, access } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWriteCheck } from "../../src/vault/write-check.js";
import { cleanupVault, makeTempVault, writeVaultFile } from "../helpers.js";

// Call-through spy: a test run as root ignores permission bits, so failures
// are injected as errnos.
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return { ...actual, access: vi.fn(actual.access) };
});

function errno(code: string): Error {
	return Object.assign(new Error(code), { code });
}

describe("createWriteCheck", () => {
	let vault: string;
	let watcher: FSWatcher | undefined;

	beforeEach(async () => {
		vault = await makeTempVault();
		vi.clearAllMocks();
	});
	afterEach(async () => {
		watcher?.close();
		watcher = undefined;
		vi.useRealTimers();
		await cleanupVault(vault);
	});

	it("asks for create permission on the vault root", async () => {
		expect(await createWriteCheck(vault)()).toBe(true);
		expect(access).toHaveBeenCalledExactlyOnceWith(
			vault,
			constants.W_OK | constants.X_OK,
		);
	});

	it("raises no file event, so it never restarts the backup debounce", async () => {
		const events: string[] = [];
		watcher = watch(vault, (type, name) => {
			// macOS can report the temp vault's own creation late, under its own name.
			if (name !== basename(vault)) events.push(`${type} ${name}`);
		});
		await sleep(50);
		expect(await createWriteCheck(vault)()).toBe(true);
		await sleep(100);
		expect(events).toEqual([]);

		// The watcher does see a real write.
		await writeVaultFile(vault, "a.md", "# A");
		await vi.waitFor(() => expect(events.length).toBeGreaterThan(0));
	});

	it.each(["EACCES", "EROFS"])("reports false on %s", async (code) => {
		vi.mocked(access).mockRejectedValueOnce(errno(code));
		expect(await createWriteCheck(vault)()).toBe(false);
	});

	it("reuses success and failure for 60 seconds, then checks again", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = Date.now();
		const check = createWriteCheck(vault);
		expect(await check()).toBe(true);

		vi.mocked(access).mockRejectedValueOnce(errno("EROFS"));
		vi.setSystemTime(start + 59_999);
		expect(await check()).toBe(true);
		vi.setSystemTime(start + 60_000);
		expect(await check()).toBe(false);
		vi.setSystemTime(start + 119_999);
		expect(await check()).toBe(false);
		expect(access).toHaveBeenCalledTimes(2);

		vi.setSystemTime(start + 120_000);
		expect(await check()).toBe(true);
	});
});
