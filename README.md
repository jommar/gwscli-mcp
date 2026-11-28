# @jommar/gwscli-mcp

A minimal, per-account Model Context Protocol (MCP) stdio server wrapping Google's official [`gwscli`](https://developers.google.com/workspace/guides/workspace-cli) CLI.

## Overview & Architecture

`gwscli-mcp` bridges AI agents and MCP clients to Google Workspace through Google's official `gwscli` binary rather than re-implementing Workspace REST APIs:

- **Strict 1-instance-per-account isolation:** Each running `gwscli-mcp` process serves exactly one Google account, configured solely through environment variables (no config files, no in-process cross-account routing). To use multiple Google accounts (such as personal and work), register one MCP server entry per account.
- **Dynamic discovery (future-proof):** Google warns that `gwscli` command signatures and output schemas may change without backward compatibility. Instead of hardcoding Workspace tool schemas, `gwscli-mcp` exposes four stable tools (`gws_status`, `gws_discover`, `gws_run`, `gws_update`) so newly added Google Workspace services and actions work automatically as `gwscli` evolves, and `gwscli` itself can be updated without a built-in self-updater.
- **No REST API fallback:** All Workspace operations execute through `gwscli` directly (`shell: false`, no shell interpolation).
- **Fail-closed Human-in-the-Loop (HITL) bridge:** When Google Workspace requires user approval for a sensitive write—or before `gws_update` downloads or replaces the `gwscli` binary—`gwscli-mcp` uses MCP v2 form elicitation (`inputRequired.elicit()`), failing closed whenever approval is unavailable, declined, cancelled, tampered with, or timed out.

> **Note:** `gwscli` is Google's official static Go CLI wrapping Google Workspace remote MCP servers (`calendar`, `chat`, `docs`, `drive`, `gmail`, `people`, `sheets`, `slides`, `tasks`). It is distinct from the unrelated community `gws` REST CLI (`GOOGLE_WORKSPACE_CLI_*`).

---

## Prerequisites & Installation

### Prerequisites

- **Node.js `>=22`** (ESM runtime)
- **Google Workspace CLI (`gwscli`)** installed on the host machine

### 1. Install or Update `gwscli`

**Linux & macOS** (requires `bash` and `curl`):

```bash
curl -fsSL https://dl.google.com/workspace-cli/install.sh | bash
```

By default, the installer places the binary at `~/.local/bin/gwscli` (override with `GWSCLI_INSTALL_DIR`) and stores documentation/notices in `~/.gwscli/`. Ensure `~/.local/bin` is on your `PATH`.

**Windows:**

Download the official `gwscli.exe` binary from Google's Workspace CLI documentation, place it in a directory on your `PATH` (for example, `%LOCALAPPDATA%\gwscli\gwscli.exe`), or set `GWSCLI_BIN` to its full path when configuring the MCP server.

**Installing or updating via `gws_update` (any OS, no `bash` or `curl` required):**

`gwscli` has no built-in self-update command. From any MCP client that supports form elicitation, you can invoke `gws_update` to install or upgrade the local `gwscli` binary directly:

- Downloads Google's official prebuilt binary from `https://dl.google.com/workspace-cli/<platform>/<binary>` for the host OS/architecture (`linux` `x64`/`arm64`, `darwin` `arm64`/`x64`, `win32` `x64`/`arm64`).
- Stages the download in the target directory, verifies `<tmp> version`, and atomically swaps the binary only if the downloaded version is newer (cleaning up temporary files in all cases).
- Preserves existing `GWSCLI_CONFIG_HOME` / `XDG_CONFIG_HOME` OAuth credentials across upgrades.
- Requires explicit user approval via MCP form elicitation before any download or disk write.

Verify installation on any OS:

```bash
gwscli version
```

### 2. Build `@jommar/gwscli-mcp`

```bash
git clone <repo-url> gwscli-mcp
cd gwscli-mcp
npm install
npm run build
```

This compiles the TypeScript source into `dist/src/index.js` (also exposed as the `gwscli-mcp` package binary). Optional verification:

```bash
npm run typecheck && npm run lint && npm test
```

---

## Account Setup & Multi-Account Isolation

Authentication (`gwscli auth setup` and `gwscli auth login`) is intentionally a manual terminal step performed outside the MCP server. `gwscli-mcp` never opens a browser OAuth flow or mutates credentials.

### 1. Create an OAuth Client (1-Click Personal Mode)

