# Changelog

## Unreleased

- Changed (behavior, `full` only): the server asks the person before `delete_note`/`delete`, `rename`, `create_note` with `overwrite: true` on an existing note, and `backup_restore`. Decline or closing the prompt changes nothing and returns `isError: true`. A client that cannot show the prompt (no form elicitation, or a protocol revision older than 2026-07-28) is not asked: the edit runs as before, and the result gains a line saying no confirmation was asked. Headless Claude Code (`claude -p`) closes the prompt itself, so these edits now change nothing there unless an `Elicitation` hook accepts them. Each such edit logs a `Destructive edit confirmation` line with its `outcome`. See "Confirming destructive edits" in the README.
- Added: note-path autocomplete through `completion/complete`. A request with `ref` `{"type":"ref/resource","uri":"vault:///{+path}"}` and argument `path` returns up to 100 vault-relative note paths matching the partial value, best match first, with the total match count. Matching ignores case and falls back to characters in order (`dn24` finds `daily-notes/2024.md`). Every tier can use it, and `limited` and `anonymous` never see dot paths. No tool changed. See "Note-path completions" in the README.
- Added: `/health` checks that the server may create files at the vault root, and reuses the result for 60 seconds. When the vault is readable but not writable, `/health` returns 503 with `"code": "vault_not_writable"`, and the full-token report gains `vault.writable`. The check asks for permission without writing a file, so it does not restart the backup debounce; it does not detect a full disk. A vault mounted read-only on purpose now reports 503 too, and the image's `HEALTHCHECK` marks that container unhealthy.
- Changed (behavior, every tier including `full`): writes are refused when a path segment contains `\` or `:`, or a `~` followed by a digit, on the requested path or a symlink's target. A synced Windows device could read such a name as a hidden folder (`\` separates folders there, and `OBSIDI~1` can be the 8.3 short name of `.obsidian`). This also refuses an existing note with an ordinary name such as `Budget ~3k.md`; rename it in Obsidian to write it through MCP. Reads and `backup_restore` are unchanged; `rename`'s link rewrite skips such notes and its reply counts those left with a stale link. Refusals log as `windows_name`. A `MCP_LIMITED_WRITE_DIRS` entry with such a name now refuses startup.
- Fixed: `limited` could write the daily-note template under another Unicode spelling of its name (NFD for NFC, or the reverse) on a filesystem that treats the two as one file, such as APFS. Protected paths are now compared after NFC normalization, and letters that differ only by case folding (such as `ſ` and `s`) now match. The instruction-file check folds names the same way.
- Added: markdown notes are readable as MCP Resources through the `vault:///{+path}` template. `resources/list` returns every note and `resources/read` returns one as `text/markdown`. Path characters other than `/` are percent-encoded (`vault:///folder/my%20note.md`). Each tier reaches the same notes as with `read_note`, under the same path policy, and only `.md` files are served. No tool changed. See "Notes as MCP Resources" in the README.
- Added: `search_content`, `search_by_tag`, `search_by_property`, and `recent_files` return a `resource_link` block for each note found (up to 100), after the unchanged JSON text. A `search_content` link's description carries the number of returned matches in that note and the first matching line. Clients on an MCP revision older than 2025-06-18 get the JSON text only.

## 0.2.0 (2026-11-15)

