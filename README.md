<p align="center">
  <img src="https://raw.githubusercontent.com/kitepon/approval-box/main/.github/og.png" width="1280" alt="Approval Box — human decisions routed cleanly from phone and desktop back to waiting AI agents">
</p>
<p align="center"><em>A single quiet inbox for every human decision your AI agents wait on — answer from phone, desktop, or browser and wake the paused turn immediately.</em></p>

# Approval Box

[![npm](https://img.shields.io/npm/v/approval-box.svg)](https://www.npmjs.com/package/approval-box)
[![Connector License: MIT](https://img.shields.io/badge/connector-MIT-blue.svg)](packages/connector/LICENSE)
[![Server & Web License: AGPL-3.0](https://img.shields.io/badge/server%20%26%20web-AGPL--3.0-orange.svg)](packages/server/LICENSE)
[![AI Harnesses](https://img.shields.io/badge/AI%20harnesses-5-informational)](#quick-start)
[![Web Locales](https://img.shields.io/badge/web%20locales-43-success)](#clients-and-languages)

**English** · [日本語](README.ja.md)

[Quick Start](#quick-start) · [Clients & Languages](#clients-and-languages) · [Architecture](#architecture) · [Self-Hosting](#self-hosting) · [Packages & Licenses](#packages-and-licenses) · [Product Page](https://kitepon.dev/en/products/approval-box/) · [BellTeam](https://bellteam.kitepon.dev/)

> **Bring every AI confirmation and approval request to one inbox — answer on your phone, desktop, or browser and deliver the decision straight back to the waiting session.**
> Works standalone with **Claude Code, Codex, Cursor, and Grok** (`npx -y approval-box@latest setup`; Antigravity connects through BellTeam), runs on a zero-PII public-key architecture (no login required to start on your parent device), and pairs with [BellTeam](https://bellteam.kitepon.dev/) to keep multi-agent lanes moving.

Built and maintained by [Quo](https://x.com/QLyun35332) at [kitepon.dev](https://kitepon.dev/en).

---

## Quick Start

Connect any supported AI coding CLI (`Claude Code`, `Codex`, `Cursor`, or `Grok`; `Antigravity` connects through BellTeam; requiring Node.js `>= 20` on macOS, Windows, or Linux) in one command:

```bash
npx -y approval-box@latest setup
```

1. **Install or open a client**: Start directly on iPhone, iPad, Mac, or Android with **no upfront account login required** (Contract `1.76`), or open the 43-locale Web client at `https://approval-box.kitepon.dev/`.
2. **Pair your PC**: Run `npx -y approval-box@latest setup` in your terminal and scan the QR code from **Connections → Connect an AI** in the app (sign in with Apple or Google when linking a second device or PC).
3. **Verify end-to-end**: Ask your AI agent to run `setup_test`. Answer the test card on your device and confirm the reply lands back in the active conversation (interrupting an active run or starting a new turn when idle — zero polling).

## Clients and Languages

- **Web App (43 BellTeam LTR languages)**: [https://approval-box.kitepon.dev/](https://approval-box.kitepon.dev/) — choose any language under Language or open `/<locale>/` (unprefixed `/` is Japanese). Legal texts stay in Japanese and English; request and answer bodies remain in their original language.
- **iPhone, iPad & Mac (App Store, 5 UI languages)**: [App Store](https://apps.apple.com/jp/app/approval-box/id6818175213) (`iOS/iPadOS 0.2.12`, `macOS 0.2.11`; native UI in Japanese, English, Korean, Simplified and Traditional Chinese; not available in EU-27 storefronts).
- **Android (Google Play, 5 UI languages)**: [Google Play](https://play.google.com/store/apps/details?id=dev.kitepon.approvalbox) (`0.2.11`).
- **Linux (`.deb`, amd64)**: [GitHub Releases](https://github.com/kitepon/approval-box/releases/latest) (`linux-v0.2.15`, Ubuntu 24.04+ / Debian 13+; install with `sudo apt install ./approval-box_<version>_amd64.deb`).
- **Hosted vs. Self-Hosted**: Hosted server access includes a **1-month free trial**, then auto-renewing monthly subscription (`¥300/mo` in Japan; `$1.99/mo` US App Store / `$1.89/mo` US Google Play). Self-hosting is free.

## Architecture

```mermaid
flowchart LR
  AI["AI Agent CLI (Claude / Codex / Cursor / Grok / Antigravity)"] -->|"MCP request_decision"| CONN["approval-box PC Connector (MIT)"]
  CONN -->|"HTTPS + connection token"| SRV["Approval Box Server (Zero-PII, AGPL-3.0)"]
  SRV -->|"Push / Sync"| APP["iPhone · iPad · Mac · Android · Linux · 43-Locale Web"]
  APP -->|"Decision + Attachments"| SRV
  SRV -->|"Reactive delivery (no polling)"| CONN
  CONN -->|"Inject reply into waiting session"| AI
```

- **Zero-PII Server**: The server stores device public keys ("keyholes") and decision payloads only — never customer personal information.
- **Readable Requests (`unai`)**: The MCP tool instructions guide AI agents to write concise, `unai`-compliant decision cards stating the action, reason, impact, cost, risk, and deadline clearly.

## Self-Hosting

You can run your own Approval Box server (with the Web client) for free using Docker Compose (`compose.yaml` in this repository).

1. Clone this repository and create a `.env` file next to `compose.yaml`:
   - `PUBLIC_URL`: your public HTTPS origin. The container listens on `127.0.0.1:8787`, so put a reverse proxy in front of it.
   - `ABX_DATA_KEY`: a base64 32-byte key (`openssl rand -base64 32`). Without it the server refuses new requests. Keep it safe: stored content cannot be read without it.
   - `GOOGLE_WEB_CLIENT_ID` and/or `APPLE_WEB_SERVICES_ID`: your own sign-in client IDs for the Web client.
2. Start the server:
   ```bash
   docker compose up -d --build
   ```
3. Point the PC connector at your origin: `npx -y approval-box@latest setup --server https://your-origin`. No paid subscription is required on a self-hosted server.

The store apps connect to the official server only. The Web client and PC pairing are approved by a parent app on the same server, so the released apps cannot complete these steps against a self-hosted server.

## Packages and Licenses

| Package | Role | License |
| --- | --- | --- |
| `packages/connector` (`approval-box` on npm) | Local MCP server, setup wizard, and reactive reply receiver for 5 AI harnesses | [MIT](packages/connector/LICENSE) |
| `packages/server` | Zero-PII decision relay server, push notifications, and keyhole auth | [AGPL-3.0](packages/server/LICENSE) |
| `packages/web` | 43-locale Web client (`approval-box.kitepon.dev`) | [AGPL-3.0](packages/web/LICENSE) |

Security reports: `contact@kitepon.dev`. Terms & Privacy: [kitepon.dev/en/terms/](https://kitepon.dev/en/terms/) · [kitepon.dev/en/privacy/](https://kitepon.dev/en/privacy/).
