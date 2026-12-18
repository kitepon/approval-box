# Harness entries for a single host writer (since 0.1.37)

Public interface: `approval-box harness-entries --json`, invoked through the stable executable (`<profile>/bin/approval-box`, `/home/bell/.approval-box/bin/approval-box` for BellTeam). Consumer contract: BellTeam `docs/architecture/modules/runtime/cli-registration.md`, "One writer per CLI file" (bd14, PR kitepon/BellTeam#1396), schema `bellteam.harness-entries.v1`, shape "E1 v1.1" (PR head 35c8bc23): native entries per harness, verbatim.

It prints the native MCP entries, hooks and Cursor tool permissions for a host that owns the CLI files (BellTeam). The Antigravity MCP entry is available through this export for host-managed installation. `setup --no-register` keeps pairing, runtime install, client report and daemon while leaving CLI configuration to the host.

## Function contract

| Owner / function | Input | Output / caller | Failure and next transition |
| --- | --- | --- | --- |
| CLI `harness-entries --json` | Explicit argv; the installed versioned runtime it runs from | One JSON object and newline on stdout, exit 0. Reads no config, state or credential; no network; writes nothing | Wrong argv: exit 1, usage on stderr. Not running from `<profile>/runtime/<version>` (npx cache, source tree): exit 1 `APPROVAL_BOX_RUNTIME_NOT_INSTALLED`, empty stdout, because the printed paths would vanish with the cache (protection: registering a wrong target). `install-runtime` then invoking the stable executable succeeds |
| `harness.ts harnessEntries()` | `registration()`, steer `claudeParentHookEntries` / `cursorParentHookCommand`, `CURSOR_TOOLS`, `CODEX_ENV_VARS`, `HOOK_FILES` | Native entries used by `registerTools()` and the Antigravity stdio entry for host-managed registration | Pure; uses the shared registration builder |
| CLI `setup --no-register` | Same as `setup` | Runtime install, pairing/config, `register` with no targets (only the daemon start), `PUT /connection/clients` | Same failures as `setup`; no CLI file is read or written |
| CLI `use-hosted --socket <path>` / `--off` (a514n) | A socket path the seat user can open | Writes/removes `hosted.json` in the seat's home; the entries above stay the same, the MCP and daemon they start then use that socket (see peer-channel-adoption.md section 7, "Seats on a hosted daemon") | Wrong argv: exit 1 |
| BellTeam CLI registration (Molly, bd14) | Captured stdout | Writes MCP through each CLI's public command, hooks/permissions through its atomic writer, merged by product | Missing/invalid output keeps that product's last good entries (BellTeam-owned) |

Output (paths from the runtime that prints them; `<node>` is the stable node executable; mcp-lazy wrapping is BellTeam's transform step, so the entry is raw):

```json
{"schema":"bellteam.harness-entries.v1","product":"approval-box","version":"0.1.37",
 "mcpServers":{"approval-box":{
   "claude":{"type":"stdio","command":"<node>","args":["<runtime>/cli.mjs","mcp"]},
   "codex":{"command":"<node>","args":["<runtime>/cli.mjs","mcp"],"env_vars":["CODEX_HOME","BELLTEAM_ROOT","AITERM_SESSION_ID"]},
   "cursor":{"command":"<node>","args":["<runtime>/cli.mjs","mcp"]},
   "grok":{"command":"<node>","args":["<runtime>/cli.mjs","mcp"]},
   "antigravity":{"command":"<node>","args":["<runtime>/cli.mjs","mcp"]}}},
 "hooks":{
  "claude":{"PreToolUse":[{"matcher":"^mcp__approval-box__(request_decision|setup_test|amend_decision|resume_decision)$","hooks":[{"type":"command","command":"exec '<node>' '<runtime>/approval-box-claude-hook.mjs'","timeout":15}]}],
            "PostToolUse":[{"matcher":"<same>","hooks":[{"type":"command","command":"<same>","asyncRewake":true,"timeout":86400}]}],
            "Stop":[{"hooks":[{"…asyncRewake":true,"timeout":86400}]}],
            "SessionStart":[{"hooks":[{"…asyncRewake":true,"timeout":86400}]}],
            "SessionEnd":[{"hooks":[{"…timeout":15}]}]},
  "cursor":{"afterMCPExecution":[{"command":"'<node>' '<runtime>/approval-box-cursor-hook.mjs'","timeout":15}],
            "postToolUse":[{"command":"<same>","timeout":15}]}},
 "permissions":{"cursor":{"allow":["Mcp(approval-box:list_my_decisions)","…","Mcp(approval-box:confirm_setup_test)"]}},
 "owns":{"commandIncludes":["approval-box-claude-hook.mjs","approval-box-cursor-hook.mjs"]}}
```

The export shares builders with `register` for Claude MCP and hooks (`mergeClaudeParentHooks`), Codex `mcp_servers.approval-box` (`config/batchWrite`; `env_vars` forwards the names `CODEX_HOME`, `BELLTEAM_ROOT` and `AITERM_SESSION_ID`: Codex strips every process variable not listed, and `bellteamBotId()` in `bellteam-wake.ts` reads the last two to attach `requester_bot_id`. Codex omits a listed variable that is unset, so non-BellTeam machines are unaffected), Cursor `mcp.json`, hooks (`mergeCursorParentHooks`) and `cli-config.json` `permissions.allow`, and Grok `grok mcp add`. The Antigravity entry uses the same stdio command and arguments. BellTeam writes it to the seat's `~/.gemini/config/mcp_config.json` and a restarted seat reads it. It uses the existing generic MCP answer flow and BellTeam requester wake. Codex answers go through Aiterm's shared Steer. `owns.commandIncludes` lets the host recognise hooks an older runtime wrote. The export contains no credentials.

## Data flow

```mermaid
flowchart LR
  P[Published package] -->|install-runtime / setup| R[runtime/&lt;version&gt; + stable bin]
  R --> H[harness-entries --json]
  H -->|bellteam.harness-entries.v1 on stdout| B[BellTeam CLI registration]
  B -->|claude mcp add-json / codex batchWrite / grok mcp add| F1[CLI-owned MCP files]
  B -->|atomic writer| F2[hooks.json / settings.json / cursor mcp.json, cli-config.json]
  B -->|atomic writer| G[Antigravity mcp_config.json]
  G -->|seat start| M[Approval Box stdio MCP]
  S[setup --no-register] --> R
  S -->|pair, PUT clients, daemon| A[Approval Box server / daemon]
  U[setup without the flag: users outside BellTeam] -->|register: writes CLI files itself| F1
  U --> F2
```

Switchover (BellTeam contract steps 1-3): (1) this release publishes E1; (2) BellTeam lists the product and applies it with identical results; (3) only after Molly's one "applied" message the BellTeam seat's `environment/setup.sh` adds `--no-register`. Until step 3 the seat setup keeps writing as today. Ordinary users keep `setup` with registration.

## Verification scope

Synthetic homes cover parity with `register` for Claude and Cursor, the native Antigravity command and arguments, and empty stdout on invalid argv or an uninstalled runtime. The bundle check runs the stable executable from a temporary installed runtime. BellTeam verifies the managed entry and tool discovery on the target seat. Answer delivery is verified separately through the requesting seat.
