import { sep } from "node:path";
import {
	AccessRefusal,
	CallerError,
	type VaultService,
} from "../vault/vault-service.js";
import { type Access, VAULT_NOTE_RESOURCE } from "./tiers.js";
import type { ResourceDefinition } from "./types.js";

const URI_PREFIX = "vault:///";
const MARKDOWN = "text/markdown";

/**
 * The resource URI for a vault-relative path. Each segment is percent-encoded
 * in full: the SDK's own `{+path}` expansion leaves `#` and `?` literal, which
 * a URI parser would read as a fragment or query.
 */
export function noteUri(path: string): string {
	return URI_PREFIX + path.split(sep).map(encodeURIComponent).join("/");
}

/**
 * The vault-relative path in a matched `{+path}` value. The SDK matches the raw
 * URI and does not decode it. The result is untrusted: decoding can yield `..`
 * or a leading `/`, so it must only reach the filesystem through VaultService.
 */
export function notePath(encoded: string): string {
	try {
		return decodeURIComponent(encoded);
	} catch {
		throw new CallerError("the resource URI is not valid percent-encoding");
	}
}

/** Every markdown note as `vault:///<path>`, under the caller's path policy. */
export function vaultNoteResource(
	vaultFor: (access: Access) => VaultService,
): ResourceDefinition {
	return {
		name: VAULT_NOTE_RESOURCE,
		uriTemplate: `${URI_PREFIX}{+path}`,
		title: "Vault note",
		description:
			"A markdown note by its vault-relative path, percent-encoded (e.g. vault:///folder/my%20note.md).",
		mimeType: MARKDOWN,
		list: async ({ access }) => {
			const files = await vaultFor(access).listMarkdownFiles();
			return files.map((file) => ({
				uri: noteUri(file.path),
				name: file.path,
				// The SDK copies the template's title and description onto every entry
				// that does not set its own, which would label all notes alike.
				title: file.name.slice(0, -file.extension.length) || file.name,
				description: undefined,
				mimeType: MARKDOWN,
			}));
		},
		read: async (uri, variables, { access }) => {
			const path = notePath(String(variables.path));
			if (!path.toLowerCase().endsWith(".md")) {
				throw new AccessRefusal(
					"only .md notes are served as resources.",
					"non_md",
				);
			}
			const text = await vaultFor(access).readFile(path);
			return { contents: [{ uri: uri.href, mimeType: MARKDOWN, text }] };
		},
	};
}