- Added: access tiers bound to the bearer token. `MCP_AUTH_TOKEN` keeps the `full` tier (every tool). The new `MCP_AUTH_TOKEN_LIMITED` selects `limited`: the read tools, literal-text search, `create_note` for new notes only, `append_to_note`, and `daily_note`. A tool outside the caller's tier is not registered, so it is absent from `tools/list` and refused on `tools/call`. `limited` cannot use dot paths, and it writes only `.md` files, never an agent instruction file (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, or variants such as `CLAUDE.local.md`) or the daily-note template. It is capped at 120 JSON-RPC messages per minute, with every message in a batch counted. See the README's "Access tiers" section and `docs/runbooks/rotate-mcp-tokens.md`.
- Added: `MCP_LIMITED_WRITE_DIRS`, an optional comma-separated list of vault-relative folders the `limited` tier may write under. Unset keeps writes vault-wide.
- Added: audit fields. Every dispatch line carries `tier` and a server-assigned `requestId`, plus `upstreamRequestId` from `MCP_UPSTREAM_REQUEST_ID_HEADER` (default `x-request-id`) when well formed. Refusals log once per tool and kind per minute with a count. Startup logs a fingerprint per configured token.
- Changed (behavior, every tier including `full`): writes to hidden paths are refused. That covers `create_note`, `append_to_note`, overwrite, `set_frontmatter`, `delete_note`/`delete`, `rename` at either end, and `daily_note` with a hidden `DAILY_NOTE_FOLDER`, for any segment starting with `.` (`.git/`, `.obsidian/`, `.trash/`, dotfiles), on the requested path or a symlink's target. A token that could create or append could otherwise add a command to `.git/config` (run on the next git operation in the backup container) or code to a plugin file (synced to every device). Reads of hidden paths and `backup_restore` are unchanged; `rename`'s link rewrite skips notes under hidden folders.
- Changed: a `DAILY_NOTE_TEMPLATE` whose path runs through a file (`real.md/x`) now makes `daily_note` fail with an error instead of silently using the default note. `daily_note` reads the template's `.md` file first, so an extensionless setting (as Obsidian stores it) works.
- Changed: `MCP_ALLOW_UNAUTHENTICATED=true` serves an explicit `anonymous` set (the read tools under the `limited` path policy) instead of every tool marked read-only. Backup history, plugin reads, and dot paths are no longer served without a token.
- Changed: `create_note` onto an existing note (without `overwrite`) now returns `isError: true`; the text is unchanged. Search terms, tags, property names, and headings are capped at 1024 characters.
- Changed: for `limited` and `anonymous`, an error that is neither a refusal nor a filesystem error returns `the call failed (<name>)` instead of its message, which could carry note text.
- Fixed: `search_by_property` threw for every tier once any note's frontmatter parsed to a scalar or a list.
- Changed: `/health` detail requires the `full` token, or the local loopback mode with no token configured.
- Changed: both image stages pin `node:22.23.5-alpine3.24` instead of the floating `node:22-alpine`.
- Fixed: a write through a dangling in-vault symlink that pointed outside the vault created the file outside it. Every existing path component is now checked, and dangling links are refused.
- Fixed: `create_note` without `overwrite` and `daily_note` could replace a note created between their existence check and the write. Creates are now exclusive.
- Fixed: `daily_note` accepted any `date` string, so `../x` wrote outside the daily folder. `date` must be `YYYY-MM-DD`.
- Fixed: `backup_restore` with `path: "*"` restored every file in the vault. Git now treats every path argument literally.
- Fixed: two regular expressions a `limited` caller could feed its own text backtracked quadratically, stalling the server for every tier. One was the heading match in `append_to_note` (a whitespace-only `heading` on a long line of spaces: about 30 s at 100 KB). The other was the wikilink scan behind `file_metadata` and `rename` (a note of `[` characters). Both are now linear, and a whitespace-only `heading` is refused.
- Fixed: `append_to_note` rewrote the whole note from a stale read, losing a concurrent edit. A tail append now uses `O_APPEND`, and a heading insert refuses when the note changed. A heading-shaped line inside frontmatter is no longer an insert target. A heading insert also refuses when an editor replaced the note (saved by rename) while it was read, instead of writing to the replaced file and reporting success.
- Fixed: two in-process writes to one note could still interleave: a heading insert and a second insert or a tail append both passed the change check, and the later write dropped the other's text. `append_to_note` (tail and heading) and note overwrites now queue per file, across tiers. `set_frontmatter` and the link rewrite after `rename` (both `full` only) still read outside that queue, so a concurrent append to the same note can be lost there.
- Fixed: a write opened its target by name after the path check, so a symlink swapped in between could redirect it to `.git/config` or outside the vault. Writes now open the checked real target with `O_NOFOLLOW` and refuse a link that appeared there after the check. A swapped parent folder is not covered.
- Fixed: when `DAILY_NOTE_TEMPLATE` named a symlink, `limited` could still write the file it pointed to under that file's own name. The file it resolves to is now protected too, including one that does not exist yet (a dangling template link, or a template under a linked folder). If the template path cannot be resolved for another reason (a symlink loop, a permission error), `limited` writes are refused until it is fixed.