Open Google Cloud's Personal Mode OAuth setup link in your browser to enable the required Workspace + Workspace MCP APIs and create a desktop OAuth client tagged for agent use (`isAgent=true`):

```text
https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true
```

Download the resulting OAuth client credentials JSON, then initialize `gwscli` in your terminal:

```bash
gwscli auth setup
```

### 2. Sign In with Least-Privilege Scopes

Start with the read-only bundle and add write scopes incrementally only for actions you actually need (`gwscli auth login` uses incremental OAuth scopes, so you do **not** need to re-run `auth setup`):

```bash
# Start read-only (intentionally omits drive.file and userinfo.profile)
gwscli auth login --bundle=readonly

# Inspect scopes required by a specific action without signing in
gwscli auth login --print-scope-only gmail send_message

# Grant write scopes for specific actions only (recommended, least privilege)
XDG_CONFIG_HOME=~/.config/gwscli-personal gwscli auth login "gmail create_draft" "calendar create_event" "tasks create_task"

# Or grant full read + write scopes for specific apps
XDG_CONFIG_HOME=~/.config/gwscli-personal gwscli auth login "gmail" "calendar" "tasks" "docs"

# Or grant full read + write scopes across all Workspace apps
XDG_CONFIG_HOME=~/.config/gwscli-personal gwscli auth login

# Verify active authentication and granted scopes
XDG_CONFIG_HOME=~/.config/gwscli-personal gwscli auth status
```

### 3. Multi-Account Profile Folders

`gwscli` does not provide a `--profile` flag; it stores `config.json` in the OS user configuration directory:

| OS | Default `gwscli` config path |
| --- | --- |
| Linux | `~/.config/gwscli/config.json` (honors `XDG_CONFIG_HOME`) |
| macOS | `~/Library/Application Support/gwscli/config.json` |
| Windows | `%AppData%\gwscli\config.json` |

When `GWSCLI_CONFIG_HOME` is set on `gwscli-mcp`, the server injects it as `XDG_CONFIG_HOME` into every spawned `gwscli` subprocess.

**Linux multi-account setup example:**

```bash
# Personal account profile
mkdir -p ~/.config/gwscli-personal
XDG_CONFIG_HOME=~/.config/gwscli-personal gwscli auth setup
XDG_CONFIG_HOME=~/.config/gwscli-personal gwscli auth login --bundle=readonly

# Work account profile
mkdir -p ~/.config/gwscli-work
XDG_CONFIG_HOME=~/.config/gwscli-work gwscli auth setup
XDG_CONFIG_HOME=~/.config/gwscli-work gwscli auth login --bundle=readonly
```

> **macOS / Windows note:** Go's `os.UserConfigDir()` resolves `XDG_CONFIG_HOME` on Linux, `HOME` on macOS, and `AppData` on Windows. If you run multiple accounts on macOS or Windows, verify with `gws_status` that each MCP instance reports the expected account profile, and isolate `HOME` (macOS) or `AppData` (Windows) in the server's environment block if needed.

---

## Configuration Reference

All settings are provided via environment variables on the MCP server process:

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `GWSCLI_BIN` | No | `gwscli` on `PATH`, then `~/.local/bin/gwscli` (Linux/macOS) or `~/bin/gwscli.exe` (Windows) | Explicit path to the `gwscli` executable (e.g., `/usr/local/bin/gwscli` or `C:\Tools\gwscli\gwscli.exe`). |
| `GWSCLI_CONFIG_HOME` | No | Unset (inherits OS default) | Per-account config directory injected as `XDG_CONFIG_HOME` into every spawned `gwscli` subprocess. |
| `GWSCLI_ACCOUNT_LABEL` | No | Unset | Human-readable label (e.g., `personal`, `work`) embedded in MCP server `instructions` and returned by `gws_status` so the host model can tell accounts apart. |
| `GWSCLI_TIMEOUT_MS` | No | `30000` | Positive integer subprocess timeout in milliseconds. Invalid or non-positive values fail fast at startup. |
| `GWSCLI_HITL_TTL_MS` | No | `120000` | Positive integer lifetime in milliseconds for pending approval requests (both parked `gws_run` HITL prompts and `gws_update` confirmations) before failing closed. |
| `GWSCLI_TELEMETRY_ENABLED` | No | `"0"` | Controls `gwscli` command telemetry in spawned subprocesses. Disabled (`"0"`) by default; set to `"1"` to opt in. |
| `GWSCLI_AUTO_ALLOW_READ_HITL` | No | `"0"` | Opt-in flag (`"1"` or `"true"` to enable; `"0"` or `"false"` to disable) that auto-approves (`ALLOW_ONCE`) external-content read HITL prompts **only** for allowlisted read-only actions (including sequential prompts in a single command). Write actions, unknown actions, and app tool-approval prompts always remain fail-closed. Not forwarded to `gwscli` subprocesses. |

