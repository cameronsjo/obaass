import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
	type BackupClient,
	backupHealthOutputSchema,
} from "../integrations/backup-client.js";
import { CallerError } from "../vault/vault-service.js";
import { quoteName } from "./confirm.js";
import type { ToolDefinition, ToolProvider } from "./types.js";

const execFileAsync = promisify(execFile);

function textResult(text: string): CallToolResult {
	return { content: [{ type: "text", text }] };
}

function jsonResult(data: Record<string, unknown>): CallToolResult {
	return {
		content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
		structuredContent: data,
	};
}

/**
 * Run a git command safely against the vault directory.
 * Uses execFile (not exec) to prevent shell injection. GIT_LITERAL_PATHSPECS
 * makes every path argument a literal file name: without it, a caller's `*` or
 * `:(glob)…` restores or reads every matching file instead of one note.
 */
async function git(vaultPath: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", ["-C", vaultPath, ...args], {
		timeout: 30_000,
		maxBuffer: 10 * 1024 * 1024,
		env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" },
	});
	return stdout;
}

/** Checked before a commit reaches git, so it cannot be read as an option. */
const COMMIT_HASH = /^[a-f0-9]{4,40}$/i;

export class BackupToolProvider implements ToolProvider {
	id = "backup";
	name = "Backup Tools";

	constructor(
		private client: BackupClient,
		private vaultPath: string,
	) {}

	getTools(): ToolDefinition[] {
		return [
			this.backupStatus(),
			this.backupHistory(),
			this.backupShowFile(),
			this.backupDiff(),
			this.backupRestore(),
			this.backupSnapshots(),
		];
	}

	private backupStatus(): ToolDefinition {
		return {
			name: "backup_status",
			readOnly: true,
			outputSchema: backupHealthOutputSchema,
			description:
				"Get backup service liveness health: status, optional uptime, and any version-specific fields. Use backup_history for commits. Takes no arguments.",
			inputSchema: z.object({}),
			handler: async () => {
				const health = await this.client.health();
				return jsonResult({ ...health });
			},
		};
	}

	private backupHistory(): ToolDefinition {
		return {
			name: "backup_history",
			readOnly: true,
			outputSchema: z.object({
				count: z.number().int().nonnegative(),
				commits: z.array(
					z.object({
						hash: z.string(),
						shortHash: z.string(),
						date: z.string(),
						message: z.string(),
					}),
				),
			}),
			description: "List recent git commits from the vault backup history.",
			inputSchema: z.object({
				count: z
					.number()
					.int()
					.positive()
					.max(1000)
					.optional()
					.describe("Number of commits to show (default: 20, max: 1000)"),
				file: z
					.string()
					.optional()
					.describe("Filter to commits affecting this file path"),
			}),
			handler: async (params) => {
				const { count = 20, file } = params as {
					count?: number;
					file?: string;
				};
				// Coerce to a bounded positive integer before interpolating into `-n`.
				const n = Math.min(Math.max(1, Math.floor(count)), 1000);
				const format = "--format=%H%n%h%n%aI%n%s%n---";
				const args = ["log", format, `-n${n}`];
				if (file) args.push("--", file);

				const output = await git(this.vaultPath, args);
				const commits = parseGitLog(output);
				return jsonResult({ count: commits.length, commits });
			},
		};
	}

	private backupShowFile(): ToolDefinition {
		return {
			name: "backup_show_file",
			readOnly: true,
			description: "Read a file's content at a specific git commit.",
			inputSchema: z.object({
				commit: z.string().describe("Git commit hash (full or short)"),
				path: z.string().describe("Vault-relative file path"),
			}),
			handler: async (params) => {
				const { commit, path } = params as { commit: string; path: string };
				if (!COMMIT_HASH.test(commit)) {
					return textResult("Error: Invalid commit hash format.");
				}
				const content = await git(this.vaultPath, [
					"show",
					`${commit}:${path}`,
				]);
				return textResult(content);
			},
		};
	}

	private backupDiff(): ToolDefinition {
		return {
			name: "backup_diff",
			readOnly: true,
			description:
				"Show the diff for a file between two commits, or a commit and the current state.",
			inputSchema: z.object({
				commit: z.string().describe("Git commit hash to diff from"),
				path: z
					.string()
					.optional()
					.describe("File path to diff (omit for all changes in commit)"),
				compareTo: z
					.string()
					.optional()
					.describe("Compare to this commit (default: parent commit)"),
			}),
			handler: async (params) => {
				const { commit, path, compareTo } = params as {
					commit: string;
					path?: string;
					compareTo?: string;
				};
				if (!COMMIT_HASH.test(commit)) {
					return textResult("Error: Invalid commit hash format.");
				}
				if (compareTo && !COMMIT_HASH.test(compareTo)) {
					return textResult("Error: Invalid compareTo commit hash format.");
				}

				const range = compareTo
					? `${commit}..${compareTo}`
					: `${commit}~1..${commit}`;
				const args = ["diff", range];
				if (path) args.push("--", path);

				const output = await git(this.vaultPath, args);
				return textResult(output || "No differences found.");
			},
		};
	}

	private backupRestore(): ToolDefinition {
		return {
			name: "backup_restore",
			description:
				"Restore a file from a previous git commit. Overwrites the current version.",
			inputSchema: z.object({
				commit: z.string().describe("Git commit hash to restore from"),
				path: z.string().describe("Vault-relative file path to restore"),
			}),
			confirm: async (params) => {
				const { commit, path } = params as { commit: string; path: string };
				// A malformed hash is the handler's error to report.
				if (!COMMIT_HASH.test(commit)) return undefined;
				try {
					await git(this.vaultPath, ["cat-file", "-e", `${commit}:${path}`]);
				} catch {
					throw new CallerError(
						`${quoteName(path)} is not in backup ${commit}, so nothing was changed.`,
					);
				}
				return `Restore ${quoteName(path)} from backup ${commit}? The current version will be replaced.`;
			},
			handler: async (params) => {
				const { commit, path } = params as { commit: string; path: string };
				if (!COMMIT_HASH.test(commit)) {
					return textResult("Error: Invalid commit hash format.");
				}
				await git(this.vaultPath, ["checkout", commit, "--", path]);
				return textResult(`Restored '${path}' from commit ${commit}.`);
			},
		};
	}

	private backupSnapshots(): ToolDefinition {
		return {
			name: "backup_snapshots",
			readOnly: true,
			description:
				"List restic backup snapshots. A direct JSON API is not yet implemented in " +
				"obsidi-backup; this returns the web UI URL where snapshots can be viewed.",
			inputSchema: z.object({}),
			handler: async () => {
				return textResult(
					`Restic snapshots are available via the backup web UI: ${this.client.baseUrl}/ui/snapshots\nA direct JSON API is not yet implemented in obsidi-backup.`,
				);
			},
		};
	}
}

function parseGitLog(
	output: string,
): Array<{ hash: string; shortHash: string; date: string; message: string }> {
	const commits: Array<{
		hash: string;
		shortHash: string;
		date: string;
		message: string;
	}> = [];
	const entries = output.split("---\n").filter((e) => e.trim());

	for (const entry of entries) {
		const lines = entry.trim().split("\n");
		if (lines.length >= 4) {
			commits.push({
				hash: lines[0],
				shortHash: lines[1],
				date: lines[2],
				message: lines[3],
			});
		}
	}

	return commits;
}
