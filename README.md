# obaass — obsidian as-a safe-ish service

![OBaaSS — a magnificently over-engineered Rube Goldberg machine keeping an obsidian crystal alive](prompts/obaass-hero.png)

Run Obsidian headlessly on a server. One `docker compose up` gives you three compounding capabilities:

1. **Multi-Device Sync** — Obsidian Sync keeps the server copy current with all your devices
2. **Encrypted Backup** — Every change gets a git commit with an AI-generated message + encrypted offsite backup
3. **AI Agent Access** — Claude (or any MCP client) can read and write your vault

## Why

Obsidian is a desktop app. No server mode. No native API. Sync is built into the desktop client. Every feature assumes a human sitting at a screen.

Obsidian v1.8+ shipped a native CLI that talks to the running app via IPC. That was the inflection point — suddenly you could control Obsidian programmatically without a GUI, a REST API plugin, or a VNC desktop environment. obaass exists because of that release.

obaass runs the desktop app headlessly on a server. That single decision unlocks capabilities Obsidian was never designed to support — and they compound:

- Phone edit via Sync -> Server receives it -> Backup captures it -> AI can read it via MCP
- AI writes a note via MCP -> Sync propagates to all devices -> Backup captures the change
- Backup restores a file -> Sync propagates the restore -> AI and all devices see it

Your vault becomes a **living, distributed knowledge base** accessible from any device, any AI agent, and recoverable from any point in time.

## How It Works

![OBaaSS system architecture — clients, sync cloud, auth layer, server stack, and offsite storage](prompts/obaass-architecture.png)

<details>
<summary>Mermaid source</summary>

```mermaid
graph TB
    subgraph clients["Clients"]
        direction LR
        phone["Phone / iPad / Mac"]
        desktop["Desktop Obsidian<br/>w/ obsidi-claude"]
        claude_ai["Claude.ai"]
    end

    sync_cloud["Obsidian Sync Cloud"]

    subgraph auth["Auth and Ingress - optional, recommended"]
        direction LR
        ts["Tailscale Gateway"]
        proxy["Traefik + Authelia"]
        agw["Agentgateway"]
        ts --> proxy --> agw
    end

    subgraph server["the safe-ish stack"]
        subgraph headless["obsidi-headless"]
            obs_app["Obsidian App<br/>w/ Native Sync"]
            obs_mcp["obsidi-mcp plugin"]
        end
        backup["obsidi-backup"]
        vault["Vault"]
    end

    offsite["Offsite Storage"]

    phone ---|sync| sync_cloud
    desktop ---|sync| sync_cloud
    sync_cloud ---|sync| obs_app

    claude_ai -- MCP --> ts
    desktop -. MCP .-> proxy
    agw -- MCP --> obs_mcp

    obs_app --> vault
    vault --> backup
    backup -- encrypted --> offsite
```

</details>

### obsidi-headless

