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
- Web版はBellTeamの43言語（右から左に書く言語を除く）に対応します。ログイン画面の下部か「設定」の「言語 / Language」で選ぶか、`/<言語>/`（例: `/de/`。日本語は接頭辞なし）で開きます。選択はブラウザへ保存され、システム設定ではブラウザの優先言語に追随します。未対応の言語は日本語で表示します。法務の本文は日本語と英語です。申請・選択肢・回答などの本文は翻訳しません。Apple/Androidアプリの言語は5つ（日本語・英語・韓国語・中国語の簡体字/繁体字）です。

The web app is available in the 43 BellTeam left-to-right languages. Choose one under Language (sign-in screen or Settings), or open `/<locale>/` (for example `/de/`; Japanese has no prefix). Legal texts are in Japanese and English. Request content, options, and answers remain in their original language. The native apps keep five languages (Japanese, English, Korean, Simplified and Traditional Chinese).

### 読みやすい申請文

MCPは、[unai](https://github.com/kitepon/unai)の方針に沿って申請文を推敲するようAIへ伝えます。件名で判断してほしいことを示し、背景では判断に必要な理由と影響を先に説明します。各AIの口調や、承認対象・範囲・費用・危険・期限・未確認事項を保ちます。

例：「ランタイム更新の実行可否について」より「Approval Boxの実行環境を更新してよいですか？」、背景には「セキュリティ修正を適用します。更新中は数秒使えなくなります。」のように具体的に書きます。

AIへの執筆指示のため、文章の品質を機械的に保証するものではありません。保存済みの申請・回答は書き換えません。ローカル接続ではコネクタ0.1.27へ更新し、MCPを再接続すると新しい指示を取得できます。