---

## Wiring into MCP Clients & OpenCode V2

Register one stdio MCP server entry per Google account. Replace `/path/to/gwscli-mcp/dist/src/index.js` and profile paths with your local paths (or use `gwscli-mcp` directly if installed globally via `npm link` / `npm install -g`).

### Generic MCP Client (stdio JSON)

```json
{
  "mcpServers": {
    "gws_personal": {
      "command": "node",
      "args": ["/path/to/gwscli-mcp/dist/src/index.js"],
      "env": {
        "GWSCLI_CONFIG_HOME": "~/.config/gwscli-personal",
        "GWSCLI_ACCOUNT_LABEL": "personal",
        "GWSCLI_TELEMETRY_ENABLED": "0"
      }
    },
    "gws_work": {
      "command": "node",
      "args": ["/path/to/gwscli-mcp/dist/src/index.js"],
      "env": {
        "GWSCLI_CONFIG_HOME": "~/.config/gwscli-work",
        "GWSCLI_ACCOUNT_LABEL": "work",
        "GWSCLI_TELEMETRY_ENABLED": "0"
      }
    }
  }
}
```

> Use expanded absolute paths in `GWSCLI_CONFIG_HOME` if your MCP host does not expand `~` in environment variables.

### OpenCode V2 (`opencode.jsonc`)

OpenCode V2 registers local stdio servers under `mcp.servers.<name>` with `type: "local"`, `command`, `environment`, `codemode`, `protocol`, and `timeout`. Use `{env:VAR}` (not `$VAR`) if referencing host environment variables:

```jsonc
{
  "mcp": {
    "servers": {
      "gws_personal": {
        "type": "local",
        "command": ["node", "/path/to/gwscli-mcp/dist/src/index.js"],
        "environment": {
          "GWSCLI_CONFIG_HOME": "{env:HOME}/.config/gwscli-personal",
          "GWSCLI_ACCOUNT_LABEL": "personal",
          "GWSCLI_TELEMETRY_ENABLED": "0"
        },
        "codemode": true,
        "protocol": "auto",
        "timeout": {
          "startup": 30000,
          "catalog": 30000
        }
      },
      "gws_work": {
        "type": "local",
        "command": ["node", "/path/to/gwscli-mcp/dist/src/index.js"],
        "environment": {
          "GWSCLI_CONFIG_HOME": "{env:HOME}/.config/gwscli-work",
          "GWSCLI_ACCOUNT_LABEL": "work",
          "GWSCLI_TELEMETRY_ENABLED": "0"
        },
        "codemode": true,
        "protocol": "auto",
        "timeout": {
          "startup": 30000,
          "catalog": 30000
        }
      }
    }
  }
}
```

---

## Tools Reference

Each server instance exposes four tools:

### `gws_status`

Inspects the `gwscli` installation and authentication status for this server's account without triggering any interactive login.

- **Annotations:** `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: false`
- **Parameters:** none
- **Behavior:** Runs `gwscli version` and `gwscli auth status` (never `auth login` or `auth setup`). Returns `accountLabel`, `configHome`, `binaryPath`, `version`, `authenticated` (`boolean`), and `authStatusText`. If the binary is missing or unauthenticated, returns actionable terminal setup guidance.

### `gws_discover`

Dynamically discovers available Google Workspace services, actions, CLI flags, OAuth scopes, and output JSON Schemas without executing any action. Works unauthenticated against Google's remote Workspace MCP endpoints.

- **Annotations:** `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true`
- **Parameters:**
  - `service` (`string`, optional): Workspace service name (e.g., `gmail`, `calendar`, `drive`, `docs`, `sheets`, `slides`, `tasks`, `chat`, `people`). Omit to list all top-level services (`gwscli --help`).
  - `action` (`string`, optional): Action name within `service` (requires `service`). Runs `gwscli <service> <action> --help`.
  - `showScopes` (`boolean`, optional, default `false`): Appends `--show-scopes` to display supported and recommended minimal OAuth scopes.
  - `includeSchema` (`boolean`, optional, default `false`): Also runs `gwscli <service> <action> --schema` and returns the parsed output JSON Schema.

