# Approval Box API（アプリ・Web版向け） v0.57

v0.57（開発候補）: Web版をBellTeamの43言語へ広げる。`Accept-Language` は43言語（対応表は[architecture/web-locales.md](architecture/web-locales.md)）のエラー文と `GET /onboarding` を返し、対応が無ければ従来どおりja。`POST /devices` の `locale` は43言語を受け付け、通知の言語（ja/en/ko/zh-Hans/zh-Hant）でない値は保存しない（前の値、無ければja）。`GET /onboarding` は子の端末には親端末のアプリで承認する手順を返し、`Cache-Control: private, no-store`。DBと通知の言語は変えない。

2026-12-16 v0.56（オーナー要望・追加のみ）: ① **全画面テキスト選択・コピー対応**: Web・Apple（iPhone/iPad/Mac）・Android・Linux の全クライアントで、申請カード（一覧・詳細・履歴の件名・背景・選択肢・回答）のテキストを選択・コピー可能にする（SwiftUI `.textSelection(.enabled)`、Compose `SelectionContainer`、Web は選択を阻害しない CSS）。② **秘密入力モード（`input_mode: "secret"`）**: 選択肢の代わりに伏せ字の秘密入力欄（表示切替つき）＋送信・キャンセルを出す独立機能を追加。コネクタ（`POST /connector/v1/decisions`）および登録クライアント `bellteam`（`POST /v1/decisions` の `input_mode: "secret"` 限定、`POST /v1/decisions/{id}/cancel`、`POST /v1/decisions/{id}/secret/take`）から利用できる。利用者が `POST /v1/decisions/{id}/answer` で `{ version, secret }` を送ると、サーバーは既存の暗号封緘で一時表 `secret_handoffs`（TTL 5分、SQLite `secure_delete = on`）にのみ保管し、申請履歴・SSE・プッシュ通知・ログ・`/me/export`・冪等キャッシュには**一切平文を残さない**。履歴には伏せ状態 `{ secret_submitted: true }` のみ記録し、作成元が `POST /v1/decisions/{id}/secret/take` を呼ぶと1回だけ取り出すと同時に消去する（2回目以降・期限切れは `410 gone`）。契約は [bellteam-client.md](bellteam-client.md) と [storage-lifecycle.md](architecture/storage-lifecycle.md) を正本とする。

2026-12-09 v0.55（オーナー裁定 K-D24ZBW / login-billing 0.31.1・契約 1.75）: 2026-10-01 裁定の「購入前の AI 接続テスト関門（`setup.verified=true` を購入前に必須とする条件）」を廃止。App Store・Google Play とも初回画面からサインインや接続設定の前に1タップで契約確認・購入して未紐付け鍵で開始できる（契約 1.75 Pattern 1）。`setup_test` 自体は開始後の「接続」画面から引き続きいつでも使える。Server/Web の `login-billing` も `0.31.1` へ統一。

2026-12-07 v0.54（F4、オーナー裁定）: AI の決裁申請（`POST /connector/v1/decisions`・`POST /connector/v1/decisions/:id/amend`・リモート MCP `request_decision` / `amend_decision`・コネクタの `mcp.ts` / `local-box.ts` の封緘前）に共通の可読性ゲートを追加。`context` の空文字既定値を廃止して必須とし、空の `context`、`context` 先頭のコードブロック／生ログ丸投げ、`title` や `options[].label` への内部ID（`K-…`・UUID・`bot-…` 等）やファイルパス混入、4文字未満または単体語（「はい」「いいえ」「OK」「キャンセル」「承認する」「却下する」「見送る」「進める」等）の選択肢は、`check_token` を発行せず HTTP 400 `validation_failed`（構造化された書き直し指示 `issues[]` 付き、却下本文はログ・DB に一切保存しない）で拒否する。名詞句のみの `title` は `confirm_required` にソフト警告を添えて `check_token` を発行する。既存の単一 `context` フィールド送信の後方互換は維持。

v0.53（開発候補）: login-billing 0.29.3 の契約 1.66 §11.13 に沿い、旧親を使えない場合の `POST /keys/recovery` と `POST /keys/recover` を追加する。元の接続先 ID と子の鍵を保ったまま親を交代し、以前の親の鍵をすべて外す。

`GET /v1/auth/config` は鍵穴を提供するサーバーで `recovery_audiences: { apple: string[], google: string[] }` を返す。決裁箱 Web が機種変更の再サインインと新端末のコードを端末内で検証するための公開クライアント ID。

2026-11-28 v0.52（追加のみ。w01、旦那の裁定 19:28 JST「Web版は普通の子の端末」）: 端末の鍵の経路（下の「端末の鍵（keys）」）に `POST /keys/admit`（親がブラウザを子として入れる）と `POST /keys/me`（自分の鍵の entry と role）を足した。サーバーの鍵穴は login-billing 0.28.1 で動く（0.22.4 と同じ署名・文・使用済みの記録なので、今の鍵と端末はそのまま使える。データの移しは無い）。Web版はサーバーと同じoriginから配るので、CORS は足していない。Web版は子の端末として全ての `/v1` を `Login-Billing-Key` で署名し、決まった申請をブラウザのIndexedDBに保存してから `POST /decisions/{id}/stored` を送る。子の端末なので `POST /pairing/{id}/claim` は403 `parent_required`（今まで通り）、署名つきの `DELETE /me` は409（今まで通り）。d01: 印（`content_removed: true`）は今まで通り `delivery`（状態だけ、中身なし）を持ち、中身を消した時の知らせ `change: "content_removed"` にも `delivery` を足した（配送の知らせを取りこぼした端末が「AIへの配送待ち」のまま残らないように。印と知らせの `delivery` で手元の写しを直す）。署名つきの要求と `/keys/*` の回数超え（429 `rate_limited`）は `Retry-After: 60` を付ける。端末は決まった申請を、その添付（`request_attachments` と `answer.attachments`）を手元に保存してから `stored` を送る（消した後はサーバーに添付が無い）。

