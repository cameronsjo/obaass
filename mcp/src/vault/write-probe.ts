import { randomUUID } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { logger } from "../logger.js";

/**
 * Reserved name prefix for the probe's short-lived folder at the vault root.
 * Vault walks skip it, so a listing never races its removal.
 */
export const WRITE_PROBE_PREFIX = ".obaass-health-";

/** How long one result is reused, so polling does not churn the filesystem. */
const CACHE_MS = 60_000;

/**
 * Create, write, fsync, and remove one file. The folder is made fresh each time
 * because a kept one could stay writable after the vault root stops being so.
 * The file is a `.gitignore` that matches everything, itself included, so a
 * `git add -A` does not stage it once the pattern is written.
 */
async function writeProbeFile(dir: string): Promise<void> {
	const file = join(dir, ".gitignore");
	await mkdir(dir);
	const handle = await open(file, "wx");
	try {
		await handle.writeFile("*\n");
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/**
 * A check that reports whether this process can write to the vault. Results,
 * failures included, are cached for CACHE_MS, and concurrent callers share one
 * probe. It never throws; the errno goes to the log only.
 */
export function createWriteProbe(vaultPath: string): () => Promise<boolean> {
	let cached: { writable: boolean; expiry: number } | undefined;
	let running: Promise<boolean> | undefined;
	// A folder that could not be removed. It is retried before a new one is made,
	// so a vault that allows creates but not deletes gains one folder, not one a minute.
	let leftover: string | undefined;

	async function removeLeftover(): Promise<void> {
		if (leftover === undefined) return;
		await rm(leftover, { recursive: true, force: true });
		leftover = undefined;
	}

	async function attempt(): Promise<void> {
		await removeLeftover();
		leftover = join(vaultPath, `${WRITE_PROBE_PREFIX}${randomUUID()}`);
		try {
			await writeProbeFile(leftover);
		} catch (err) {
			// The write error is the one to report; the next probe retries this.
			await removeLeftover().catch(() => undefined);
			throw err;
		}
		await removeLeftover();
	}

	async function run(): Promise<boolean> {
		let writable = true;
		try {
			await attempt();
		} catch (err) {
			writable = false;
			logger.warn("Vault write probe failed", {
				code: (err as NodeJS.ErrnoException).code ?? "unknown",
			});
		}
		cached = { writable, expiry: Date.now() + CACHE_MS };
		return writable;
	}

	return async () => {
		if (cached && Date.now() < cached.expiry) return cached.writable;
		running ??= run().finally(() => {
			running = undefined;
		});
		return running;
	};
}
