import type { VaultService } from "../vault/vault-service.js";
import { type Access, VAULT_NOTE_COMPLETION } from "./tiers.js";
import type { CompletionDefinition } from "./types.js";

/** One comparable form: case-folded, and NFC because macOS stores names as NFD. */
function fold(text: string): string {
	return text.normalize("NFC").toLowerCase();
}

/** True when every character of `query` occurs in `text`, in order. */
function isSubsequence(query: string, text: string): boolean {
	let matched = 0;
	for (let i = 0; i < text.length && matched < query.length; i++) {
		if (text[i] === query[matched]) matched++;
	}
	return matched === query.length;
}

/** Match quality of a folded path, lower is better; undefined when it does not match. */
function matchRank(query: string, path: string): number | undefined {
	if (path.startsWith(query)) return 0;
	const name = path.slice(path.lastIndexOf("/") + 1);
	if (name.startsWith(query)) return 1;
	if (name.includes(query)) return 2;
	if (path.includes(query)) return 3;
	return isSubsequence(query, path) ? 4 : undefined;
}

/**
 * The paths matching a partial one, best first: path prefix, note-name prefix,
 * substring of the name, substring of the path, then characters in order. Ties
 * go to the shorter path, then code-unit order. An empty partial matches all.
 */
export function rankPaths(partial: string, paths: readonly string[]): string[] {
	const query = fold(partial);
	return paths
		.flatMap((path) => {
			const folded = fold(path);
			// Every note ends in `.md`, so it only counts once the caller types a dot.
			const target = query.includes(".") ? folded : folded.replace(/\.md$/, "");
			const rank = matchRank(query, target);
			return rank === undefined ? [] : [{ path, rank }];
		})
		.sort(
			(a, b) =>
				a.rank - b.rank ||
				a.path.length - b.path.length ||
				(a.path < b.path ? -1 : 1),
		)
		.map(({ path }) => path);
}

/**
 * Note paths for the `path` variable of `vault:///{+path}`, under the caller's
 * path policy. Values are plain vault-relative paths, as the tools take them;
 * a client percent-encodes one when it expands the template.
 */
export function vaultNoteCompletion(
	vaultFor: (access: Access) => VaultService,
): CompletionDefinition {
	return {
		name: VAULT_NOTE_COMPLETION,
		uriTemplate: "vault:///{+path}",
		argument: "path",
		// debt: walks the vault on every request, as vault_structure does; add a
		// short-lived cache if that shows up as typing latency.
		complete: async (partial, { access }) => {
			const files = await vaultFor(access).listMarkdownFiles();
			return rankPaths(
				partial,
				files.map((file) => file.path),
			);
		},
	};
}
