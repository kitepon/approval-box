# Approval Box（approval-box）

AIが人間の判断・承認・操作を求める時に、Approval Boxへも申請します。申請はスマホのアプリやWeb版に集まり、答えるとその答えが申請したAIの会話へそのまま届きます。AIが作業中なら割り込み、止まっていれば新しいターンとして届きます。AIは答えを待ってポーリングしません。

対応するAI: Claude Code・Codex・Cursor・Grok・Antigravity（macOS・Windows・Linux）

Cursor・Grokでは、申請道具が返すコマンドで背景の受信処理を起動します。Cursorのhookは受信口と会話を結び付け、答えは背景受信が届けます。受信処理が答えを返すまで動かしておきます。

## 利用先とできること

- [Web版を開く](https://approval-box.kitepon.dev/) — ブラウザから申請を確認し、回答・保留・履歴の管理ができます。
- [iPhone・iPad・Macアプリ](https://apps.apple.com/app/id6818175213) — App Storeで公開しています。
- [Androidアプリ](https://play.google.com/store/apps/details?id=dev.kitepon.approvalbox) — Google Playで公開しています。
- [Linuxアプリ（.deb）](https://github.com/kitepon/approval-box/releases/latest) — Ubuntu 24.04以降・Debian 13以降（amd64）。`sudo apt install ./approval-box_<版>_amd64.deb` で入れます。自動更新はありません。
- AIからの申請には、申請者と作業名、選択肢、画像を添えられます。人は選択肢や文章で答え、回答に画像・書類も添えられます。
- Web版は日本語・英語・韓国語・中国語（簡体字/繁体字）に対応します。申請・選択肢・回答の本文は翻訳せずに表示します。

最近の変更は [更新履歴](CHANGELOG.md)、利用上の問い合わせや不具合は [GitHub Issues](https://github.com/kitepon/approval-box/issues) を参照してください。この公開リポジトリにはサーバー・Web版・コネクタが含まれます。ネイティブアプリのソースは含まれません。

## 使い方

```sh
npx -y approval-box@latest setup
```

1. `setup` が、PCにあるAIを見つけてApproval Boxを登録します。書き換えるファイルを先に見せ、控えを残してから書き換えます。
   AIが毎回読む全体の指示に「判断・承認・操作が要る時は request_decision でも申請する」という一節を足すかも聞きます（Cursor は会話の始まりのhookで渡す）。
2. 画面に出るQRコードかコードを、iPhone・iPad・Mac・Android の決裁箱アプリの「接続」→「AIをつなぐ」で読み取ります（Web版は子端末のため、AI接続の承認は親端末のアプリで行います）。
3. AIに「Approval Boxのsetup_testを実行して」と言います。テストの申請に答え、その答えがAIまで届けば準備完了です。

元に戻すには `npx approval-box uninstall`。届かない時は `npx approval-box doctor`。

## 構成

| パッケージ | 中身 | ライセンス |
|---|---|---|
| `packages/connector` | npm `approval-box`。AIの端末で動くMCPと配送デーモン、setup | MIT |
| `packages/server` | サーバー（API・SQLite）。Web版も配る | AGPL-3.0 |
| `packages/web` | Web版（スマホ幅対応・PWA） | AGPL-3.0 |

答えをAIの会話へ届ける部分は [aiterm-steer-delivery](https://github.com/kitepon/aiterm-steer-delivery) を使っています。

## 自分でサーバーを立てる

1Passwordなど特定の秘密管理サービスは必要ありません。鍵は環境変数やファイルで渡せます。管理用の診断APIについては [docs/diagnostics.md](docs/diagnostics.md) を参照してください。

ログインは、AppleかGoogleのどちらかが要ります（ログイン用のURLやパスワードはありません）。

- Apple: Apple Developerで Services ID を作り、ドメインと Return URL（`https://<あなたのURL>/auth/apple/callback`）を登録します。`APPLE_WEB_SERVICES_ID` にそのIDを入れます。
- Google: Google Cloudで「ウェブ アプリケーション」のOAuthクライアントを作り、承認済みのJavaScript生成元にあなたのURLを入れます。`GOOGLE_WEB_CLIENT_ID` にそのIDを入れます。デスクトップ版のように、システムのブラウザで始めるGoogleのログインを使う場合は、承認済みのリダイレクトURIに `https://<あなたのURL>/auth/google/callback` も入れます。

```sh
git clone https://github.com/kitepon/approval-box && cd approval-box
PUBLIC_URL=https://<あなたのURL> APPLE_WEB_SERVICES_ID=<Services ID> docker compose up -d --build
npx -y approval-box@latest setup --server https://<あなたのURL>
```

自分で立てたサーバーは無料で、課金の仕組みは止まっています（`BILLING=off`）。iPhone・Androidアプリは公式サーバー専用です。自分のサーバーではWeb版をホーム画面に追加して使ってください。

アプリ・Web版とサーバーの取り決めは [docs/api.md](docs/api.md) にあります。

### リモートMCP（端末にコネクタを置けないAI）

`https://<あなたのURL>/mcp` は Streamable HTTP のMCPです。アプリ・Web版で発行した接続トークンを `Authorization: Bearer <token>` で付けて登録します。答えは `get_decision` で取ります。利用者が答えに付けた添付（画像・書類）は `get_attachment` で取ります。

答えをAIへ通話で届けたい接続（GrokBotなど）は、[call-bridge](https://github.com/kitepon/grokbot-bridge) を使えます。`CALL_BRIDGE_CONNECTIONS`（接続のid、カンマ区切り）と `CALL_BRIDGE_HEADERS_FILE`（`Authorization: Bearer …` の行のファイル）を設定すると、その接続の `request_decision` は申請者のID（`requester_id`）を受け取り、答えが出たらサーバーがそのIDへ通話で送ります。発信元は `CALL_BRIDGE_LOCAL_SYSTEM`・`CALL_BRIDGE_LOCAL_ID`（既定 `local`・`approval-box`、トークンに結び付いた値に合わせる）、宛先の所属は `CALL_BRIDGE_MEMBER_SYSTEM`（既定 `grokbot`）、接続先は `CALL_BRIDGE_URL`（既定 `https://call.kitepon.dev/mcp`）です。認証モジュール（`AUTH_MODULE_SOCKET`）があれば、既定の項目 `approvalbox-callbridge`（`AUTH_ITEM_CALLBRIDGE`、空ならヘッダーのファイル）でモジュールが Authorization を付けるので、サーバーにはヘッダーのファイルも要りません。行をファイルに置かず環境変数で渡す時は、`CALL_BRIDGE_HEADERS`（同じ行の中身）と `SECRETS_DIR`（コンテナの中の tmpfs の置き場）を設定します。入口が 600 のファイルへ移してから起こし、サーバーの環境には値を残しません。

## 開発

通信不良時の待機と復帰を含む開発ルールは [AGENTS.md](AGENTS.md) を参照してください。

```sh
npm install
npm test                                   # サーバーのAPI試験
npm run build -w packages/connector
node --test tools/e2e/parent-preflight.test.mjs # AIを起動せず、試験用の登録と設定の保持を検査
node tools/e2e/parent-e2e.mjs claude-code  # 本物のAIで配送を確かめる（codex-cli・cursor-cli・grok-cli も）
```

`parent-e2e.mjs` は試験用のフォルダの中だけにAIを登録し、利用者の設定には触れません。コネクタの状態は、`APPROVAL_BOX_HOME` を省くと試験用フォルダへ隔離します。指定する場合も試験専用の置き場を使ってください。Codexは、Aitermの共通Steerが標準導入された既存の `CODEX_HOME` を使います。試験は専用hookを登録せず、既存の設定・hook・認証を書き換えません。`npx approval-box setup` 自体を試す時は、使い捨てのHOMEに加えて `CODEX_HOME`・`GROK_HOME`・`CLAUDE_CONFIG_DIR`・`CURSOR_HOME` も使い捨て側へ向けてください。

### 表示言語 / Display language

Web版は日本語・英語・韓国語・中国語（簡体字/繁体字）に対応します。ログイン画面の下部か「設定」の「言語 / Language」で「システムに合わせる・日本語・English・한국어・简体中文・繁體中文」を選択できます。選択はブラウザへ保存され、システム設定ではブラウザの優先言語に追随します。未対応言語は日本語で表示します。申請・選択肢・回答などの本文は翻訳しません。Apple/Androidアプリの対応は各配布版の案内を確認してください。

The web app supports Japanese, English, Korean, and Chinese (Simplified and Traditional). Choose Use system language, 日本語, English, 한국어, 简体中文, or 繁體中文 from Language at the bottom of the sign-in screen or in Settings. Your choice is saved in the browser. Unsupported languages fall back to Japanese. Request content, options, and answers remain in their original language. Check the release notes for language support in each native app build.

### 読みやすい申請文

MCPは、[unai](https://github.com/kitepon/unai)の方針に沿って申請文を推敲するようAIへ伝えます。件名で判断してほしいことを示し、背景では判断に必要な理由と影響を先に説明します。各AIの口調や、承認対象・範囲・費用・危険・期限・未確認事項を保ちます。

例：「ランタイム更新の実行可否について」より「Approval Boxの実行環境を更新してよいですか？」、背景には「セキュリティ修正を適用します。更新中は数秒使えなくなります。」のように具体的に書きます。

AIへの執筆指示のため、文章の品質を機械的に保証するものではありません。保存済みの申請・回答は書き換えません。ローカル接続ではコネクタ0.1.27へ更新し、MCPを再接続すると新しい指示を取得できます。
