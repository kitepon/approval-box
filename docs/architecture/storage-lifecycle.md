# 保存と実行環境の機能・データフロー

実装前の設計。全体は[機能図](README.md)。現用501c880のdaemon-launchと全caller/testを確認してから、本書のログwriter変更を実装する。

## 常駐診断ログの所有窓口

ensureDaemon→launchDaemon→POSIX detached node、またはwindowsDaemonLaunchScript→pwsh/CIM→node。両者は共通daemonBootstrapで環境とprocess.argvを整え、CLIをimportする前からstderr.writeを同じbounded writerへ接続する。環境の転送範囲は従来どおり。配送journal・端末添付・設定・版runtimeには触れない。

writerはstate/daemon.log一個に直近最大1MiBを保存する。各呼出しでfileを開き、既存末尾を最大で「上限−新chunk長」だけ読み、新chunkも上限で切り、位置0へ書き戻し上限以下へtruncateしてcloseする。常駐にappend fdを渡さず、rename後の旧inodeへの増加を作らない。単一の長期稼働中もwriteごとに適用する。readerは利用者/doctor用の診断読取で、配送再送の判定には使わない。

単一writerでは時系列の末尾を保持する。同時起動時の診断の完全な順序/全行保存は保証しないが、位置指定の書込みとtruncateは各々1MiB以下とし、並行時にもfileの上限を超えない。世代やscratchを増やさない。途中強制終了でlogが部分書込みでも次writeで上限を適用する。既存の巨大logも全量をメモリへ読まない。

fileのopen/read/write/truncate失敗は元stderrへの短いbest effort通知にし、daemon本体へthrowしない。callbackを完了させ、log失敗が配送journalやdelivered/failed/unknownを変えない。import失敗も同writerで記録しexit1。node自体が起動できない場合の親errorは、同logに上限以下の失敗一件を記録し、従来のstderr通知を維持する。

## Sealed content and decided requests (e02, 2026-11-28)

Design: `encrypted-store-20261128.md (private record, outside this repository)` (Owner ruling 2026-11-28). Library: login-billing contract 1.64 section 12.10 "Data sets without teams", provided by the `login-billing-029` development pin.