### `gws_run`

Executes a Google Workspace CLI action (`gwscli <service> <action> [args...]`).

- **Annotations:** `readOnlyHint: false`, `openWorldHint: true`
- **Parameters:**
  - `service` (`string`, required): Workspace service identifier matching `/^[a-zA-Z0-9_-]+$/`.
  - `action` (`string`, required): Action identifier matching `/^[a-zA-Z0-9_-]+$/`.
  - `args` (`string[]`, optional): Additional CLI flags/arguments passed directly to `gwscli` (`shell: false`).
  - `timeoutMs` (`number`, optional): Per-call positive integer timeout override in milliseconds.
- **Output & error handling:**
  - Parses JSON `stdout` cleanly and falls back to raw text/Markdown for commands such as `docs read_doc` and `chat list_messages`.
  - Checks for MCP backend error envelopes (`{"isError": true, "_meta": {"google.com/error": ...}}`) even when `gwscli` exits with code `0`, returning an MCP tool error with status/reason details.
- **Blocked commands & flags:**
  - `service: "auth"` is always rejected so the server never hangs on interactive browser OAuth prompts or modifies local credentials.
  - `--oauth_token` and `--oauth_token=...` in `args` are always rejected so bearer tokens are never exposed via process `argv` (`/proc/<pid>/cmdline` or `ps`).

### `gws_update`

Installs or updates the local `gwscli` binary from Google's official distribution (`https://dl.google.com/workspace-cli/<platform>/<binary>`) without requiring `bash` or `curl`.

- **Annotations:** `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: true`
- **Parameters:** none (accepts no user-supplied download URLs; the asset URL is derived strictly from the host OS and CPU architecture)
- **Target path:** Uses `GWSCLI_BIN` when set; otherwise defaults to `~/.local/bin/gwscli` on POSIX or `~/bin/gwscli.exe` on Windows.
- **Behavior:**
  - Resolves the platform download URL and target path, then requests explicit user approval via MCP form elicitation (`inputRequired.elicit()`) with an HMAC-signed `requestState` before any network request or disk write.
  - On approval (`action: "accept"` with `decision: "allow"`), checks the currently installed `gwscli version` (`null` if not installed), downloads the official binary to a temporary file in the target directory (`0o755`), verifies `<tmp> version`, and atomically swaps it into place only when `newVersion !== previousVersion` (skipping the swap when already up to date and removing temporary files in `finally`).
  - Never touches `GWSCLI_CONFIG_HOME` / `XDG_CONFIG_HOME` OAuth credentials.
  - Returns `{ updated, previousVersion, newVersion, binaryPath, downloadUrl }`.

### Available Workspace Services & Actions

The actions below are provided by `gwscli` (`1.0.6.1026726559`). Because `gws_discover` queries `gwscli` dynamically at runtime, any new services or actions added in future `gwscli` releases become usable through `gws_run` automatically:

- **Gmail (`gmail`)**
  - *Read:* `search_threads`, `get_thread`, `get_message`, `list_drafts`, `get_draft`, `list_labels`, `list_filters`
  - *Write:* `create_draft`, `update_draft`, `send_message`, `reply`, `forward`, `create_label`, `update_label`, `label_message`, `unlabel_message`, `label_thread`, `unlabel_thread`, `update_message_labels`, `create_filter`, `trash_message`, `untrash_message`, `trash_thread`, `untrash_thread`, `mark_message_spam`, `unmark_message_spam`, `mark_thread_spam`, `unmark_thread_spam`, `apply_sensitive_message_label`, `apply_sensitive_thread_label`
- **Calendar (`calendar`)**
  - *Read:* `list_calendars`, `list_events`, `get_event`, `search_events`, `suggest_time`
  - *Write:* `create_event`, `update_event`, `delete_event`, `respond_to_event`
- **Drive (`drive`)**
  - *Read:* `search_files`, `list_recent_files`, `list_shared_drives`, `get_file_metadata`, `get_file_permissions`, `get_shared_drive_metadata`, `list_file_revisions`, `read_file_content`, `download_file_content`
  - *Write:* `create_file`, `copy_file`, `update_file`, `upload_file_revision`, `trash_file`, `request_access`