- Changed: the image workflow pins every third-party action to a full commit
  SHA, with the release version in a trailing comment, so a re-pointed upstream
  tag cannot change what runs in the job that pushes, signs, and attests the
  image. Dependabot (`.github/dependabot.yml`) opens weekly PRs to update the
  pins.
  Minor and patch updates arrive as one grouped PR; major updates arrive
  individually.

- Fixed: the image workflow signed and attested a manifest digest read back
  through the short-sha tag, which a second run for the same commit (a `main`
  push and a `v*` tag push) could overwrite. It now signs and attests the
  digest from its own `imagetools create --metadata-file` result.

- Fixed: the main-branch image build hung on arm64 under QEMU (`npm ci` hit an
  illegal-instruction crash and ran to the 6-hour limit, so nothing published).
  Each platform now builds on a native runner (`ubuntu-24.04-arm` for arm64),
  the manifest is merged afterwards, pull requests build both platforms, and
  every job has a 20-minute timeout.

- **Breaking:** require a credential for MCP access beyond loopback. The default
  bind is now `127.0.0.1`. Set `MCP_AUTH_TOKEN` (at least 32 characters) to
  require `Authorization: Bearer <token>` on the MCP path, compared in constant
  time. A non-loopback bind (including the name `localhost` and the container
  image's `0.0.0.0`) or a non-empty `MCP_ALLOWED_HOSTS` without a token refuses
  to start unless `MCP_ALLOW_UNAUTHENTICATED=true`, which serves read-only
  tools only. Write tools (`create_note`, `append_to_note`, `delete_note`,
  `delete`, `set_frontmatter`, `rename`, `daily_note`, `backup_restore`,
  `run_dataview_query`) are never reachable off loopback without the token.
  `/health` returns status only to callers without the token, and to everyone
  in read-only mode.
  Tools advertise `annotations.readOnlyHint`; write-tool calls are logged.
  `MCP_HTTP_PATH` must be a literal path below `/`, not under `/health`.

- Refresh the security dependency group and align Vitest/coverage-v8 at 5.0.4
  so clean installs no longer fail peer resolution. Development now requires
  Node 22.12+, 24, or 26+ as supported by Vitest 5; coverage floors are unchanged.

- Await asynchronous MCP cleanup before successful process exit, while HTTP
  shutdown starts concurrently and the existing ten-second timeout remains.

- Validate HTTP Host and Origin with the SDK before parsing or dispatch; default
  to loopback at the configured port. `MCP_ALLOWED_HOSTS` explicitly permits
  additional LAN/Tailscale endpoints or HTTPS proxy origins. Existing remote
  clients must opt in; mismatched hosts, schemes or ports now receive 403.

- Reject idle event subscriptions because this service publishes no events;
  expose the real-process SDK smoke probe as `npm run test:smoke`.

- Match `backup_status` to the sidecar’s actual `/health` response; preserve
  unknown fields and tolerate absent optional uptime across sidecar versions.

- Upgrade to the official MCP v2 SDK (server/client 2.3.1, Node adapter 2.1.1).
  HTTP supports protocol 2026-07-28 through a fresh server per request and keeps
  older clients working through the SDK's stateless compatibility handler.

- JSON-returning tools advertise an MCP `outputSchema` and return validated
  `structuredContent` alongside their existing JSON text. `vault_structure` uses
  `{ entries: [...] }` and `recent_files` uses `{ files: [...] }` for the structured
  object; their text fallbacks remain arrays. Other JSON tools keep the same
  object shape in both representations.