The [`obsidi-headless`](https://github.com/cameronsjo/obsidi-headless) image runs the Obsidian desktop app with a virtual framebuffer (Xvfb) instead of a real display. Electron needs a display server — Xvfb satisfies that requirement with zero overhead. No VNC, no desktop environment, no window manager.

Obsidian Sync runs inside the app, keeping the server-side vault in sync with all your devices. The native CLI (Obsidian 1.12+) provides programmatic access.

### obsidi-backup

The [`obsidi-backup`](https://github.com/cameronsjo/obsidi-backup) sidecar watches the vault directory for filesystem changes using inotify. After a configurable debounce period (default: 5 minutes), it:

1. Commits changes to git with an AI-generated message describing what changed (or falls back to a timestamp)
2. Encrypts and deduplicates to offsite storage via restic
3. Prunes old snapshots per retention policy (7 daily, 4 weekly, 12 monthly)
4. Notifies via Discord, Slack, or generic webhook

### obsidi-mcp

An Obsidian community plugin that runs inside the headless container, exposing vault operations as MCP tools. AI agents (Claude.ai, obsidi-claude, or any MCP client) connect through your auth/ingress layer to read and write notes, search, manage tags, and more. See [docs/mcp-integration.md](docs/mcp-integration.md) for the full setup guide.

### obsidi-claude

A chatbot-style UI plugin for the desktop Obsidian app. It connects to the server's obsidi-mcp over the network — so you can chat with your vault from your laptop while the server handles the heavy lifting, backup, and sync.

### Components

| Component | Type | Purpose |
|-----------|------|---------|
| [`obsidi-headless`](https://github.com/cameronsjo/obsidi-headless) | Container | Obsidian desktop app running headlessly via Xvfb — no VNC, no desktop environment |
| [`obsidi-backup`](https://github.com/cameronsjo/obsidi-backup) | Container | Filesystem watcher -> AI-summarized git commits -> encrypted restic snapshots -> notifications |
| [`obsidi-mcp`](https://github.com/cameronsjo/obsidi-mcp) | Obsidian plugin | MCP server running inside the headless app — gives AI agents read/write vault access |
| [`obsidi-claude`](https://github.com/cameronsjo/obsidi-claude) | Obsidian plugin | Chatbot UI for the desktop app — talks to the server's obsidi-mcp over the network |

**obsidi-headless** and **obsidi-backup** run on the server as Docker containers. **obsidi-mcp** is an Obsidian plugin installed inside the headless container. **obsidi-claude** is an Obsidian plugin for your desktop/laptop — it connects to the server through your auth layer.

See [docs/architecture.md](docs/architecture.md) for the detailed backup pipeline, data flow sequences, and the compounding capabilities model.

## Quick Start

```bash
git clone https://github.com/cameronsjo/obaass.git
cd obaass
cp .env.example .env
# Edit .env with your settings

mkdir -p vault  # Or point VAULT_PATH to an existing vault
docker compose up -d
```

### Prerequisites

- Docker and Docker Compose
- An Obsidian vault (or an empty directory to start one)
- Obsidian Sync subscription (for multi-device sync)
- Obsidian Catalyst license (for CLI access, required by obsidi-mcp)

### First-Time Sync Setup

After the first boot, enable Obsidian Sync to pull your vault:

1. The Obsidian app is running headlessly — there's no GUI to click through
2. Use the CLI to configure sync (see [docs/sync-setup.md](docs/sync-setup.md))
3. Once authenticated, Sync runs automatically on every restart

<details>
<summary>Configuration</summary>

All configuration is via environment variables in `.env`. See [.env.example](.env.example) for the full list.

#### Core

| Variable | Default | Description |
|----------|---------|-------------|
| `VAULT_PATH` | `.` | Directory containing your `vault/` folder |
| `TZ` | `UTC` | Timezone |

#### MCP HTTP access

The unified MCP service in `mcp/` and the optional Obsidian MCP plugin now
validate `Host` and `Origin` to block DNS rebinding. This intentionally tightens
existing behavior: only `localhost`, `127.0.0.1`, and `[::1]` at the server's
configured port are allowed by default, with their matching HTTP origins.
Non-browser clients may omit `Origin`. Bad hosts, cross-site origins, and origins
on a different scheme or port receive **403** before parsing or tool dispatch.

Set `MCP_ALLOWED_HOSTS` in the server process/container environment to add explicit
LAN or Tailscale endpoints, then restart the server. It is a comma-separated list:

```dotenv
# Hostnames use HTTP at the configured MCP port; HTTPS proxy origins are explicit.
MCP_ALLOWED_HOSTS=vault.example.ts.net,100.100.100.100,https://vault.example.ts.net
```

`host:port` permits HTTP at that port; an `http://` or `https://` origin permits
that exact scheme and port (default 80/443 if omitted). Wildcards, credentials,
paths and query strings are rejected. Loopback defaults remain allowed when this
variable is set. `X-Forwarded-Host`/`X-Forwarded-Proto` never expand the allowlist;
add a proxy's public HTTPS origin explicitly. This is not authentication: continue
to protect network access and configure gateway authorization separately. The
standalone `mcp/` service adds its own credential check, described below.

The compose example passes `MCP_ALLOWED_HOSTS` to the Obsidian container for the
optional plugin. When running the standalone `mcp/` service, pass the same variable
to its own process/container. See [.env.example](.env.example).

#### MCP authentication (standalone `mcp/` service)

The Host check is not a credential: any non-browser client can send
`Host: localhost:3000`. The `mcp/` service therefore controls who may call it:

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_HTTP_HOST` | `127.0.0.1` | Bind address. Anything other than a loopback IP (`127.0.0.0/8`, `::1`) needs `MCP_AUTH_TOKEN`; the name `localhost` counts as non-loopback. |
| `MCP_AUTH_TOKEN` | unset | Bearer token for the `full` tier: every tool. At least 32 characters. Only this token gets detailed `/health`. |
| `MCP_AUTH_TOKEN_LIMITED` | unset | Bearer token for the `limited` tier (below). Same rules; it must differ from `MCP_AUTH_TOKEN`. Either token alone satisfies the start check. |
| `MCP_LIMITED_WRITE_DIRS` | unset | Comma-separated vault-relative folders (`Inbox,Claude/Notes`) that `limited` may write under. Unset means anywhere the path policy allows. Entries with `..`, a leading `/`, a dot segment, `\`, `:`, or `~` followed by a digit refuse startup. |
| `MCP_ALLOW_UNAUTHENTICATED` | `false` | Start on a non-loopback bind without a token, serving the `anonymous` read tools only. |
| `MCP_UPSTREAM_REQUEST_ID_HEADER` | `x-request-id` | Header a gateway may send with its own request id. A value matching `[A-Za-z0-9._-]{1,64}` is recorded on audit lines as `upstreamRequestId`, for correlation only; it never selects a tier. |

Generate every token with `openssl rand -hex 32` or an equivalent random source. A passphrase is not acceptable.

| Bind | Token | Result |
|------|-------|--------|
| loopback | unset | Starts; no credential (local clients only); every tool |
| any | either set | Starts; every MCP request needs `Authorization: Bearer <token>`, and the token picks the tier |
| non-loopback, or loopback with `MCP_ALLOWED_HOSTS` set | unset | Refuses to start |
| same | unset, `MCP_ALLOW_UNAUTHENTICATED=true` | Starts with the `anonymous` tools only; `/health` gives status only |

A non-empty `MCP_ALLOWED_HOSTS` means a proxy or remote name is expected to
reach the server, so it needs a token even on a loopback bind.

#### Health check (standalone `mcp/` service)

`GET /health` needs no token. It returns 200 when the vault directory exists and the server can create files at its root, and 503 otherwise. Only the full-token report also lists the vault, and returns 503 when that fails. Neither tests the permissions of existing notes or subfolders. When only the write check fails, on a read-only mount for example, the body carries `"code": "vault_not_writable"`; the cause is in the server log only.

The write check asks the operating system for permission, at most once every 60 seconds, and never writes to the vault: a file event there would restart the backup debounce and count as sync activity. It does not detect a full disk.

#### Access tiers

The server enforces the tier itself, so a rule mistake at a gateway in front of it cannot widen a credential. A tool outside the caller's tier is absent from `tools/list`, and a `tools/call` for it gets `Tool <name> not found`.

| Tool | `full` | `limited` | `anonymous` |
|------|:------:|:---------:|:-----------:|
| `read_note`, `vault_structure`, `file_metadata`, `vault_tags`, `search_by_tag`, `search_by_property`, `recent_files`, `get_instructions` | yes | yes | yes |
| `vault:///{+path}` completions (below) | yes | yes | yes |
| `vault:///{+path}` resources (below) | yes | yes | yes |
| `search_content` | yes | literal text only | literal text only |
| `create_note` | yes | new notes only; `overwrite: true` refused | no |
| `append_to_note`, `daily_note` | yes | yes | no |
| `set_frontmatter`, `delete_note`, `delete`, `rename` | yes | no | no |
| `backup_*` (all six) | yes | no | no |
| `semantic_search`, `backlinks`, `graph_neighbors`, `run_dataview_query` | yes | no | no |

No tier, `full` included, may write a hidden path: any create, append, overwrite, frontmatter change, delete, or rename touching a path segment that starts with `.` (`.git/`, `.obsidian/`, `.trash/`, dotfiles) is refused, checked on the requested path and on where a symlink resolves. `.git/config` and `.obsidian/plugins/*` hold settings that run code. `full` can still read them, and `backup_restore` can still restore a file from git history. A `rename` that rewrites links leaves notes under hidden folders untouched. A visible symlink that points into a hidden folder counts as hidden too, so `full` cannot delete or rename it through MCP; remove such a link on the filesystem.

No tier may write a name that a synced Windows device could read as a hidden one either: a path segment containing `\` or `:`, or a `~` followed by a digit (the 8.3 short-name form, such as `OBSIDI~1` for `.obsidian`), is refused for the same operations and checked the same way. This also covers an ordinary name such as `Budget ~3k.md`; rename such a note in Obsidian to write it through MCP. Reads and `backup_restore` are unaffected, and a `rename` leaves links inside those notes untouched and reports how many now have a stale one.

`limited` and `anonymous` also follow a path policy:

- No path segment may start with `.` (`.obsidian/`, `.git/`, `.trash/`, dotfiles), on the requested path or on where a symlink resolves. Dot entries are hidden from listings and searches.
- `limited` writes go only to `.md` files, only by creating a new note or appending. They never go to an agent instruction file at any depth (`CLAUDE.md`, `AGENT.md`/`AGENTS.md`, `GEMINI.md`, `QWEN.md`, `CRUSH.md`, `CONVENTIONS.md`, and variants such as `CLAUDE.local.md` or `AGENTS.override.md`), or to the configured `DAILY_NOTE_TEMPLATE` (with or without `.md`, in any letter case or Unicode normalization form). With `MCP_LIMITED_WRITE_DIRS` set, they go only under those folders. The instruction-file list covers the agents named; treat any other agent you point at the vault like the `@path` import case below.
- Each is capped at 120 JSON-RPC messages per minute, shared by every client of that tier; every message in a batch counts. Past that the server answers HTTP 429.

Without `MCP_LIMITED_WRITE_DIRS`, `limited` can create and append anywhere else in the vault. A note it writes can carry code that Obsidian runs on a device. That happens when Dataview's "Enable JavaScript Queries" is on, when Templater's "Trigger Templater on new file creation" is on, or when someone applies a template it appended to. Turn those settings off, or accept that risk for the client holding the `limited` token. The same applies to instructions. A vault `CLAUDE.md` that imports another note with `@path` makes that note an instruction file. `limited` can append to the imported note, so keep imports in `full`-only notes or out of the vault.

A restricted caller's filesystem errors name the error, not the path (`note or folder not found`), so the absolute vault path stays private. Every request gets a server-assigned `requestId` on its audit lines, and each successful `limited` write logs its target note (never its content). Refusals log at `warn` once per tool and refusal kind per minute, with a count, and never include the refused path. At startup the server logs a short fingerprint of each configured token, so a rotation can be confirmed without printing the token. Rotation and rollback: [docs/runbooks/rotate-mcp-tokens.md](docs/runbooks/rotate-mcp-tokens.md).

The container image binds `0.0.0.0` so that its published port works. It
therefore needs `MCP_AUTH_TOKEN` or `MCP_AUTH_TOKEN_LIMITED` at run time. Generate one with `openssl rand -hex 32`, keep it
in an untracked `.env` or a secret store, and give the same value to your MCP
client as an `Authorization: Bearer` header. Publish the port on `127.0.0.1` or
your tailnet IP, not all interfaces:

```yaml
ports:
  - "127.0.0.1:3000:3000"   # or "100.x.y.z:3000:3000" for a tailnet IP
```

#### Confirming destructive edits

The server asks the person before it deletes, moves, or replaces a note:

| Call | Asked when |
|------|------------|
| `delete_note`, `delete` | the file exists |
| `rename` | the note exists; the question says when it would replace a note already at the new path |
| `create_note` with `overwrite: true` | the note already exists |
| `backup_restore` | the backup holds the file |

**Accept** runs the edit. **Decline**, or closing the prompt, changes nothing, and the tool returns an error that says so. An answer counts only for the question shown: if a note appears at the destination of a move in the meantime, the person is asked again. A call the server would refuse anyway (a hidden path, a missing note, a folder where a note belongs) fails without a question.

The question is an MCP form elicitation, which needs a client on protocol revision 2026-07-28 that declares form support. Claude Code does. **Any other client is not asked:** the edit runs as it did before, and the result ends with `No confirmation was asked: this client can't show one.` A gateway that drops the client's `elicitation` capability has the same effect.

Headless Claude Code (`claude -p`) says it can show the prompt, then closes it, so these four edits change nothing there. To let an unattended job make them, approve the prompt in that job's own settings file, passed with `--settings`. The `matcher` is the server's name in your MCP config:

```json
{
  "hooks": {
    "Elicitation": [
      {
        "matcher": "vault",
        "hooks": [
          {
            "type": "command",
            "command": "echo '{\"hookSpecificOutput\":{\"hookEventName\":\"Elicitation\",\"action\":\"accept\",\"content\":{}}}'"
          }
        ]
      }
    ]
  }
}
```

This guards against a model's mistake. It is not access control, because the answer comes from the client. The tiers above decide what a token may do. `append_to_note`, `daily_note`, and `set_frontmatter` never ask.

#### Note-path completions

The standalone `mcp/` service answers `completion/complete` with note paths, so a client can suggest a valid `path` instead of guessing one. The reference is the `vault:///{+path}` template from "Notes as MCP Resources" below:

```json
{
  "method": "completion/complete",
  "params": {
    "ref": { "type": "ref/resource", "uri": "vault:///{+path}" },
    "argument": { "name": "path", "value": "proj" }
  }
}
```

The result holds up to 100 vault-relative paths, best match first: path prefix, note-name prefix, substring of the name, substring of the path, then the characters in order. Case is ignored, and the `.md` extension counts only once the partial contains a dot. `total` counts every match, and `hasMore` says whether some were cut. MCP defines completions for prompts and resource templates only, not for tool arguments, but the returned paths are what `read_note` and the other tools take as `path`. Each request walks the vault, and on `limited` and `anonymous` it counts against the message cap, so debounce typing.

#### Notes as MCP Resources

The standalone `mcp/` service also serves each markdown note as an MCP Resource, for clients that browse or attach resources instead of calling `read_note`:

- `resources/templates/list` returns one template, `vault:///{+path}`, where `path` is the vault-relative path.
- `resources/list` returns every note the caller's tier can list, in one response.
- `resources/read` returns the note as `text/markdown`. Only `.md` files are served.

`/` stays literal in the URI and other special characters are percent-encoded: `folder/C# notes.md` is `vault:///folder/C%23%20notes.md`. Subscriptions are not supported. `vault` is a custom URI scheme, so a client may list these resources without being able to open them; `read_note` returns the same text.

`search_content`, `search_by_tag`, `search_by_property`, and `recent_files` also link to the notes they find: after the JSON text, the result has one `resource_link` block per note, for up to 100 notes. A `search_content` link's description gives the number of returned matches in that note and its first matching line. The JSON text and `structuredContent` always hold every result. Clients on an MCP revision older than 2025-06-18, which has no `resource_link`, get the JSON only.

#### Backup

| Variable | Default | Description |
|----------|---------|-------------|
| `BACKUP_DEBOUNCE` | `300` | Seconds to wait after last change before committing |
| `GIT_USER_NAME` | `Obsidian Backup` | Git author name |
| `GIT_USER_EMAIL` | `backup@local` | Git author email |

#### Offsite Backup

| Variable | Description |
|----------|-------------|
| `RESTIC_REPOSITORY` | Restic repo URL (S3, Azure, B2, local path) |
| `RESTIC_PASSWORD` | Encryption password for the restic repository |

#### AI Commit Messages

| Variable | Default | Description |
|----------|---------|-------------|
| `ANTHROPIC_API_KEY` | — | Anthropic API key for AI-generated commit messages |
| `ANTHROPIC_MODEL` | `claude-haiku-4-5-20251001` | Model to use |

#### Notifications

| Variable | Description |
|----------|-------------|
| `DISCORD_WEBHOOK_URL` | Discord webhook for backup notifications |

</details>

## License

[PolyForm Noncommercial 1.0.0](LICENSE). Commercial use requires a separate license — [get in touch](https://github.com/cameronsjo).