2026-11-28 v0.51（追加と意味の変更。e02、[保存図](architecture/storage-lifecycle.md#sealed-content-and-decided-requests-e02-2026-11-28)）: サーバーは申請の中身（件名・背景・選択肢・答え・注記・添付）を封をして保存する。決まった申請（answered・cancelled）の中身は、AIが答えを受け取り、アカウントの全端末（鍵穴）が `POST /decisions/{id}/stored` で「履歴に保存した」と知らせたら消す。遅くとも決まってから7日で消す。消した後の `GET /decisions/{id}` は印（`content_removed: true`、件名・背景・選択肢・答え・履歴は空）を返し、印は30日で消える（その後は404）。一覧には印を出さない。消した時の知らせは `decision.updated`（`change: "content_removed"`、通知は送らない）。未決・保留の申請は、決まるか取り下げられるまで（封をしたまま）今までどおり残る。中身を封にする鍵が使えないサーバーは、新しい申請・答え・添付を 503 `store_unavailable` で断る。アプリは決まった申請を自分の履歴に保存してから stored を送り、一覧は「端末の履歴＋サーバーの未決・保留」にする。

2026-11-27 v0.50（意味の変更・形は変わらない）: 新しい形の入口（entry、端末ごとに購入を確かめる。[local-form.md](architecture/local-form.md)）を、session や接続トークン（BellTeam）で読んだ `GET /me` は、`plan: active` で `store`・`expires_at` を出さない（課金の対象外のアカウントと同じ形）。サーバーは entry を支払いで断らない（`assertCanUse`）ので、`/me` もそれに合わせた。それまでは users の行の既定値のまま `expired` を返し、BellTeam が旦那の答えを席へ渡すのを止めていた。署名つきの要求の `/me` は今までどおり `plan` を出さない。

2026-11-21 v0.49（追加のみ）: 診断の`diagnostic_log.operation`に、Appleアプリが自分の処理名で送る32個の`app.*`（`app.approveDevice`など）を足した。任意の`diagnostic_log.client_code`（`[a-z0-9_]{1,64}`、アプリ内のエラーコード）も足した。HTTPの状態が無い失敗の時だけ送り、`http_status`と一緒なら400。`app.operation`は古い版のため残す。`client_code`の無い診断のfingerprintは変わらない。serverの受理を先に配備してから、新しいアプリを配る。詳細は[diagnostics.md](diagnostics.md#named-app-operations-and-client-code-2026-11-21)。

2026-11-21 v0.48（意味の変更・サーバーが共有ライブラリを使う設定の時だけ。ライブラリを使わないセルフホストは変わらない）: ライブラリだけで動く形（[login-pass.md](architecture/login-pass.md)「library-only mode」）。個人の識別子を作る・使う旧い入口は 410 `gone` を返す: `POST /auth/apple`・`POST /auth/google`・`POST /auth/link`・`POST /auth/apple/web/start`・`POST /auth/google/web/start`・`POST /auth/apple/callback` と `POST /auth/google/callback`（`/v1` の外）・`POST /billing/appstore/verify`・`POST /billing/play/verify`・`POST /appstore/notifications`・`POST /play/notifications`。`GET /auth/config` は今まで通り（`library_login: true`）。`/v1` の `Authorization: Bearer` は、ライブラリの通行証と登録クライアントのsession（BellTeam）だけを受け、旧いログインのsessionは 401 `unauthorized`。接続トークン（`/connector/v1`・`/mcp`）は変わらない。旧いログインと契約の記録（identities・auth_flows・login_links・ストアの契約の行・登録クライアント以外のsession）は、起動時に一度だけ消す。共有ライブラリは 0.7.1（`/auth/v1/stop-all-others` は無くなり、`signin` の `stopOthers` で行う）。

2026-11-20 v0.47（追加のみ）: `GET /auth/config` に真偽値 `library_login` を足した。サーバーが共有ライブラリを `/auth/v1` に置いている時だけ `true`、置いていない時は `false`（古いサーバーでは項目が無い）。Web版は `true` の時だけライブラリのQRログインを出し、`false`・項目なしなら今までのApple・Googleのボタンのまま。Web版は、ライブラリのログインでは `Authorization` を付けずcookie（`lb_pass`）で `/v1` を呼ぶ。`GET /me/export` は設定の「保存されている情報の写しを受け取る」から取る。

2026-11-20 v0.46（追加のみ・サーバーが共有ライブラリを使う設定の時だけ）: 共有の login & billing ライブラリ（[login-pass.md](architecture/login-pass.md)）を `/auth/v1` に置く（wire v1: signin/nonce・signin・receipt・handoff/start|approve|confirm|take・refuse・stop-all-others・signout。契約はライブラリの wire-v1）。`/v1` の `Authorization: Bearer` は、ライブラリの通行証（pass）か、今までのsessionのどちらでもよい（Webは cookie `lb_pass`）。通行証の更新は応答ヘッダー `Login-Billing-Pass`（cookieなら Set-Cookie）で返る。通行証で入った時は、申請の一覧・開く・答える・保留・消す・添付と `GET /events` に、月額の契約（または課金の対象外のアカウント）が要り、無ければ 402 `subscription_expired`。`/me`・`/me/settings`・`/me/export`・`DELETE /me`・端末・接続・ペアリング・セットアップ確認の申請そのもの（読む・答える）は契約なしで通る。通行証で入った `/me` は、`user_id` がライブラリのK、`plan` が契約から決まり、`purchase_mark`（購入に付ける印、Kと同じ）を足す。`GET /me/export` を足した（下）。接続トークンとBellTeamのsessionは、ライブラリが「契約なし」と覚えている間は402（BellTeamの `GET /me` は通す）。契約がなくなったと分かると、待っている申請（セットアップ確認以外）は取り下げられ、`cancel_reason` は `subscription_expired`。
2026-11-20 v0.45（意味の変更・形は縮む）: クオの裁定でStripeを廃止した。課金はApp StoreとGoogle Playだけ。`GET /billing/stripe/offer`・`POST /billing/stripe/checkout`・`POST /billing/stripe/portal`・`POST /v1/stripe/webhook` を削除し、`/me` の `web_billing` と `store: "web"` を無くした（`store` は `app_store` か `google_play`）。Stripeの契約者は0人だった。`DELETE /me` はStripeの契約を止めない。アプリの呼ぶ経路（App Store・Google Playの検証）は変わらない。契約は[billing.md](billing.md)。

2026-11-20 v0.44（意味の変更・形は変わらない）: App Storeの契約の状態を、Appleのサーバー（App Store Server API）から読み直すようにした。通知（V2）と `POST /billing/appstore/verify` は、署名を確かめたあと、アプリが送った署名付きの取引や通知の本文ではなく、Appleが返す最新の状態で `plan`・`expires_at` を決める。更新の通知を取りこぼしても、期限が過ぎた契約を `/me` やAIの申請が見つけた時に、サーバーが10分に1回までAppleへ読みに行く。課金の猶予期間（Billing Grace Period）の間は `active` のままになる。Appleの鍵が無いサーバーは今までどおり（署名付きの取引だけで決める）。アプリのリクエスト・レスポンスは変わらない。契約は[billing.md](billing.md)。

2026-11-20 v0.43（追加のみ）: Web版の契約の前に出す確認画面のため、`GET /billing/stripe/offer` を足した（`{ amount, currency, interval: "month", trial_days, first_charge_at }`。ログインのsessionだけ。BellTeamのclient sessionは使えない）。`POST /billing/stripe/checkout` のStripe画面で、利用規約への同意を必須にした（レスポンスの形は変わらない）。契約は[billing.md](billing.md)。

2026-11-20 v0.42（意味の変更）: 製品の「お試し」を無くした（クオの裁定）。`/me` の `plan` は `active` か `expired` だけになり、どのストアの契約も無いアカウントは `expired`（`store` 無し）で、AIの申請を402 `subscription_expired` で断る。無料の1か月は各ストアの無料期間だけで決まる。Stripeの無料30日は、そのアカウントにStripeの契約記録が無い時に付く（App Store・Google Playの記録は見ない）。形は変わらない。

2026-11-19 v0.41（追加のみ）: ブラウザで始めるログインを、AppleだけでなくGoogleにも広げ、戻り先に任意の `redirect_uri`（RFC 8252 §7.3 のループバック）を足した。Linuxデスクトップ版が、システムのブラウザでAppleかGoogleにログインし、アプリが待ち受ける `http://127.0.0.1:<ポート>/…` か `http://[::1]:<ポート>/…` へ戻る。`POST /auth/google/web/start` と `POST /auth/google/callback` を追加し、`POST /auth/apple/web/start` に任意の `redirect_uri` を足した。`redirect_uri` を送らなければ、今までと同じく `approvalbox://auth/<provider>` へ戻る（Androidは変わらない）。戻り先はサーバーが開始時に保存した値だけで、callbackのリクエストからは決めない。`POST /auth/link` は変わらない。既存の形・既存クライアントは変わらない。

2026-11-19 v0.40（追加のみ）: Google Playでの契約。`POST /billing/play/verify` を実装し（これまでは呼ぶと500）、サーバー間の `POST /v1/play/notifications`（Pub/Sub push、OIDCで確かめる）を足した（契約は[billing-play.md](billing-play.md)）。照合はGoogleのAPIから読み直し、`obfuscatedExternalAccountId` が自分の `user_id` でなければ409 `conflict`、知らない商品・Googleが知らない購入トークンは400 `validation_failed`、本物の購入で確認前は409 `setup_not_verified`（試験用購入 `testPurchase` は関門を通す）。承認（acknowledge）はサーバーが行う。`/me` の `store` に `google_play` が出る。Playの設定が無いサーバーは404 `not_found`（確認前の関門が先）。契約は1アカウントに1つで、App Store・Stripe・Google Playの記録から期末の遅い方が決める。既存の形・既存クライアントは変わらない。

2026-11-15 v0.39（追加のみ）: Stripeでの契約（Web・Windows・Linuxの利用者向け）。`POST /billing/stripe/checkout`・`/portal` と、サーバー間の `POST /v1/stripe/webhook` を実装した（契約は[billing.md](billing.md)）。`/me` の `store` は `web`（変更なし）。Stripeを売れるサーバーだけ `/me` に `web_billing: true` が付く（任意・追加）。契約は1アカウントに1つで、App StoreとStripeの記録から期末の遅い方が `plan`・`expires_at`・`store` を決める。解約しても期末までは `active`。購入の窓口が無い・登録クライアント（BellTeam）のsessionからは決済を始められない（403）。`DELETE /me` はStripeの契約を先に止め、止められなければ削除しない。既存の形・既存クライアントは変わらない。

2026-11-15 v0.38（追加のみ）: ①登録クライアント（今は `bellteam`）の接続。公開の `POST /connector/v1/pairing` に任意の `client` を足し、利用者がWeb `/pair` で許す相手を見て承認（`claim` に `confirm_client`）すると、相手は待ち受けて範囲付きsessionを一度受け取る。使える経路は一覧・1件・answer・hold/unhold・添付GET・`/events`・`GET /me`だけで、他は403 `forbidden`。接続一覧に `kind:"client"` が出て、外すと即失効。②`source.requester_bot_id`（任意、BellTeamの席から出た申請のBot ID、自己申告）。既存の形・既存クライアントは変わらない。契約は[bellteam-client.md](bellteam-client.md)。

2026-11-13 pairing期限: `POST /connector/v1/pairing` の `expires_at` を10分から7日へ延ばした。応答の形・受取り（ログイン中の本人による claim）・tokenの一回取得は変わらない。呼出元は `expires_at` に従い、固定の待ち時間を持たない。

2026-11-02 server配送修理: 公開API v0.37のenumは維持。Bridgeのqueued/inflightは`waiting`、submittedはgateway受付（AIの作業完了ではない）。通話/seq/終端をschema10の`bridge_deliveries`へ保存し、再起動や通信断でも同通話を追跡する。詳細は[配送図と検証](architecture/grok-delivery/README.md)。

v0.37（2026-10-30）: AI向けの一覧・申請前確認・重複候補は要約だけを返す。回答本文・背景・選択肢・添付・取消理由を含めない。回答は明示的な `get_decision` または既存の回答配送で受け取る。利用者向けAPIと保存内容は変更しない。

AIの認証・認可は接続トークン単位。同じトークンを共有するAIは同じ権限を持つ。`requester` / `requester_name` は表示用の自己申告であり、`channel_id` は配送先で、どちらも別の認証主体を作らない。AIごとのアクセス分離には別の接続トークンが必要。

`GET /connector/v1/decisions`、リモートMCP `list_my_decisions`、`confirm_required.decisions` と `duplicate_suspected.existing` は同じ接続の要約一覧。項目は `decision_id,title,status,version,session_label,requester?,this_session,has_answer,delivery?,test?,created_at,updated_at`。`channel_id` があっても一覧の認可範囲は変わらず、`this_session` の表示だけに使う。回答済みの要約は `has_answer: true` とし、本文は `get_decision` / `GET /connector/v1/decisions/:id` で明示取得する。既存クライアントも同じ一覧APIから本文を受け取らなくなる。

2026-12-17（B4、オーナー承認）: `GET /connector/v1/decisions` とリモートMCP・コネクタMCPの `list_my_decisions` は `{ items, check_token }` を返す（`check_token` の追加のみで後方互換）。この `check_token` は `confirm_required` が返すものと同じ札で、**接続に結び付き、1回だけ使え、30分で失効する**。`list_my_decisions` で一覧を確かめたAIは、その札を付けた `request_decision` を1回で通せる（2026-10-01 の申請前確認の裁定は弱めない）。`check_token` を付けても、可読性ハードブロック（F4、`validation_failed`）は `check_token` の確認より先に走り、不合格の申請は受け付けない。使用済み・失効・他接続の札は従来どおり `confirm_required`（新しい札と一覧つき）。`confirm_required` を返す MCP の text は、一覧と札を含む `error.message` を1回だけ出す。`check_token` と `decisions` は `structuredContent`（`{ error, check_token, decisions }`）にだけ重ねて持つ。0.1.6 以前のコネクタは `message` だけをAIに見せるため、`message` は維持する。

v0.36（2026-10-27）: 診断に任意の`diagnostic_log.request_key_sha256`（小文字hex64）を追加。回答POST timeoutで、実際に送信へ付けた重複防止キーのSHA256を保存記録との照合に使えます。原キー・本文・認証情報は含めず、既存のfingerprint・重大度・欠測許容・原本は保持します。serverの受理を先に反映してからnativeの出力を配布してください。詳細は[diagnostics.md](diagnostics.md#optional-answer-request-key-digest-2026-10-27)。

v0.35（2026-10-25）: 管理GETの既存`message_template`へ、保存済診断の処理名・失敗内容・対処/回復の観測状態を自動表示する。未送信の詳細は不明と表示し、診断の受付・登録条件、重大度、原本、fingerprint、回数、状態、DB版9は維持する。元の保存値は書換えず、出力時だけ説明を生成する。詳細は[diagnostics.md](diagnostics.md)。

v0.34（2026-10-23）: アプリ診断の固定error_domainに`com.apple.AuthenticationServices.AuthorizationError`（Apple SDKの`ASAuthorizationErrorDomain`）を追加受理する。元の種別と数値codeを保存し、任意domainや`NSError.userInfo`は引き続き拒否する。旧`other`の原本・受領記録・groupとfingerprint規則、重大度の既定値、診断schema版1・DB版9は維持する。codeだけから取消や根因を決めず、診断報告の修理と実際の認証回復を分けて評価する。詳細は[diagnostics.md](diagnostics.md)。

v0.33（2026-10-19）: オーナー指定の日本語・英語・韓国語・中国語へ拡張。中国語は簡体字/繁体字を区別し、端末 `locale` の任意enumは `ja | en | ko | zh-Hans | zh-Hant`。`Accept-Language` は同じ5 localeと地域タグに対応。中国語は明示scriptを優先、CN/SG/単独zhはHans、TW/HK/MOはHant。q優先度と対応言語の優先順を使い、対応が無ければja。既存端末のID/token/言語値を保持してschema9へ制約を拡張。未指定再登録は以前の値を維持する。固定UI/エラー/接続案内/通知接頭辞のみ翻訳し、申請/選択肢/回答本文やAPI識別値は変更しない。

v0.32（2026-10-19）: 日本語/英語の表示に対応。APIエラーは `Accept-Language` のja/en（地域タグ・q優先順位対応）でmessageを選び、未指定/未対応は従来の日本語。英語は固定文の辞書（未収録の動的文はcode別案内）で、code・HTTP status・構造化extraは不変。冪等再送は言語を変えても初回応答をそのまま返す。`POST /devices`へ任意 `locale: "ja" | "en"` を追加。旧登録の日本語を維持し、同じ宛先の再登録では未指定なら既存値保持、指定なら更新。APNsの固定修正接頭辞を端末別に切り替え、申請件名・送信者・作業名は翻訳しない。言語変更/OS言語変更時は同じ端末tokenでlocaleを再登録する。`GET /onboarding`の固定案内も同じヘッダーで切り替える（コマンドとclient IDは不変）。DB schema8の追加列のみ。

v0.31（2026-10-19）: アプリ診断の固定error_domainに`UNErrorDomain`を追加受理する。通知APIの例外を`other`と分けて保存できるようにし、自由なdomainやNSError.userInfoは受け付けない。既存の原本・fingerprint規則・重大度の既定値・診断schema版は変更しない。旧`other`を後から通知許可拒否へ読み替えず、通知の実害・許可状態・回復は送信元の観測を根拠に評価する。詳細は[diagnostics.md](diagnostics.md)。

v0.30（2026-10-19）: アカウント削除の補助記録・診断・添付を含む処理を修理。DELETE /meの形式と成功応答は変更なし。対象アカウントに属するイベント、API応答の控え、ペアリング、確認札、成功済み認証flow、個別診断制限も削除する。診断の保持原本を間引いた後も所有者を保持し、共有groupは他利用者の原本へ戻す。対象由来の文を分離できない共有groupの自由記述の調査注記・解決注記は消すが、共有groupの状態と他利用者の原本、無関係なgroupは保つ。ファイルを消せなければ成功を返さず、認証を残して再試行可能にする。

v0.29（2026-10-14）: クオの指摘「誰から何の仕事での決裁申請かわからないことがある」。今ある項目の型は変えていない。①`source` に任意の `requester`（申請したAIの名前。AIの自己申告）、`work_label`（AIが書いた作業名そのまま）、`connection_label`（接続＝端末の名前）を足した。②`source.session_label` は「誰から / 何の仕事」の一行にした。申請者がある時は `申請者 / 作業名`。今のアプリは `session_label` だけを出すので、直さなくても申請者が出る。申請者を別の場所へ出すアプリは、`requester` と `work_label` を使う（`session_label` と並べて出すと名前が二重になる）。③鳴らす通知の `aps.alert` に `subtitle`（`session_label` と同じ一行）を足した。④AIが申請する時の `requester`（任意）を `POST /connector/v1/decisions` に足した。詳細は「決裁」と「更新の知らせ」。

v0.28（2026-10-10）: 項目は変えていない。①想定外の取消（`cancelled`）も、送信元が再試行・再接続での回復を観測して `info`・`recovered` と `handling: retry_available | reconnecting` を付けた時は参考診断に留める。②サーバーは停止の合図（SIGTERM）で `GET /v1/events` と `GET /connector/v1/stream` を正しく閉じる。入れ替えの間に切断でなく正常終了が届くので、利用側は今までどおり再接続する。入れ替えの数秒は手前のプロキシが接続を待たせ、502を返さない。詳細は[diagnostics.md](diagnostics.md)。

v0.26（2026-10-07）: 通信診断の任意handlingとimpact_assessmentを正式定義。根拠付きの参考診断は原本・受領記録を保持し新規修理groupに昇格しない。既存未解決を自動解決せず、送信元の重大度・評価根拠を尊重する。詳細は[diagnostics.md](diagnostics.md)。

v0.25（2026-10-07）: 診断原本と独立した管理者の調査注記 `investigation` を追加。LAN管理PATCHと既存管理GETの任意項目だけを拡張。診断POST・fingerprint・回数・状態は不変。詳細は [diagnostics.md](diagnostics.md)。

v0.24（2026-10-06）: 診断に任意の固定enum `diagnostic_log.trigger` を追加。業務処理の開始入口を表し、fingerprintから除外。詳細は [diagnostics.md](diagnostics.md)。

v0.10: 製品名を Approval Box に決定（契約の中身は v0.9 と同じ。表示名・文言の「Approval Box」を置き換える）。

2026-10-01 ラプラス起案。iPhone・Androidアプリ（ベル）とWeb版が同じAPIを使う。サーバーAPIの正本はこのファイルで、現在の担当はナユタ（2026-10-02引継ぎ）。変更を利用側の担当へ知らせる。

- 基点: `https://<host>/v1`。公式サーバーは `https://approval-box.kitepon.dev/v1`（2026-10-01 公開。今はこの1台だけで、本番用は別に立てていない。2026-10-02 から BILLING=store、ログインはAppleとGoogle）
- アプリは公式サーバー専用。接続先は焼き込み（検証用・本番の切り替えはビルド設定だけ）。利用者が接続先を変える設定は作らない。
- 本文はJSON（UTF-8）、時刻はISO 8601（UTC、例 `2026-10-01T03:00:00Z`）。
- 未知のフィールドは無視すること（サーバーは後方互換でフィールドを足す）。enumに未知の値が来たら「その他」として表示する。

## 認証

- 全リクエストに `Authorization: Bearer <session>`。
- session の取得:
  - iOS・Web: `POST /auth/apple` `{ identity_token }`
  - Android・Web: `POST /auth/google` `{ id_token }`（Sign in with Google）
  - 応答 `{ session, expires_at, user: { id } }`。
  - ログインは「Googleでログイン」と「Appleでログイン」だけ（クオの裁定）。Web版・iPhone・Androidのどれにも並べる。ログイン用のURL・コード・パスワードは無い。
  - 同じIDなら、どの画面から入っても同じアカウント。違うIDなら別のアカウント（GoogleとAppleを別々に使えば別アカウント）。IDを結ぶ・外す・アカウントをまとめる操作は無い。Bearerを付けて呼んでも結ばない。
  - `POST /auth/apple` `{ identity_token, nonce? }`: Appleの公開鍵で確かめる（aud はアプリの Bundle ID `dev.kitepon.approvalbox`、Web版は Services ID `dev.kitepon.approvalbox.web`）。
  - `POST /auth/google` `{ id_token, nonce? }`: Googleの公開鍵で確かめる（aud は Web・iOS・Android の OAuthクライアントID）。
  - nonce は送った時だけ照合する（生の値・SHA-256のどちらでもよい）。初めてのIDなら新しいアカウントを作る。
  - `GET /auth/config`（Bearer不要）→ `{ google_client_id?, apple_services_id?, library_login }`。Web版のボタン用。無いものはボタンを出さない。`library_login`（v0.47）は、サーバーがライブラリを使う設定の時だけ `true`。`true` の時、Web版はApple・Googleのボタンを出さず、ライブラリのQRログイン（`/auth/v1`）だけを出す。項目が無い（古いサーバー）時は `false` と同じ。
  - `/me` の `login` は `"apple" | "google" | null`（null は廃止した入口で作った古いアカウント）。
  - サーバーが受け先を設定していなければ 400 `validation_failed`（自分で立てたサーバー）。
  - **ブラウザで始めるAppleとGoogleのログイン（AndroidのCustom Tabs・Linuxデスクトップ版のシステムのブラウザ）**。BearerもsessionもURLに載せない。`<provider>` は `apple` か `google`。
    1. アプリが `code_verifier`（43〜128文字のランダムなbase64url）を作り、`code_challenge = base64url(SHA-256(code_verifier))` を求める。
    2. `POST /auth/<provider>/web/start` `{ code_challenge, code_challenge_method: "S256", redirect_uri? }` → `{ authorization_url, state, expires_at }`（10分）。Googleは `webLogin.google_client_id`、Appleは `apple_services_id` が設定されたサーバーだけで使える（無ければ400 `validation_failed`）。`redirect_uri` は後述。
    3. アプリは `authorization_url` をCustom Tabs（デスクトップはシステムのブラウザ）で開き、`state` を覚えておく。
    4. 提供元は結果を `https://<host>/auth/<provider>/callback` へform_postする。サーバーはid_token（aud はAppleならServices ID・Googleなら `google_client_id`、nonce はサーバーが入れた値）を確かめ、戻り先へ303で戻す。戻り先は、成功なら `?code=kll_…&state=…`、失敗なら `?error=<code>&state=…` を付けたもの。`<code>` は `cancelled`（利用者が取り消した）・`apple_error` または `google_error`（提供元の失敗）・`unauthorized`（期限切れ・照合失敗・開始した提供元と違うcallback）。
    5. アプリは戻った `state` が覚えたものと同じか確かめる。そのうえで `POST /auth/link` `{ code, code_verifier }`（両方必須）で session に替える。この code は、始めたアプリの `code_verifier` と合う時だけ、一度だけ使える（15分）。利用者が手で入れるものではない。
    - 戻り先は、開始時の `redirect_uri` で決まる。送らなければ `approvalbox://auth/<provider>`、つまり `approvalbox://auth/apple` か `approvalbox://auth/google`（Androidのintent filterで受ける。今までと同じ）。
    - `redirect_uri`（任意）を送ると、戻り先はそのループバックのURLになる。条件は全部満たす必要がある。`http:` で、ホスト名がちょうど `127.0.0.1` か `[::1]`（`localhost`・他のホスト・`https:`・他のscheme（`javascript:` など）は不可）、1024〜65535のポートを明示、ユーザー名・パスワードなし、クエリなし、フラグメントなし、パスあり（省略した `/` は可）。満たさなければ、開始の時点で400 `validation_failed`。デスクトップ版はこの形で、使っていないポートを選んで待ち受けてから開始する。
    - 戻り先は、サーバーが開始時に `state` へ結んで保存した値だけで決める。callbackのリクエスト（フォームやヘッダ）の値は使わない。`state` が未知・期限切れ・別の提供元のものなら、ループバックへは戻さず `approvalbox://auth/<provider>?error=unauthorized&state=…` になる。取り消し・提供元のエラーの戻りも、保存した戻り先へ行く（flowは消費しない）。
    - 一つの `state` は、始めた提供元のcallbackでだけ使える。AppleのflowをGoogleのcallbackへ（またはその逆に）送っても、flowは消費されず、`unauthorized` で戻る。
- 運用確認用の `admin session <既存user_id>` は、通常の新規登録・ログインの代わりに使わない。`admin create-user` は廃止済み。
- 401 `unauthorized` を受けたらsessionを捨ててログインへ戻す。
- **端末の鍵（keys）**（login-billing の鍵穴。ライブラリの wire をそのまま置く。本文は16KBまで、接続元ごとに1分30回まで、超えたら413・429）。全て `POST`、署名つきの要求（`Login-Billing-Key: v1 k=… t=… n=… s=…`）:
  - `/keys/start` `{ role: "parent" }` → `{ entry, role }`（最初の端末が親として始める）
  - `/keys/accept` `{ add }` → `{ entry, role }`（親が署名した add で入る）
  - `/keys/admit` `{ add: { key, role: "child", issued, signer, s }, consent: { id, exp, s } }` → `{ entry, role: "child" }`（v0.52。呼ぶのは親。`key` はブラウザの鍵、`consent` はブラウザ自身の同意で10分有効、一度だけ。断りは `signer_not_parent`・`add_not_yours`・`add_invalid`・`consent_invalid`（403）、`add_used`（409）、`time_off`（401））
  - `/keys/me` `{}` → `{ entry, role }`（v0.52。まだ入っていない鍵は401 `not_signed_in`）
  - `/keys/recovery` `{}` → `{ entry, role, parent }`（v0.53。登録済み端末が今の親の公開鍵または `null` を読む。親が複数なら `parent` の代わりに `parents` で全員を返す）
  - `/keys/recover` `{ entry, parent }` または `{ entry, parents }` → `{ entry, role: "parent" }`（v0.53。端末上で同じアカウントへの再サインインを検証したライブラリが、元の子の鍵で呼ぶ。署名した端末が子でなければ403 `not_child`、接続先か親が変わっていれば409 `recovery_changed`。旧親を外した時は既存の `removed` に従って通知と通信を止める。応答が届かなければ `/keys/me` で役割を読む）
  - `/keys/others` `{}`（親が自分以外の端末を外す）、`/keys/leave` `{}`（この端末が抜ける。最後の端末ならアカウントの中身も消える）
  - 誤りは `{ error: "<code>" }`（ライブラリの形）。
- `POST /auth/logout`（Bearer必須）→ `{ ok: true }`。そのsessionを失効させる。端末の通知を止めるなら、先に `DELETE /devices/{id}`。

## 決裁

```
Decision {
  id: "K-1234",
  input_mode?: "decision" | "secret", // 省略時は "decision"。"secret" は秘密入力カード（v0.56、options は空配列、伏せ字入力欄＋送信・キャンセル）
  title: string,                 // 120字まで
  context: string,               // プレーンテキスト。20,000字まで。Markdownとして描画しない。http・httpsのリンクは1回のタップで標準ブラウザに開く（確認を挟まない）。Web・Apple・Android・Linux の一覧・詳細・履歴でテキスト選択・コピーできる（v0.56）
  options: [{ id: string, label: string }],   // 通常 2〜6。input_mode="secret" の時は []
  recommendation?: option_id,    // AIの推奨
  urgency: "low" | "normal" | "high",
  deadline?: time,
  source: {
    client: "claude-code" | "codex" | "cursor" | "grok" | "claude.ai" | "chatgpt" | "other",
    session_label: string,       // 誰から・何の仕事の申請か（一行）。一覧に必ず出す。requester がある時は「requester / work_label」（v0.29）
    requester?: string,          // 申請したAIの名前（60字まで）。AIの自己申告。0.1.25までのコネクタの申請には無い（v0.29）
    requester_bot_id?: string,   // BellTeamの席から出た申請のBot ID（自己申告・表示用。認証ではない）。古いコネクタ・BellTeam以外のAIの申請には無い（v0.38）
    work_label?: string,         // AIが書いた作業名そのまま（200字まで）。v0.29 より前のサーバーは返さない
    connection_label?: string,   // 申請が出た接続（端末）の名前。接続が消えていれば無い（v0.29）
    via: "connector" | "remote"
  },
  status: "pending" | "held" | "answered" | "cancelled",
  answer?: { option_id?: string, text?: string, attachments?: Attachment[], secret_submitted?: true, answered_at: time }, // input_mode="secret" の回答は secret_submitted: true のみ（平文は一切保存しない）
  delivery?: "waiting" | "delivered" | "unknown" | "fetched",
  resume_phrase: string,         // 例「Approval Box K-1234 の答えを確認して続けて」
  created_at: time,
  updated_at: time,
  version: int,                  // 更新のたびに増える（AIの修正でも増える）
  cancel_reason?: string,        // AIが取り下げた理由（status=cancelled の時）。サーバーが取り下げた時は subscription_expired
  content_removed?: true,        // 決まった申請の中身をサーバーから消した印（v0.51）。title・context は ""、options・request_attachments・history は []、answer は無い
  distinct_reason?: string,      // 似た申請があるのにAIが別件として出した理由
  history: [{
    at: time,
    kind: "created" | "amended" | "held" | "unheld" | "answered" | "cancelled",
    by: "ai" | "user",
    note?: string,               // amended: AIが書いた修正の理由。cancelled: 取り下げの理由
    fields?: string[]            // amended: 直した項目名（"title" "context" "options" "recommendation" "urgency" "deadline"）
  }]
}
```

`source` の「誰から・何の仕事」の決まり（v0.29）:

- `session_label` はサーバーが組み立てる。`requester` があれば `requester / work_label`。`work_label` が `requester` で始まる時は `work_label` のまま（AIが作業名へ自分で名前を書いた申請を、二重にしない）。`requester` が無ければ `work_label` と同じ。
- call-bridge で答えを届ける接続（GrokBot）は、今までどおり `名前（申告） / 作業名` の形にする。`requester` と `work_label` には、名前と作業名をそのまま入れる。
- `requester` はAIの自己申告で、サーバーは確かめない。サーバーが知っている出どころは `connection_label`（接続）と `client`。
- AIへは件名で話すよう伝えてある（コネクタ 0.1.26 から）。アプリが申請のID（`id`）を画面に出すかは、アプリが決める。

- 添付: AIの背景（context）は文字だけ。利用者の答えには画像・書類を添付できる（v0.23、下の「添付」）。
- 差戻し: 専用の操作は持たない。選択肢を選ばず `text` だけで答えれば、それが差戻し・指示し直しとしてAIへ届く。
- `delivery`（answered の時だけ意味を持つ）:
  - `waiting` まだAIへ渡していない
  - `delivered` AIのセッションへ割り込み・新しいターンとして渡した
  - `unknown` 渡したか確かめられなかった。自動で送り直さない。画面に「届いたか不明」と出し、`resume_phrase` のコピーを勧める
  - `fetched` リモートMCPのAIが `get_decision` で取った
  - call-bridge配送の接続では、通話未開設・本文未送信が構造化応答で保証された電話帳の一時切断（`directory_link_down`）だけを`waiting`で保持し、指定30秒以降の定期同期で再試行する。サーバー再起動後も待機を保持する。再試行は回答時刻から最大10分とし、期限後は`unknown`で保存回答の取得を案内する。通常の宛先不明や送信結果不明はこの対象にしない。
  - call-bridge配送を使わないvia=remote の決裁は、利用者がチャットへ戻るまで `waiting` のまま。これは異常ではない。

| メソッド | パス | 内容 |
|---|---|---|
| GET | `/decisions?status=pending,held&limit=50&cursor=…` | 一覧 `{ items: Decision[], next_cursor?: string }` |
| GET | `/decisions/{id}` | 1件 |
| POST | `/decisions/{id}/answer` | 通常: `{ option_id?, text?, attachment_ids?: string[], version }`（どれか1つ必須）。`input_mode="secret"` の時（v0.56）: `{ secret: string, version }`（送信：平文は `decisions`・履歴・SSE・ログ・冪等キャッシュに一切残さず、封緘して5分TTLの `secret_handoffs` に1回限り保管し、`answer: { secret_submitted: true, answered_at }` を返す）または `{ secret_cancelled: true, version }`（キャンセル：`status: "cancelled"` に遷移し SSE `decision.updated` を送る）。versionは必須。pending・heldの時だけ。親・子どの署名済み端末（Web含む）からも送信可 |
| POST | `/decisions` | 登録クライアント（`bellteam`）の `input_mode: "secret"` 作成専用（v0.56、他は 403 `forbidden`）。`{ input_mode: "secret", title, context?, source: { requester, requester_bot_id?, session_label? } }`（選択肢リントは適用しない・秘密値は載せない）→ `{ id, status: "pending", version, created_at }` |
| POST | `/decisions/{id}/cancel` | 登録クライアント（`bellteam`）が作成した `input_mode: "secret"` 申請の取消（v0.56）。任意 `{ reason?: "submitted_externally" \| "cancelled_externally" }`。`status: "cancelled"` へ遷移し、SSE で全端末のカードを閉じる |
| POST | `/decisions/{id}/secret/take` | 作成元（`bellteam` セッションまたはコネクタ `/connector/v1/decisions/{id}/secret/take`）が、一時保管された封緘秘密値を1トランザクションで読出・即時削除（`SELECT`＋`DELETE`、`secure_delete = on`）する（v0.56）。成功時は1回だけ `200 { secret }`、2回目以降または5分期限切れは `410 gone` |
| POST | `/decisions/{id}/hold` | 保留にする。応答はDecision |
| POST | `/decisions/{id}/unhold` | 保留を戻す。応答はDecision |
| POST | `/decisions/{id}/stored` | 決まった申請（answered・cancelled）を端末の履歴に保存したと知らせる（v0.51）。本文なし。署名つきの要求（鍵穴）だけ（通行証・BellTeamのsessionは403 `forbidden`。ログインへは戻さない）。何度送ってもよい。応答 `{ decision_id, stored: true, content_removed?: true }`。未決・保留は409 `conflict` |
| GET | `/events` | SSE（下記） |

- 並び順: pending・held は 急ぎ度（high→low）、期限の近い順、古い順。answered・cancelled は updated_at の新しい順。 期限は時差と小数秒を反映した実時刻で比べ、期限なしは期限ありの後、同じ時刻は作成の古い順とする。保存・返却する期限の表記は変えない。
- 書き込み（answer・hold・unhold）には `Idempotency-Key: <UUID>` を付ける。BellTeam接続の秘密入力申請 `POST /v1/decisions`（`input_mode: "secret"`）も任意で付けられ、同じキーなら最初の `{ id, status, version, created_at }` を返し、申請を二重に作らない（キーなし・新しいキーは新しい申請）。`secret/take` には使わない。通信が切れて送り直しても二重に答えない。
- answer の `version` がサーバー側と違えば409 `conflict`（AIが内容を直した、Webで先に答えた等）。古い内容のまま答えさせないため、versionは必須。応答の `error.decision` に最新のDecisionが入るので、それで画面を差し替える。
- 取り下げ（cancelled）と修正（amended）はAI側だけが行う。アプリからは行わない。
- 決まった申請の中身（v0.51）: サーバーは、AIが答えを受け取り（配送の delivered・fetched、AIが決まった申請を読んだ、AIの取り下げ）、アカウントの全ての鍵穴が `stored` を送ったら中身を消す。鍵穴の無いアカウント（通行証だけの古いアプリ）は7日で消える。消えた申請はアプリの履歴にだけ残る。
- AIの修正: 同じ申請が直される。history の最後が `amended` なら、カードと決裁画面に「修正あり」と note・直した項目を出す。
- AIの取り下げ: 一覧から消え、既決側に `cancel_reason` 付きで残る。
- 決裁画面を開いている間に `decision.updated` が来たら、取り直して差し替え、「AIが内容を直した」「AIが取り下げた」と知らせる。

## 添付（v0.23）

**状態: サーバーとWeb版は本番に配備済み（2026-10-03、b7726eb）。端末のコネクタ0.1.9（配送前の保存・`get_attachment`）もnpmに公開済み（2026-10-03）。0.1.8以前のAIには添付の一覧だけが文で届く。リモートMCPの `get_attachment` も使える。**

利用者の答え（自由回答）に、画像と書類を混ぜて複数付けられる。添付だけの答えもよい。流れは「先に1ファイルずつ上げる → answer に id を並べて確定する」。

```
Attachment {
  id: "att_…",                   // サーバーが付ける。推測できないランダムな値
  name: string,                  // ファイル名（サーバーが整えた後の値。表示とAIへの案内に使う）
  content_type: string,          // 下の許容形式のどれか
  kind: "image" | "document",
  size: int,                     // バイト
  sha256: string,                // 中身のSHA-256（16進、小文字）
  created_at: time
}
```

| メソッド | パス | 内容 |
|---|---|---|
| POST | `/decisions/{id}/attachments?name=<ファイル名>` | 本文はファイルの中身そのまま（multipartにしない）。`Content-Type` にファイルの形式。`Idempotency-Key` 必須。pending・heldの時だけ。→ `Attachment`（まだ答えに結ばれていない「下書き」） |
| GET | `/decisions/{id}/attachments` | その申請に自分が上げた下書きの一覧 `{ items: Attachment[] }`（アプリが落ちて作り直す時用。答えに結ばれた添付は `answer.attachments` を見る） |
| DELETE | `/decisions/{id}/attachments/{attachment_id}` | 下書きを1件消す（個別削除）→ `{ ok: true }`。答えに結んだ後は消せない（409 `conflict`） |
| GET | `/decisions/{id}/attachments/{attachment_id}` | 中身を取る（下書き・答えに結んだ後のどちらも）。`Content-Type`・`Content-Length`・`Content-Disposition: attachment; filename*=UTF-8''…`・`ETag: "<sha256>"`。`Range` は使えない |

- `name` はURLエンコードしたファイル名（日本語可）。サーバーは改行・制御文字・`/`・`\` を取り除き、200字に切る。空なら `file`。同じ名前が重なってもよい（区別は id）。
- 許容形式（`Content-Type`）。中身の先頭も確かめ、宣言と合わなければ415。
  - 画像（kind=image）: `image/jpeg`・`image/png`・`image/heic`・`image/heif`・`image/gif`・`image/webp`
  - 書類（kind=document）: `application/pdf`、`text/plain`・`text/markdown`・`text/csv`・`application/json`（UTF-8であること）、Office（`application/vnd.openxmlformats-officedocument.wordprocessingml.document`・`…spreadsheetml.sheet`・`…presentationml.presentation`）
  - `Content-Type` の `; charset=…` などの引数は無視する。上に無い形式（動画・zip・実行ファイル等）は415。
- 上限: 1ファイル 20MB（20,971,520バイト）、1つの答えに10ファイル・合計50MB。1つの申請の下書きも同時に10ファイルまで。アカウント全体の保存は1GBまで（既決の自動削除・データ削除で空く）。
- 下書きは上げた本人（同じアカウント）の、その申請にだけ使える。他のアカウントの添付は、どのAPIでも404 `not_found`（あるかどうかも見せない）。
- answer の確定: `attachment_ids` の全部が「この申請の、まだ結ばれていない下書き」の時だけ受け付け、答えと同じ取引で結ぶ（一部だけ結ばれることは無い）。1つでも違えば答え全体を400 `validation_failed` で断り、何も変えない。重ねて並べるのも400。並び順は送った順のまま `answer.attachments` に入る。
- 409 `conflict`（version違い）の時、下書きは消えない。最新のDecisionを見せて、同じ `attachment_ids` のまま答え直せる。
- 答えた時、`attachment_ids` に入れなかった下書きは消す。AIが取り下げた時（cancelled）も、その申請の下書きは消す。上げてから24時間結ばれなかった下書きも消す。
- 結ばれた添付は答えの一部で、決裁と一緒に消える: 設定の「データ削除」（`DELETE /decisions?status=answered,cancelled`）、保存日数（`retention_days`）での自動削除、アカウント削除（`DELETE /me`）。消した後のGETは404。
- 送り直し: 上げる時の通信が切れたら、同じ `Idempotency-Key` で同じ中身を送り直す。初回が済んでいれば同じ `Attachment` が返り、二重には保存しない。同じキーで中身が違えば400 `validation_failed`。answer も今までどおり `Idempotency-Key` で二重にならない。
- 下書きの段階では、決裁の `version` も変わらず、イベントも出さない（AIからは見えない）。答えた時に `decision.updated`（change=answered）が1回出る。
- アプリは上げる前に、HEICをそのまま送ってよい（変換は要らない）。AIが読めない形式でも、ファイルとしては渡る。

### AIへの渡り方

- AIへ届く答えの文に、添付の一覧（番号・ファイル名・形式・大きさ）と取り方を書く。
- 端末のコネクタ（0.1.9〜）: 配送の前に、コネクタが添付を端末の `~/.approval-box/attachments/<決裁ID>/` に保存し、保存した場所も答えの文に書く。AIは `get_attachment` ツールでも取り直せる（画像はそのまま見られる形でも返す）。
- リモートMCP（GrokBotなど）: `get_attachment` ツールが中身を返す（画像は image、書類は埋め込みのファイル）。
- `get_decision` の `answer.attachments` に同じ一覧が入る。

### エラー（追加）

| HTTP | code | アプリの扱い |
|---|---|---|
| 413 | `too_large` | 大きすぎる・数が多すぎる・アカウントの保存の上限。message を出す |
| 415 | `unsupported_type` | その形式は付けられない。message を出す |

## 更新の知らせ

- 背景にいる時: プッシュ通知（APNs・FCM）。
  - 表示文は件名と、その下の「誰から / 何の仕事」の一行（背景は出さない）。
  - payload: `{ type: "decision.created" | "decision.updated", change?: "amended" | "cancelled" | "answered" | "delivery", decision_id, version }`。`change: "content_removed"` には `delivery`（その時の配送の状態、answered の時だけ）も付く（v0.52）。開いたら `/decisions/{id}` を取る。`change: "content_removed"`（v0.51、中身を消した）は通知を送らず、SSEだけに流す。
  - 鳴らすのは created（件名）と amended（「修正: 件名」）だけ。cancelled・answered・delivery は音なしの更新（バッジと一覧の更新だけ）。
  - 表示文はサーバーが組み立てて渡す（`title`。created は件名、amended は「修正: 件名」）。音なしの更新には `title` を入れない。
  - APNs: 鳴らす時は `aps.alert.title`・`aps.alert.subtitle`（`source.session_label` と同じ一行。v0.29）と `aps.sound`、`aps.badge`。音なしは `aps.content-available: 1` と `aps.badge` だけ。どちらも `apns-push-type: alert`・priority 10 で送る（background にするとiOSが後回しにし、答えた後もバッジが残る）。独自のキー（type・change・decision_id・version）は aps の外に置く。
  - FCM: 全部データメッセージ（`notification` ブロックは使わない）。`data` の値は全部文字列で `{ type, change?, decision_id, version, badge, title? }`。`title` がある時だけアプリが通知を出す。鳴らす時は priority=high、音なしは normal。Androidの通知チャンネルは「新しい申請」「修正」の2つ。
  - アプリのバッジ: pending の件数。payload の `badge` に入れる。Androidのランチャーバッジは表示中の通知に結び付くため、音なしの更新だけでは数を変えられない（OSの制約。アプリ内の件数と、既存の通知の件数・削除は更新する）。
- 前面にいる時: 前面へ戻った時に一覧を取り直す。即時に反映したい場合は `/events` を張ってよい。
- `/events`（SSE）: `event: decision.created | decision.updated | decision.deleted | setup.updated`、`data: { decision_id, version, change? }`。`Last-Event-ID` で再開できる。`Last-Event-ID` なしで張ると、直近60秒の分だけ流してから新しい知らせを流す（古い履歴は流さない。一覧は張る前に取る）。切れたら1秒から最大60秒まで間隔を延ばして張り直す。

## 接続（接続画面）

| メソッド | パス | 内容 |
|---|---|---|
| GET | `/connections` | 接続済みの端末・クライアント `[{ id, kind: "device" \| "remote", label, os?, clients: string[], last_seen_at }]` |
| DELETE | `/connections/{id}` | 端末・リモート接続を外す |
| POST | `/tokens` | `{ label }` → `{ id, token, setup_command }`。tokenは1回だけ返す。親の端末だけ。子の端末（Webを含む）は403 `parent_required` で、tokenは作られない |
| GET | `/tokens` | 発行済み `[{ id, label, created_at, last_used_at }]`（tokenの値は返さない） |
| DELETE | `/tokens/{id}` | 失効 |
| GET | `/onboarding` | クライアント別の登録手順 `[{ client, title, steps: [{ text, copy?: string }] }]`。文面はアプリに焼き込まない。子の端末には親端末のアプリで承認する手順を返す |


## セットアップ確認

確認が済むまで購入の画面を出さない（クオの裁定）。

- `/me` の `setup`:
```
setup: {
  verified: bool,                // 一度でも確認済みのAIがあった（一度trueになれば戻らない）
  checks: [{
    connection_id, client,       // 例 "claude-code"
    os?: "macos" | "windows" | "linux",
    status: "untested" | "waiting_answer" | "waiting_ai" | "passed" | "failed",
    decision_id?,                // 試しの申請
    passed_at?,                  // 最後に通った日時（後のテストで失敗しても残る）
    tested_at?,                  // 最後にテストした日時。status はこのテストの状態
    failed_step?: "request" | "notify" | "delivery", detail?
  }]
}
```
- 流れ: 利用者がAIに「Approval Boxのsetup_testを実行して」と言う → AIが `setup_test` を呼ぶ → 試しの申請が届く（`source.test: true`、check は `waiting_answer`） → 利用者が答える（`waiting_ai`） → AIが届いた確認コードを返す（`passed`）。
- 試しの申請はふつうの申請と同じ画面で答える。カードに「テスト」の印を付ける。
- check が変わるたびに `/events` に `setup.updated`、プッシュは音なしで `{ type: "setup.updated" }` を送る。
- 購入の関門（2026-12-09 オーナー裁定 K-D24ZBW で廃止）: `setup.verified=false` でも購入・利用開始を止めない。`login-billing` 契約 1.75 Pattern 1 に従い、初回画面から1タップで App Store / Google Play の契約確認・購入へ進み、未紐付け鍵で開始する（両ストアとも1か月の無料期間あり）。
- 接続テストは開始後いつでも使える。「接続」画面にAIごとの状態（status・tested_at）と「テストする」を置く。押したら「AIに『Approval Boxのsetup_testを実行して』と言ってください」を出し、`setup.updated` で結果を待つ。アプリからAIを起こすAPIは無い（テストの始まりはAIの側）。
- 契約後のテストで failed になっても、契約と `verified` は変わらない。直し方を出すだけ。

## ペアリング（端末を追加）

利用者の流れ: PCで `npx -y approval-box@latest setup` → 画面にQRと8文字のコード → アプリの「端末を追加」で読む・打つ → PC側に接続トークンが届く。

| メソッド | パス | 呼ぶ側 | 内容 |
|---|---|---|---|
| POST | `/pairing` | コネクタ（認証なし） | `{ device_name, os, clients: string[] }` → `{ pairing_id, code: "ABCD-EFGH", qr_url, poll_secret, expires_at }`（7日で失効。利用者が不在でも、戻った時に受けられる長さ） |
| GET | `/pairing/{pairing_id}` | コネクタ | `X-Poll-Secret` 付き。結ばれるまで待つ（長いポーリング、最大30秒で返る）。結ばれたら `{ status: "claimed", token }` を1回だけ返す |
| GET | `/pairing/lookup?code=ABCD-EFGH` | アプリ | 確認画面用 `{ pairing_id, device_name, os, clients, expires_at }` |
| POST | `/pairing/{pairing_id}/claim` | アプリ | 利用者が「この端末を追加」を押した時。自分のアカウントに結ぶ → `{ connection_id }`。登録クライアントの接続（lookupに `client` が付く）は `{ confirm_client }` が要り、無ければ409 `conflict`。応答は `{ client }`（v0.38） |
| POST | `/pairing/{pairing_id}/reject` | アプリ | 「心当たりがない」を押した時 |

- コネクタの接続トークンを省くのは `POST /connector/v1/pairing` と `GET /connector/v1/pairing/{pairing_id}` に一致する要求だけ。後者は `X-Poll-Secret` で確かめる。それ以外は未知の経路や、申請IDに `pairing` を含む要求も接続トークンが必要。
- `POST /connector/v1/pairing` は誰でも呼べるので、送信元ごとに1分30回まで（超えると429 `rate_limited` と `Retry-After: 60`）、本文は16KBまで（超えるとJSONを読む前に413 `too_large`）。待機中（waiting）のpairingは最大1000件で、超えると一番古い待機中の行から消える（期限切れの行は毎日の掃除でも消える）。
- QRの中身は `qr_url`（`https://<host>/pair?c=ABCD-EFGH`）。アプリはこのURLを読んだらコードを取り出して lookup する。アプリが入っていない端末のカメラで読んだ時は、Web版のペアリング画面が開く。
- 確認画面には端末名・OS・使うAIを出し、「この端末を追加」「心当たりがない」の2つを置く（他人のコードを打たされる詐欺への備え）。
- コードは大文字英字と数字（紛らわしい0・O・1・Iは使わない）。打つ時はハイフンと大小文字を無視する。
- 結ばれた端末は `/connections` に出る。失効は `DELETE /connections/{id}`（その端末のトークンも無効になる）。

## 端末と通知

| メソッド | パス | 内容 |
|---|---|---|
| POST | `/devices` | `{ platform: "ios" \| "android" \| "web", apns_token?, apns_env?: "sandbox" \| "production", locale?: 43言語のいずれか（通知の言語は ja/en/ko/zh-Hans/zh-Hant）, fcm_token?, web_push_subscription? }` → `{ id }` |
| DELETE | `/devices/{id}` | 解除（ログアウト時に呼ぶ） |

## アカウントと課金

| メソッド | パス | 内容 |
|---|---|---|
| GET | `/me` | `{ user_id (UUID、小文字), login: "apple" \| "google" \| null, setup, plan: "active" \| "expired", expires_at?, store?: "app_store" \| "google_play" }` |
| GET | `/me/export` | このアカウントに保存している全ての写しを、JSONファイル1つで返す（`Content-Disposition: attachment; filename="approval-box-export-YYYYMMDD.json"`）。通行証でもsessionでも取れ、契約が切れていても取れる。接続トークンとBellTeamのsessionは使えない（403・401）。中身: `account`（設定・契約の欄）・`decisions`（履歴・答え）・`attachments`（メタ情報と中身のbase64）・`connections`（トークンのハッシュは無し）・`devices`（通知の宛先は無し）・`setup_checks`。他のアカウントと秘密は入らない |
| DELETE | `/me` | アカウントと全データの削除（App Store・Google Playの審査で必須） |
| DELETE | `/decisions?status=answered,cancelled` | 設定の「データ削除」。既決（answered・cancelled）だけを消す → `{ deleted: int }`。pending・heldは消さない（AIが答えを待っているため）。アカウント・接続・端末は残る |
| GET | `/me/settings` | `{ retention_days: 7 \| 30 \| 90 \| 365 }`（既定30。既決をこの日数で自動削除） |
| PATCH | `/me/settings` | `{ retention_days }` → 更新後の settings |

`DELETE /me` は200 `{ ok: true }`。成功後の既存session・接続tokenは401となる。ライブラリの通行証で入った時は、消す前にそのアカウントの全端末のログインを止める（ライブラリのサーバー部の `endAllLogins`、契約 1.32。止められなければ何も消さず、その誤りを返す）。消した後、どの端末の通行証も401で、空のアカウントを作り直さない（端末側のサインアウトの失敗に左右されない）。他の端末を締め出すため、サーバーはアカウントの番号（K）と止めた時刻だけを、通行証の寿命（最長14日）の間ライブラリの記録に残し、その後は自動で消える。同じApple/Google IDで再度ログインすると、新しいUUIDのアカウントを作る。対象利用者の本文・tokenを含む補助記録と添付実ファイル（対象IDの残った.partも含む）を削除する。ファイルの削除に失敗した場合は5xxで、DBの削除を取り消して既存sessionでの再試行を可能にする。途中まで消えたファイルは戻らないため、削除の再試行では見つからないファイルを成功扱いする。他利用者のファイルは消さない。未所属・未使用の認証flowやglobalの送信制限総数は共有の運用情報として残す。外部のApple/Googleアカウントやストア契約をこのAPIで削除・解約するものではない。

| POST | `/billing/appstore/verify` | iOS: 購入直後に `{ jws }` を送る。jws は StoreKit 2 の `jwsRepresentation`（署名付きtransaction）そのまま → 更新後の `/me` |
| POST | `/billing/play/verify` | Android: 購入直後に `{ product_id, purchase_token }` を送る → 更新後の `/me`。承認（acknowledge）はサーバーが行う |
| POST | `/appstore/notifications`・`/play/notifications` | サーバー間。アプリは呼ばない |

- 契約はアカウントに1つ。`/me` の `store` が契約した窓口を表す。`plan=active` で別の窓口の購入画面は出さない（「App Storeで契約中」のように出す）。
- 購入に使う `appAccountToken`（iOS）・`obfuscatedAccountId`（Android）には `/me` の `user_id` を入れる。
- 決済の検証はサーバーが行う。App Storeは `/billing/appstore/verify` と通知V2で、Google Playは `/billing/play/verify` と通知（Pub/Sub push）で実装済み（v0.40）。設定が無いサーバーは404 `not_found`。Stripeは廃止した（v0.45）。読む側（BellTeamなど）は、`plan` が `active` の時だけ使えるものとして扱う。
- 製品は無料期間の状態を持たない（クオの裁定 2026-11-20）。無料の1か月は各ストアの無料期間（Appleの導入オファー・Playの無料体験）で、その間ストアは払い済みの状態を返すので `plan=active` になる。どのストアの契約も無いアカウントは `plan=expired` で `store` が無い（契約したことが無い）。ログイン・設定・購入はできるが、AIの申請（`POST /decisions`・画像の送信）は402 `subscription_expired`。`trial` はもう返さない（知らない値は使えないものとして扱う）。
- `/billing/appstore/verify`（v0.21 実装）: 署名をAppleのルート証明書まで確かめ、商品（`dev.kitepon.approvalbox.monthly`）・Bundle ID・本番はアプリのApple IDを照らす。期限内で返金されていなければ `plan=active`・`expires_at`・`store=app_store`。断る時: 署名・商品・環境が違う → 400 `validation_failed`、`appAccountToken` が自分の `user_id` でない・同じ購入が別のアカウントに結ばれている → 409 `conflict`、本番の購入で確認前 → 409 `setup_not_verified`。
  - 受け付ける環境は `Sandbox`（審査・TestFlight）と `Production` だけ。Xcodeの StoreKit 設定ファイルでの購入（`Xcode`）はAppleの署名でないので、サーバーは 400 で断る。Xcodeでの試しは画面までにする。
  - 通知V2の受け口は `POST /v1/appstore/notifications`（ASCの本番・Sandboxの両方に登録）。更新・返金の知らせを受けたら、署名を確かめたうえで、Appleの App Store Server API（Get All Subscription Statuses）から契約の状態を読み直して反映する（通知の本文は合図で、状態には使わない。v0.44）。状態 1（有効）は取引の期限まで、4（課金の猶予期間）は猶予の期限まで払い済み。3（課金の再試行）・2（期限切れ）は未払い、5（返金・取り消し）は取り消し。Appleの鍵（`APPSTORE_ISSUER_ID`・`APPSTORE_KEY_ID`・`APPSTORE_PRIVATE_KEY`）が無いサーバーは、署名付きの取引の値だけで決める（従来どおり）。更新の知らせが届かず期限を過ぎた契約は、`/me` かAIの申請がそれを見た時にAppleから読み直す（10分に1回まで。読めなければ `expired` のまま）。

## エラー

```
{ "error": { "code": string, "message": string, "decision"?: Decision } }
```

| HTTP | code | アプリの扱い |
|---|---|---|
| 400 | `validation_failed` | 入力の誤り。message を出す |
| 401 | `unauthorized` | ログインへ戻す |
| 402 | `subscription_expired` | 契約画面へ |
| 404 | `not_found` | 一覧から消す |
| 409 | `setup_not_verified` | セットアップ確認の画面へ |
| 403 | `forbidden` | 登録クライアントのsessionで許可表の外のAPIを呼んだ（v0.38）。再試行しない |
| 403 | `parent_required` | 署名つきの要求（login-billing の鍵穴、local-form.md）で、子の鍵が `POST /pairing/{id}/claim` を呼んだ（switch t04）。再試行せず「スマホのアプリでQRを読み取ってください」と出す。通行証の道は変わらない |
| 409 | `conflict` | 既に答え済み・取り下げ済み・version違い。`error.decision` で差し替える |
| 413 | `too_large` | 添付が大きすぎる・多すぎる（v0.23） |
| 415 | `unsupported_type` | 添付できない形式（v0.23） |
| 429 | `rate_limited` | `Retry-After` 秒待つ |
| 410 | `gone` | ライブラリだけで動くサーバーで、旧いログイン・購入の照合・ストアの通知の入口を呼んだ（v0.48）。再試行しない。ライブラリのログイン・購入へ進む |
| 5xx | `internal` | 時間を置いて送り直す（Idempotency-Key は同じものを使う） |
| 503 | `store_unavailable` | 中身を封にする鍵（認証モジュール）が使えない（v0.51）。時間を置いて送り直す |

message は利用者にそのまま見せてよい日本語の文。

## 例

```json
{
  "id": "K-1234",
  "title": "DBの移行をいま実行してよいか",
  "context": "本番DBのusersテーブルに列を1つ足す。停止は約30秒。",
  "options": [{ "id": "a", "label": "いま実行" }, { "id": "b", "label": "夜間に回す" }],
  "recommendation": "b",
  "urgency": "high",
  "deadline": "2026-10-01T09:00:00Z",
  "source": { "client": "claude-code", "session_label": "ナユタ / approval-box / server", "requester": "ナユタ", "work_label": "approval-box / server", "connection_label": "bellteam", "via": "connector" },
  "status": "pending",
  "resume_phrase": "Approval Box K-1234 の答えを確認して続けて",
  "created_at": "2026-10-01T03:00:00Z",
  "updated_at": "2026-10-01T03:00:00Z",
  "version": 1
}
```

## 未決

- 無し（無料体験の形は設計側の未決。決まったら `/me` に反映する）

## 変更履歴

- v0.52 2026-11-28 `POST /keys/admit`・`POST /keys/me` を置いた（サーバーの鍵穴は login-billing 0.28.1、データの移しなし）。Web版は子の端末（署名つきの要求、ブラウザの履歴と添付の写し、その後に stored）。CORS は無し（同じorigin）。d01: `content_removed` の知らせに `delivery`。署名つきの要求と `/keys/*` の429に `Retry-After: 60`。
- v0.51 2026-11-28 封をした中身と、決まった申請の中身の削除（e02）: `POST /decisions/{id}/stored`、印（`content_removed`）、`change: "content_removed"`、503 `store_unavailable`。AI側（`/connector/v1`・MCP）の決まって消えた申請は `content_removed: true` と `message` を返し、`answer`・`answer_text` は無い。保存した冪等キーの応答は1日で消える。

- v0.47 2026-11-20 `GET /auth/config` に `library_login`（ライブラリのログインを使うサーバーだけ `true`）を追加。Web版がライブラリのQRログインへ切り替える目印。他は変わらない。
- v0.46 2026-11-20 共有の login & billing ライブラリの導入（段階A、互換）: `/auth/v1`（ライブラリのwire v1）、`/v1` の通行証（Bearer・cookie）と応答ヘッダー `Login-Billing-Pass`、通行証での契約の関門（402 `subscription_expired`）、`/me` の `purchase_mark`、`GET /me/export`、契約がなくなった時の取り下げ（`cancel_reason: subscription_expired`）。旧いsessionと `/v1/auth/*` は今までどおり使える。ライブラリの鍵が無いサーバーは何も変わらない。
- v0.45 2026-11-20 クオの裁定（Stripeを全アプリで廃止。課金はApp StoreとGoogle Playだけ）: `/billing/stripe/*`・`/stripe/webhook`・`/me.web_billing`・`store: "web"` を削除。`stripe_subscriptions` の表を落とす。アプリの呼ぶ経路は変えていない。
- v0.44 2026-11-20 クオの規則（ストアの契約の状態はストアのサーバーから読み、通知は合図にとどめる）: App Storeも通知・verifyのあとAppleから読み直す。猶予期間は払い済み、課金の再試行・期限切れは未払い。期限切れを見た時は10分に1回までバックグラウンドで読み直す。アプリの形は変えていない。
- v0.43 2026-11-20 Web版の契約前の確認画面（旦那の承認した文言）: `GET /billing/stripe/offer` を追加し、Checkoutに利用規約への同意（`consent_collection[terms_of_service]=required`）を付けた。
- v0.42 2026-11-20 クオの裁定（製品は無料期間の状態を持たず、ストアの契約だけで決める）: `plan=trial` を廃止し、契約の無いアカウントは `expired`。Stripeの無料30日の判定はStripeの記録だけ。
- v0.41 2026-11-19 Linuxデスクトップ版の依頼（RFC 8252 §7.3）: `POST /auth/google/web/start`・`POST /auth/google/callback` を追加し、`/auth/apple/web/start` と合わせて任意の `redirect_uri`（`http://127.0.0.1:<ポート>/…` か `http://[::1]:<ポート>/…` だけ）を受ける。戻り先は開始時の保存値だけ。省略時は `approvalbox://auth/<provider>` で従来どおり。`/auth/link` は変えていない。
- v0.40 2026-11-19 ユーザー規範（PC版のある製品の課金は Apple・Stripe・Google Play）とAndroid担当（インディビリア）の引き継ぎ: `/billing/play/verify` と `/play/notifications` の実装。商品IDは `PLAY_PRODUCT_IDS`、設定が無ければ404。
- v0.39 2026-11-15 ブレッディ経由のクオの裁定（決裁箱の月額もStripeで買える）: Stripe Checkout・ポータル・通知、`/me.web_billing`（任意）。税はStripe Tax、当期の返金なし、解約は期末まで使える。
- v0.38 2026-11-15 BellTeam決裁箱拡張（R1）の依頼: 登録クライアント `bellteam`（公開pairingの `client`・`confirm_client`・範囲付きsession・許可表・403 `forbidden`・接続一覧の `kind:"client"`）と任意の `source.requester_bot_id` を追加。既存契約は変えていない。
- v0.29 2026-10-14 クオの指摘2つ（「誰から何の仕事での決裁申請かわからないことがある」「IDなんて知らん」）: `source.requester`・`source.work_label`・`source.connection_label` を追加。`source.session_label` は「申請者 / 作業名」の一行。通知に `aps.alert.subtitle`。`POST /connector/v1/decisions` に任意の `requester`。AIへ返す文は件名を先に書き、利用者へは件名で伝えるよう添える。

- v0.23 2026-10-03 クオの依頼（ベル経由）: 答えに画像・書類を複数添付できる。`POST/GET/DELETE /decisions/{id}/attachments`、answer の `attachment_ids`、`answer.attachments`、エラー 413 `too_large`・415 `unsupported_type`。添付だけの答えも可。添付は決裁と一緒に消える。
- v0.22 2026-10-02 記述だけ直す（契約は変えていない）: 公式サーバーは1台で BILLING=store・Apple/Googleログイン。開発用sessionはアプリで使わない。`trial` は期限なし、体験の形が決まったら `trial_ends_at` を足す。
- v0.21 2026-10-02 `/billing/appstore/verify` と通知V2の受け口を実装（契約は変えていない）。断る時のエラーと、Xcode環境の購入はサーバーが受け付けないことを明記。
- v0.20 2026-10-01 クオの実機の指示「リンクを押した時に画面を挟まず、サイトを開いてほしい」: 背景のhttp・httpsのリンクは1回のタップで標準ブラウザに開く。行き先の確認画面はやめる（アプリ・Web版とも）。
- v0.18 2026-10-01 クオの裁定: サンドボックス（審査・TestFlight・Xcode）とPlayの試験用購入は、セットアップ確認を待たずに購入できる。本物の購入は今までどおり。
- v0.19 2026-10-01 音なしの更新（答えた・取り下げた等）も `apns-push-type: alert`・priority 10 で送る。backgroundではiOSが後回しにして、バッジが残った（クオの実機）。アプリも、一覧を読んだ時と答えた時に、自分で pending の件数をバッジに入れる。
- v0.17 2026-10-01 クオの裁定: ログイン用のURL・コードを廃止。ログインはAppleかGoogleだけ。結ぶ・外す操作を廃止（v0.16 の `logins`・`DELETE /me/logins` は取り消し、`login` のまま）。`/auth/link` はAndroidのAppleログインから戻る一度きりのコード専用（`code_verifier` 必須）。`/me/personal-link` 廃止。
- v0.16 2026-10-01 クオの指摘「結べるようにしたらいい」: 設定からAppleとGoogleを1つずつ結べ、外せる（`DELETE /me/logins/{provider}`、締め出しになる時は409）。`/me.logins` を追加（`login` は互換）。
- v0.15 2026-10-01 ベルの依頼で、AndroidのAppleログイン（Custom Tabs）の開始・復帰の取り決めを追加。`POST /auth/apple/web/start`、`/auth/apple/callback`、`approvalbox://auth/apple`、`/auth/link` の `code_verifier`（PKCE S256）。
- v0.14 2026-10-01 クオの裁定: ログインはGoogleとAppleの2本、1アカウント1ID、両方使えば別アカウント。`POST /auth/google` を実装。Bearer付きで結べるのはIDの無い既存アカウントだけ（最初の1回）。`/me` に `login`。
- v0.13 2026-10-01 ベルの依頼で、コードでのログイン（`kll_`・`kpl_`）、URL/コードの入力欄の扱い、`/me/personal-link` を明記（実装は既にある）。
- v0.12 2026-10-01 `POST /auth/apple` を実装。Bearer付きで呼ぶと既存アカウントへ結ぶ（409 `conflict` は別アカウントに結ばれている時）。`/auth/google` はまだ。
- v0.11 2026-10-01 ベルの指摘で `GET /onboarding`・`POST/GET/DELETE /tokens`・`POST/DELETE /devices` を実装（契約は変えていない）。`/v1/` と `/connector/v1/` の知らないpathはWeb版のHTMLでなくJSONの404 `not_found` を返す。`POST /auth/logout`・`POST /auth/link` を明記。tokensの `setup_command` は `npx -y approval-box@latest setup --server <URL> --token <token>`。`/devices` は登録・解除だけで、通知の送信はまだ。
- v0.1 2026-10-01 起案。
- v0.9 2026-10-01 クオの裁定: 接続テストを課金後もいつでも使えるようにした。check に tested_at、verified は一度trueになれば戻らない。
- v0.8 2026-10-01 クオの裁定: セットアップ確認を追加。/me に setup、`setup_not_verified`、イベント `setup.updated`。/onboarding/test は廃止。
- v0.7 2026-10-01 user_id はUUID。通知の表示文 title をサーバーが組み立て、APNs・FCMの形を確定（FCMはデータメッセージのみ）。
- v0.6 2026-10-01 クオの裁定: Web版はStripe。Android・WebのログインにGoogleを追加。課金の検証窓口（App Store・Google Play・Stripe）を確定。
- v0.5 2026-10-01 ペアリング（端末を追加）を追加。/connections に端末単位の項目と削除を追加。アプリは公式サーバー専用と明記。
- v0.4 2026-10-01 クオの裁定で、AIが自分の申請を一覧・修正・取り下げできるようにした。Decision に history・cancel_reason・distinct_reason を追加。answer の version を必須に。通知に change を追加。
- v0.3 2026-10-01 設定の「データ削除」を、DELETE /me（アカウント削除）とは別の操作として確定。既決だけを消す。保存日数の設定を追加。
- v0.2 2026-10-01 ベルの問い合わせを受けて、Android、エラー、並び順、冪等キー、version、更新の知らせ、添付なし、差戻しの扱いを確定。

## アプリ診断（2026-10-04）

`POST /v1/diagnostics` はアプリのBearer sessionで診断イベントを受け取ります。未ログイン時は端末内outboxへ保存し、ログイン後に送ります。項目・列挙・重複排除・上限・MetricKit・BugHub管理APIの契約は [diagnostics.md](diagnostics.md) と `packages/server/src/diagnostics.ts` を参照してください。初回も同一イベントの再送も202で受領を返します。診断POSTの失敗は診断として再送信しません。

## 申請画像（v0.27）

AIが撮影・作成した画像を申請本文に添え、人が画像を見て通常の回答を出せる。利用者の回答添付とは分離する。Decision（利用者GET/list、AI create/get/amend）に `request_attachments: Attachment[]` を追加する。AIの要約一覧には含めない。未添付は空配列、旧サーバー互換のためアプリ側は欠落も空として扱う。Attachmentは既存の `id,name,content_type,kind,size,sha256,created_at`。kindはimageのみ。

原本は既存 `GET /v1/decisions/:id/attachments/:aid` を共用し利用者Bearerを必須とする。他accountは404。AIは自接続の `GET /connector/v1/decisions/:id/attachments/:aid` でも取得できる。公開URLは作らない。アプリ/Webはsize・sha256を照合して本文下に『AIの添付画像』、縮小画像/ファイル名を表示しタップで原本拡大。取得失敗時は画像欄に明示して再読込できる。回答添付は `answer.attachments` と従来draft APIのまま。

### AIによるアップロードと確定

`POST /connector/v1/request-images?name=<URL encoded name>` は接続Bearer、画像Content-Type、raw binary body。返却はAttachment。JPEG/PNG/GIF/WebP/HEIC/HEIFの既存signature検査、単体20MiBまで。認証・利用権限・account上限1GiBは既存回答添付と共用。接続/中身SHA256/clean nameが同じ未結合uploadは同じIDを返す。下書きは接続専用で、申請/通知/利用者一覧には出ない。未結合24時間で削除する。

create `POST /connector/v1/decisions` に任意 `request_attachment_ids: string[]`（最大10件、重複不可、合計50MiB）。全IDが自接続の画像下書きでなければ拒否。既存check_token往復を維持する。申請のinsertと全画像の結合を同じDB取引で確定し、その後だけdecision.createdを出す。upload途中や1件でも不正な時は申請も通知も出ない。応答を失った時は既存list_my_decisionsで作成結果を照合し、未結合uploadだけを新しい申請へ使う。

amend `changes.request_attachment_ids` は省略なら保持、`[]`なら全削除、配列なら全置換。自接続uploadと同じ申請の既存request画像IDを混在できる。他申請・他接続・回答添付IDは不可。version競合時は全件そのまま、成功時だけversion更新/履歴fieldsにrequest_attachment_ids/decision.updated通知。旧画像原本はGCで削除する。古いversionへの回答は既存409で防ぐ。

cancelは画像も保持して取消理由とともに閲覧可能。回答時はrequest画像をanswerへ移さず保持する。既決削除/retention/account削除はDB cascadeと原本GCで両種類を削除する。接続を解除すると未結合uploadは削除するが、既存申請の画像は保持する。

### MCP

ローカルstdio `request_decision.image_paths?: string[]` は端末の画像ファイルパス（最大10件）。コネクタがローカル検査/バイナリupload後にrequest_attachment_idsへ変換し、confirmation往復を行う。`amend_decision.changes.image_paths` は全置換、空配列で削除。ローカルpathはサーバー/人へ保存しない。ID指定 `request_attachment_ids` も使えるが同じ呼出しでpathとIDを混在させない。

remote HTTP MCPはローカルファイルを読めないため `upload_request_image(name,content_type,data_base64)` を追加する。返却attachment.idを `request_decision.request_attachment_ids` または `amend_decision.changes.request_attachment_ids` へ渡す。base64は厳密に検査してデコード20MiBまで。1画像ずつuploadし、全画像が揃ったら申請する。`get_attachment` はrequest/answer画像の原本に共用する。
