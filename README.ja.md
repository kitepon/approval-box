<p align="center">
  <img src="https://raw.githubusercontent.com/kitepon/approval-box/main/.github/og.png" width="1280" alt="Approval Box — AIからの判断・承認依頼をスマホやPCから元の会話へ返す決裁受信箱">
</p>
<p align="center"><em>AIの承認待ちを1つの静かな受信箱へ集め、スマホ・デスクトップ・ブラウザから答えると、止まっていた会話へそのまま回答が届きます。</em></p>

# Approval Box

[![npm](https://img.shields.io/npm/v/approval-box.svg)](https://www.npmjs.com/package/approval-box)
[![Connector License: MIT](https://img.shields.io/badge/connector-MIT-blue.svg)](packages/connector/LICENSE)
[![Server & Web License: AGPL-3.0](https://img.shields.io/badge/server%20%26%20web-AGPL--3.0-orange.svg)](packages/server/LICENSE)
[![AI Harnesses](https://img.shields.io/badge/AI%20harnesses-5-informational)](#使い方)
[![Web Locales](https://img.shields.io/badge/web%20locales-43-success)](#利用先と対応言語)

[English](README.md) · **日本語**

[使い方](#使い方) · [利用先と対応言語](#利用先と対応言語) · [仕組み](#仕組み) · [自分でサーバーを立てる](#自分でサーバーを立てる) · [パッケージとライセンス](#パッケージとライセンス) · [製品紹介ページ](https://kitepon.dev/products/approval-box/) · [BellTeam](https://bellteam.kitepon.dev/)

> **AIからの確認や承認依頼を1つの受信箱へ集め、スマホ・PC・ブラウザから答えて元の会話へそのまま返します。**
> **Claude Code・Codex・Cursor・Grok** の4種と `npx -y approval-box@latest setup` で単体接続でき（AntigravityはBellTeam経由）、ゼロPII公開鍵設計（親端末はアカウント不要ですぐ開始）で動作します。[BellTeam](https://bellteam.kitepon.dev/) と組み合わせると並列AIの承認待ちを止めずに進められます。

制作・運営: [クオ](https://x.com/QLyun35332) / [kitepon.dev](https://kitepon.dev/)

---

## 使い方

対応するAIコーディングCLI（`Claude Code`・`Codex`・`Cursor`・`Grok`、AntigravityはBellTeam経由。macOS・Windows・Linux・Node.js `20` 以上）を1コマンドで接続できます。

```bash
npx -y approval-box@latest setup
```

1. **アプリまたはWeb版を開く**: iPhone・iPad・Mac・Androidアプリは**アカウント登録なしでそのまま開始**できます（契約 `1.76`）。Web版（43言語対応）は `https://approval-box.kitepon.dev/` から開けます。
2. **PCとペアリングする**: PCのターミナルで `npx -y approval-box@latest setup` を実行し、アプリの「接続」→「AIをつなぐ」からQRコードを読み取ります（2台目やPC・Web連携時にAppleまたはGoogleサインインを使います）。
3. **疎通を確認する**: AIへ `setup_test` の実行を依頼し、手元の端末で回答します。作業中なら割り込み、待機中なら新しいターンとして回答が届きます（ポーリング不要）。

## 利用先と対応言語

- **Web版（BellTeam共通43言語）**: [https://approval-box.kitepon.dev/](https://approval-box.kitepon.dev/) — 画面下部または設定の「言語 / Language」から切り替えられます（`/<locale>/` 形式、日本語は接頭辞なし）。法的本文は日本語・英語、申請・回答の本文は元の言語のまま保持します。
- **iPhone・iPad・Mac（App Store・5言語UI）**: [App Store](https://apps.apple.com/jp/app/approval-box/id6818175213)（`iOS/iPadOS 0.2.12`・`macOS 0.2.11`、UIは日本語・英語・韓国語・簡体字・繁体字対応、EU-27圏は対象外）。
- **Android（Google Play・5言語UI）**: [Google Play](https://play.google.com/store/apps/details?id=dev.kitepon.approvalbox)（`0.2.11`）。
- **Linux（`.deb`・amd64）**: [GitHub Releases](https://github.com/kitepon/approval-box/releases/latest)（`linux-v0.2.15`、Ubuntu 24.04以降・Debian 13以降、`sudo apt install ./approval-box_<版>_amd64.deb` で導入）。
- **料金とセルフホスト**: ホスト型サーバーは**初回1か月無料お試し**付き・月額自動更新（日本：`月額300円`、米国：App Store `$1.99` / Google Play `$1.89`）。セルフホスト運用は無料です。

## 仕組み

```mermaid
flowchart LR
  AI["AIエージェントCLI (Claude / Codex / Cursor / Grok / Antigravity)"] -->|"MCP request_decision"| CONN["approval-box PCコネクタ (MIT)"]
  CONN -->|"HTTPS + 接続トークン"| SRV["Approval Box サーバー (ゼロPII, AGPL-3.0)"]
  SRV -->|"プッシュ通知 / 同期"| APP["iPhone · iPad · Mac · Android · Linux · 43言語Web"]
  APP -->|"回答・添付ファイル"| SRV
  SRV -->|"リアクティブ配送 (ポーリング不要)"| CONN
  CONN -->|"待機中の会話へ回答を返送"| AI
```

- **ゼロPII設計**: サーバーに顧客の個人情報は保存せず、端末の公開鍵（鍵穴）と申請データのみを扱います。
- **読みやすい申請文（`unai` 準拠）**: MCPの指示により、判断してほしい内容・理由・影響・費用・期限を簡潔にまとめるようAIへ促します。

## 自分でサーバーを立てる

このリポジトリに含まれる Docker Compose（`compose.yaml`）を使い、Approval Box サーバー（Web版を含む）を無料でセルフホストできます。

1. リポジトリを取得し、`compose.yaml` の隣に `.env` ファイルを作ります。
   - `PUBLIC_URL`: 公開する HTTPS のURL。コンテナは `127.0.0.1:8787` で待つので、前にリバースプロキシを置きます。
   - `ABX_DATA_KEY`: base64 の32バイトの鍵（`openssl rand -base64 32`）。無いと新しい申請を受け付けません。失うと保存済みの中身が読めなくなります。
   - `GOOGLE_WEB_CLIENT_ID` か `APPLE_WEB_SERVICES_ID`（両方も可）: Web版のログインに使う、ご自身のクライアントID。
2. サーバーを起動します。
   ```bash
   docker compose up -d --build
   ```
3. PCコネクタの接続先に自分のURLを指定します: `npx -y approval-box@latest setup --server https://your-origin`。セルフホストのサーバーに月額課金はかかりません。

ストアで配っているアプリは公式サーバーにだけつながります。Web版のログインとPCのペアリングは同じサーバーの親端末アプリが承認するため、配布中のアプリではセルフホストのサーバーでこの2つを完了できません。

## パッケージとライセンス

| パッケージ | 役割 | ライセンス |
| --- | --- | --- |
| `packages/connector`（npm: `approval-box`） | 5種AIハーネス向けローカルMCPサーバー・セットアップ・回答受信処理 | [MIT](packages/connector/LICENSE) |
| `packages/server` | ゼロPII決裁リレーサーバー・プッシュ通知・鍵穴認証 | [AGPL-3.0](packages/server/LICENSE) |
| `packages/web` | 43言語対応Webクライアント（`approval-box.kitepon.dev`） | [AGPL-3.0](packages/web/LICENSE) |

セキュリティ連絡先: `contact@kitepon.dev` · 利用規約: [kitepon.dev/terms/](https://kitepon.dev/terms/) · プライバシーポリシー: [kitepon.dev/privacy/](https://kitepon.dev/privacy/)