- **Docs (`docs`)**
  - *Read:* `read_doc`
  - *Write:* `update_doc`
- **Sheets (`sheets`)**
  - *Read:* `get_spreadsheet`, `get_values`
  - *Write:* `append_values`, `update_values`, `update_formulas`, `batch_clear_values`, `insert_dimension`, `copy_sheet_to_another_spreadsheet`, `update_spreadsheet`
- **Slides (`slides`)**
  - *Read:* `read_presentation`, `read_slide_page`, `read_slide_page_thumbnail`
  - *Write:* `update_presentation`
- **Tasks (`tasks`)**
  - *Read:* `list_task_lists`, `list_tasks`, `get_task`
  - *Write:* `create_task`, `update_task`, `complete_task`, `uncomplete_task`, `delete_task`, `undelete_task`
- **Chat (`chat`)** *(some write actions such as `send_message` also require a Chat app configured in your Google Cloud project)*
  - *Read:* `search_conversations`, `search_messages`, `list_messages`, `list_memberships`, `get_notification_settings`
  - *Write:* `send_message`, `mark_as_read`, `mark_as_unread`, `update_notification_settings`
- **People (`people`)**
  - *Read:* `get_user_profile`, `search_contacts`, `search_directory_people` *(Workspace org accounts only)*

---

## Human-in-the-Loop (HITL) Confirmation & Fail-Closed Security

Google Workspace enforces server-side HITL review (`User review for external agents`) on sensitive write operations (such as sending messages or trashing files; permanent deletion is blocked by Google).

### How the HITL Bridge Works

1. When `gwscli` emits a confirmation prompt on `stderr` (`Allow this app to use <tool>?`), `gwscli-mcp` parks the live subprocess in memory under a random session ID with a `GWSCLI_HITL_TTL_MS` timer.
2. `gwscli-mcp` checks whether the connected MCP client advertises form elicitation capability.
3. If supported, the server returns an MCP SDK v2 Multi-Request Tool Result (`inputRequired.elicit()`) presenting a flat `decision` (`"allow"` or `"deny"`) form alongside an HMAC-signed, single-use `requestState` (compatible with both MCP `2026-07-28` and `2025-11-25` clients).
4. Only an explicit `action: "accept"` with `decision: "allow"` writes `ALLOW_ONCE\n` to the parked child's `stdin` and returns the final command output. (Over non-TTY pipes, `gwscli` itself disables sticky approvals such as `ALLOW_TOOL_ALWAYS`, ensuring every sensitive call is approved individually.)

### Fail-Closed Guarantees

By default (`GWSCLI_AUTO_ALLOW_READ_HITL="0"`), `gwscli-mcp` **never auto-approves** any HITL prompt or binary update.

- **For `gws_run`:** In all of the cases below, `gwscli-mcp` writes `DENY_ONCE\n` (with `SIGTERM`/`SIGKILL` fallback), cleans up the parked subprocess, and returns `isError: true`.
- **For `gws_update`:** Binary downloads and disk writes are gated behind the same MCP form elicitation flow (`inputRequired.elicit()` with an HMAC-signed, single-use `requestState`). In all of the cases below, `gws_update` performs **zero network downloads or disk writes** and returns `isError: true`.

#### Optional Read-Only External-Content Auto-Approval (`GWSCLI_AUTO_ALLOW_READ_HITL`)

`gwscli` may emit external-content read prompts on `stderr` when fetching messages or files from outside an organization's approved list (for example, `This agent needs your permission to read content from outside its approved list...` or `This agent wants to read "..." from an external user. Do you want to allow this?`), including one prompt per external message in a thread.

When `GWSCLI_AUTO_ALLOW_READ_HITL` is explicitly set to `"1"` or `"true"`, `gwscli-mcp` automatically writes `ALLOW_ONCE\n` **only when both conditions hold**:

1. The invoked `(service, action)` is in the explicit `READ_ONLY_ACTIONS` allowlist (such as `gmail get_thread`, `gmail search_threads`, `drive read_file_content`, `docs read_doc`, etc.).
2. The detected HITL prompt is an external-content read prompt (`kind: "external_read"`), up to a safety cap of 100 sequential prompts per run.

All write actions, unknown actions, app tool-approval prompts (`Allow this app to use <tool>?`), and `gws_update` remain **strictly fail-closed** behind interactive MCP form elicitation regardless of `GWSCLI_AUTO_ALLOW_READ_HITL`.

