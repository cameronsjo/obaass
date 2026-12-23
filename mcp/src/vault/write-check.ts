import { constants, access } from "node:fs/promises";
import { logger } from "../logger.js";

/** How long one result is reused, which also bounds the warning to one a minute. */
const CACHE_MS = 60_000;

/**
 * A check that reports whether this process may create files at the vault root.
 * It asks the kernel instead of writing a file: the backup container watches
 * the vault, and any file event, even from an unnamed O_TMPFILE file, restarts
 * its commit debounce and counts as sync activity. access() raises no event and
 * still fails on a permission error (EACCES) and a read-only mount (EROFS).
 * debt: it cannot see a full disk or an exhausted quota.
 */
export function createWriteCheck(vaultPath: string): () => Promise<boolean> {
	let cached: { writable: boolean; expiry: number } | undefined;

	return async () => {
		if (cached && Date.now() < cached.expiry) return cached.writable;
		let writable = true;
		try {
			await access(vaultPath, constants.W_OK | constants.X_OK);
		} catch (err) {
			writable = false;
			logger.warn("Vault is not writable", {
				code: (err as NodeJS.ErrnoException).code ?? "unknown",
			});
		}
		cached = { writable, expiry: Date.now() + CACHE_MS };
		return writable;
	};
}