### Function diagram
| Function | Part | Input -> output | Failure / exit |
| --- | --- | --- | --- |
| window | server seal.ts vaultFromEnv/vaultOf | AUTH_MODULE_SOCKET (the same socket the s01a signers use; ops wrap/unwrap) -> brokerWindow (grant `approvalbox-data`, 10 s limit per module call); else ABX_DATA_KEY(_FILE) (base64, 32 bytes) -> keyWindow | none configured -> Vault not ready: create, answer, upload refuse with 503 `store_unavailable` (nothing is stored in plaintext); start-up logs `content_store_unavailable` |
| data key | seal.ts Vault (createDataSets) | set = the account id (users.id) at first seal -> DK_n wrapped by the window in `data_sets` (`dset:<set>`, JSON, one transaction per write); an unwrapped key is used for at most 600 s after load; zeroed at the set's next use after that, or at rotate / retire / delete / restart | window down -> cached keys keep working until they expire, then 503 for that call (a withdrawn module grant takes effect up to 600 s later); a broken record -> 500, logged as its code only |
| seal / open | decisions.ts, attachments.ts, accounts.ts, http.ts idempotent | plaintext -> lbd1 (AES-256-GCM) with context `<decision id>\|<column>` (`title`, `context`, `options`, `recommendation`, `answer`, `delivery_text`, `cancel_reason`, `distinct_reason`, `session_label`, `requester`, `requester_bot_id`, non-test `client`, non-operational `delivery_detail`), `<decision id>\|note`, `<attachment id>\|name`, `<attachment id>\|file`, `idempotency\|<key>`, `conn\|<id>\|<col>` (`label`, `os`, `clients`), `sess\|<token_hash>\|label`; opened in memory for one response | every write reseals the whole row under the set's current key |
| device ack | http.ts POST /v1/decisions/{id}/stored -> Decisions.stored | signed request (keyhole = device id), decided request -> decision_stored row | idempotent; open request 409; not signed (pass, BellTeam session) 403 forbidden |
| AI has the result | Decisions.markFetched/reportDelivery/aiRead/cancel/assertOpen | delivered, fetched, AI read of a decided request (`GET /connector/v1/decisions/{id}` without `purpose=wake`), AI cancel -> decisions.ai_seen_at (`?purpose=wake` uses `Decisions.aiView` so the daemon's pre-wake check does not count as an AI read) | - |
| purge sweep (every minute) | Decisions.sweepContent, then Attachments.gc | (a) ai_seen_at and every keyhole of the account acked, or (b) purge_by (decided + 7 days) -> content columns and sealed metadata (`session_label`, `requester`, `requester_bot_id`, `client`, `route`, `delivery_detail`) cleared, `history` rows, finished `bridge_deliveries` rows, attachments rows and files, acks and the request's idempotency answers deleted; revoked connections with no undecided request deleted (with `setup_checks`/`request_checks`); minimal tombstone kept (id, status, delivery and timestamps, no content); `decision.updated` with `change: content_removed` and `delivery` (d01) | a failure leaves the rest to the next minute |
| tombstone | Decisions.sweepContent | purged_at + 30 days -> row deleted, no event (devices delete their history on `decision.deleted`, and keep it until `retention_days`; only `deleteClosed` and `purgeExpired` send it) | - |
| key sweep (hourly) | Vault.sweep | DK older than 30 days -> rotated; records still under an older DK (DB headers and attachment files) -> resealed under the current one (a row changed meanwhile is left: its write resealed it); an old DK no record uses -> retired; sets with no account and no row -> deleted | resumable |
| account deletion | Accounts.deleteUser | after commit: the account's set and the sets its rows were sealed under, when no row references them -> deleteSet | the hourly sweep catches the rest |
| migration | seal.ts sealExisting at start (main.ts, before serving; retried every minute on failure) | content_state plain rows, plain attachment files and names, idempotency answers -> sealed in place, batches of 50, one transaction each; then vacuum and WAL truncate | a row is replaced only while unchanged, so it is plain or sealed, never neither; a sealed file under a plain row is recognized by opening it |

### Data flow
AI -> connector or remote MCP -> Decisions.create (seal) -> SQLite (blobs) -> push and SSE (ids only; the APNs/FCM title is opened in memory as before) -> device GET /v1/decisions/{id} (open) -> TLS -> device. Answer: device -> POST answer -> seal answer and delivery text -> connector or call-bridge delivery (open) -> AI. Decided: devices store it in their history with its files (the Web, a child device since w01: IndexedDB `approval-box-history` of its origin, the request and answer attachments as Blobs, web history.ts, pruned to the account's retention_days; cleared at sign-out; a copy and its files go on the SSE `decision.deleted`; its back-fill, file fetches and acks are paced at 2 a second, newest first, resumed on the next load, and a 429 pauses them until Retry-After) -> POST stored (only once every file is saved) -> purge sweep deletes the content; a later GET answers the tombstone (`content_removed: true`), and the device shows its own copy and files; the tombstone and the content_removed event carry the delivery state (d01), which the device writes into its copy.

### Content state of a request on the server
`plain` (rows from before e02, until sealExisting) -> `sealed` (open, held, decided waiting for the AI and the acks) -> `purged` (tombstone: id, state, delivery, timestamps; no title, context, options, answer, notes, attachments, session_label, requester, client, route, delivery_detail, history or finished bridge_deliveries) -> gone (30 days after the purge). decided -> purged also at purge_by (7 days). Already-decided rows at the migration get purge_by = migration + 7 days.

### Schema 19 / 22
decisions: content_state, sealed_set, decided_at, purge_by, ai_seen_at, purged_at (norm_title is always empty; the duplicate check compares opened titles). attachments, request_uploads, idempotency, connections, sessions: sealed_set. New tables data_sets (the library's DataSetStore) and decision_stored (decision_id, device, at). A row keeps its sealed_set when it moves between entries, so it stays readable.

### What stays in plaintext
Only metadata the server computes on: ids, status, urgency, deadline, timestamps, delivery state, operational `delivery_detail` (`sending` / `retry_at:...`), `client` on `test = 1` setup-test rows, `route` (while open or awaiting delivery; cleared at purge), and `setup_checks` codes. `diagnostic_receipts` are pruned after 120 days (matching `diagnostic_groups`), and `events` after 24 hours. The decided content and metadata leave the server on purge; open and held content stays sealed until decided or cancelled (no expiry).

## 生成・保存・複製と回収

### 設定とjournalの一時ファイル（0.1.30の実装前設計）

foxの標準setupで、通常fileの.claude.jsonへのrenameがEPERMとなり、writeJsonFileの専有.pid.tmpが残った。targetはArchive/readOnly=falseだが、Claudeだけの限定再試行も拒否された。OS側の原因は未特定で、保護変更やin-place上書きで迂回しない。config.ts writeJsonFileはharness設定・接続config・MCP親表・daemon lock/journalの共通writer。JSON→同directoryの.pid.tmp→rename確定、readerは各正規fileである。

0.1.29の共通writer一律回収を狭める。一度だけ受け取るconnection tokenと、結果不明のjournal/親表の唯一の新状態は復旧に必要なので、writeJsonFileの既定は従来のtemp保全へ戻す。harness.tsのsetMcpJson・setCursorPermissions・setCursorContextだけが、旧正規設定と登録入力から再生成できる設定としてdiscardTemporaryOnErrorを明示する。

この三callerでwriteまたはrenameが例外で終わった場合に、自分のその一時fileだけを回収し、元の例外をそのまま呼出元へ返す。回収自体が失敗した場合は短い診断を残し、元の保存失敗を隠さない。他PIDのtemp・正規file・唯一のjournalを消さず、書込みの再試行や配送の再送を追加しない。SIGKILL等でcatchが走らない場合は残るため、結果不明の古いtempを一括GCせず個別の保全確認を要する。

一時ファイル回収はlogのbest effort動作と異なり、正規状態の保存失敗を成功へ変えない。通常成功の一個の正規file、再生成設定のrename失敗時の旧対象保持/元エラー/専有temp0、既定の資格・不明状態のtemp保全を直接試験する。

| 入口/生成元 | 保存・reader | 正常終了 | 異常/不明と次入口 |
| --- | --- | --- | --- |
| npm build/connector esbuild | server dist、Web dist、bundle chunks/ライセンス | Web/esbuildは既出力を置換。source/lockを原本として保持 | 完了前の配布を成功扱いしない。次buildが同出力を置換 |
| cli.installRuntime/setup | home/runtime/version、harness設定の絶対path、動作中旧MCP/daemon | 同版を置換、設定backupOnceは一個 | 旧会話の参照が残るので旧runtime一括GCをしない。認証はcacheとして消さない |
| server Attachments/Decisions | SQLite＋添付原本、Web/native/AI。中身は封をして保存（下の「Sealed content」） | 決まった申請の中身はAIと全端末へ届いたら、遅くとも7日で消し、印（tombstone）は30日。closed保持期間、下書き24h、part1h、孤立原本GC。SQLiteは `secure_delete = on` で開き、消した行を空きページに残さない。起動時に空きページがあれば一度 `vacuum` とWALの切り詰め（2026-11-21、ミランダ f02s） | DB参照ある原本を削除せず、強制終了のpartは次通常hourly GC |
| server secret_handoffs (v0.56) | SQLite `secret_handoffs(decision_id, ciphertext, expires_at)`。`seal`（context `"secret\|<decision_id>"`）で封緘。平文は `decisions`・履歴・冪等キャッシュ・SSE・プッシュ通知・ログ・`/me/export` に一切保存しない | 作成元の `POST /v1/decisions/{id}/secret/take`（または `/connector/v1/…/secret/take`）が1トランザクションで `SELECT`＋`DELETE`（`secure_delete = on`）し1回だけ返却。未取得でも TTL 5分で失効し、lazy 検査＋hourly prune で自己消滅 | 2回目以降・期限切れは `410 gone`。取得失敗時も平文を他表へ退避せず、利用者が再送信して復帰する |
| daemon saveAttachment | home/attachments、回答に書いたpathとget_attachment | hash一致を再利用、30日超はpruneAttachments | 保存失敗も本文配送は継続、get_attachmentを案内。唯一の資料は利用者が別保存 |
| server main cleanup/停止 | DB event/pairing/診断/決裁/添付、Web/API | hourly prune、SIGTERM/INTでabort→HTTP close→DB close | WAL/DBを容量理由で除去しない。利用者のpending/heldは保持 |
| 通常配備normal_entry | expectedrun/manifest/prepared-source.tar、complete/bundle/outbox、監査/復旧reader | commit＋policy＋変換recipe＋hashに結んだ耐久原本 | resultだけでoutbox終端としない。unknown/唯一archiveを保持し自動再配備しない |
| SSH payload/remote-change | /tmpの専有payload、src/src.old、製品image | EXIT trap回収。現用＋直前2imageを通常受入後に保持 | shell終了とremote実終端を区別。未確認payloadは使用者確認後のみ回収 |
| up.sh backup | 更新中だけ手元の `backup-staging/data-<stamp>` に一時控えを取り、新版の応答確認（`GET /v1/auth/config`）後に即時削除（オーナー決裁 privacy/d12-ab-nas-copy、2026-12-06、案A） | 新版の応答確認後に一時控えを削除し、NASにも手元にも常設の控えは残さない | 応答確認に失敗した時だけ復旧用に手元の一時控えを残し、自動復元はしない |
| 専有検証scratch | 署名archive/source/lock→展開tree・依存/cache→結果原本 | worker終端・未参照・必要証拠確定後、生成物だけ回収 | active/未完/ignored固有物/refを守る。旧実験は再開せず次入口で同じ終了条件を適用 |

当席専用の配備・保持helperの正本は `storage-lifecycle-20261106.md (private record, outside this repository)` とそこから辿る既配備手順。製品repoへ別コピーを作らない。