Fail-closed triggers:

- The MCP client does not support form elicitation.
- The user declines, cancels, or selects `"deny"`.
- The approval request exceeds `GWSCLI_HITL_TTL_MS` (for both `gws_run` and `gws_update`).
- The `requestState` token is missing, tampered with, expired, or replayed.
- The MCP server shuts down or receives `SIGINT`/`SIGTERM`.

### Least-Privilege & Prompt-Injection Cautions

- **Grant minimal scopes:** Authenticate with `--bundle=readonly` first and add write scopes only for specific actions you intend to allow.
- **Treat Workspace content as untrusted data:** Emails, documents, calendar invites, and chat messages read via `gws_run` may contain untrusted text or prompt-injection attempts. Keep HITL enabled in Google Workspace and review every elicitation prompt before approving writes.
- **Isolate accounts:** Keep personal and work accounts in separate `gwscli-mcp` instances with distinct `GWSCLI_CONFIG_HOME` directories and `GWSCLI_ACCOUNT_LABEL` values so one account's credentials are never accessible from another server instance.

---

## Troubleshooting

### Missing `gwscli` binary (`ENOENT`)

- **Symptom:** `gws_status` or `gws_run` reports that `gwscli` could not be found (`ENOENT`).
- **Fix:** Install `gwscli` (see [Prerequisites & Installation](#prerequisites--installation)), ensure `~/.local/bin` is on `PATH`, or set `GWSCLI_BIN` to the full path of the executable.

### Unauthenticated profile (`No logged in user found.` / `no valid cached token found`)

- **Symptom:** `gws_status` reports `authenticated: false` or `gws_run` fails with `no valid cached token found`.
- **Fix:** Run `gwscli auth login` in a terminal using the **same** `XDG_CONFIG_HOME` / `GWSCLI_CONFIG_HOME` directory configured for that MCP server instance:
  ```bash
  XDG_CONFIG_HOME=~/.config/gwscli-personal gwscli auth login --bundle=readonly
  ```

### Missing `drive.file` or action scope (HTTP 403 / `insufficient authentication scopes`)

- **Symptom:** A Drive, Docs, Sheets, or write action fails with HTTP `403` / `insufficient authentication scopes`.
- **Cause:** `gwscli auth login --bundle=readonly` intentionally omits `drive.file` and `userinfo.profile`, as well as write scopes.
- **Fix:** Inspect the required scopes with `gws_discover` (`showScopes: true`) or `gwscli auth login --print-scope-only <service> <action>`, then run `gwscli auth login <service> <action>` in a terminal under that account's config home.

### Developer Preview / Google Chat workspace write limits

- **Symptom:** Chat or Workspace write actions fail with HTTP `403`, `PERMISSION_DENIED`, or `AdminPolicyBlock`.
- **Cause:** Some Workspace MCP features (including Chat writes and certain external-agent actions) require Google Workspace Developer Preview enrollment or Workspace Admin approval (`User review for external agents` and API access policies).
- **Fix:** Check your Google Workspace edition/Developer Preview eligibility and Workspace Admin console policies, or test with a read-only action first.

### `client_user_mismatch` or HTTP 401 `invalid token`

- **Symptom:** Login or API calls fail with `client_user_mismatch` or HTTP `401` (`invalid token`).
- **Cause:** The configured OAuth client was created under a different Google account/project, or was created without `isAgent=true` / Personal Mode and lacks the required Workspace MCP APIs.
- **Fix:** Create a fresh Personal Mode OAuth client using the 1-click setup URL under the target Google account, then re-run `gwscli auth setup` and `gwscli auth login` inside that account's `XDG_CONFIG_HOME` directory.

### Offline discovery errors

- **Symptom:** `gws_discover` fails with `service "<service>" is currently unavailable; failed to generate commands from the server.`
- **Cause:** `gwscli <service> --help` queries Google's remote `*mcp.googleapis.com/mcp/v1` endpoints live with no local cache.
- **Fix:** Verify internet connectivity and retry once online.

### Disabling telemetry outside `gwscli-mcp`

- `gwscli-mcp` sets `GWSCLI_TELEMETRY_ENABLED=0` automatically for every subprocess it spawns.
- To also disable telemetry when running `gwscli` manually in your terminal, run:
  ```bash
  gwscli logging off
  ```
  (or export `GWSCLI_TELEMETRY_ENABLED=0` in your shell environment).
