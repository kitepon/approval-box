// リモートMCP（Streamable HTTP、状態を持たない）。端末にコネクタを入れられないAI（GrokBotなど）が、URLとBearer 1本で使う口。
// Bearer は OAuth 2.1 の access token（oauth.ts）。OAuth 以前に作った接続だけは接続トークンも通る。申請はその接続のものになる。
// 答えは、call-bridge の届け先に指定した接続ならサーバーが通話で届ける（callbridge.ts）。それ以外は get_decision で取る。
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Context } from "hono";
import { z, ZodError } from "zod";
import type { Accounts } from "./accounts.ts";
import { type Attachments, MAX_FILE_BYTES, formatBytes } from "./attachments.ts";
import { type Connection, Decisions, SERVER_HARNESS, SPEAK_BY_TITLE, amendSchema, createSchema } from "./decisions.ts";
import { ApiError } from "./errors.ts";
import type { OAuth } from "./oauth.ts";

export type RemoteMcpOptions = {
  /** 答えを call-bridge の通話で届ける接続のid。この接続の申請には、申請したメンバーのIDが要る。 */
  callBridgeConnections?: ReadonlySet<string>;
  /** 答えの添付を get_attachment で返すための置き場。 */
  attachments?: Attachments;
};

const QUESTION_STYLE = "申請文は unai（https://github.com/kitepon/unai）の方針で推敲する。各AIの人格・口調と、承認の対象・範囲・費用・危険・期限・未確認事項を保つ。件名は何を決めてほしいかを一文で書く。背景は判断に必要な理由と影響を先に書き、作業履歴や内部IDの羅列を避ける。誰が何をするかを明確にし、専門用語は説明を添え、曖昧な比喩・重複・不要な前置きを除く。選択肢は選んだ後に何が起きるか分かる短い文にする。意味や条件を変えず、必要な情報は省かない。";

const INSTRUCTIONS = [
  QUESTION_STYLE,
  "Approval Boxは、利用者（人間）の判断・承認・操作が要る時に使う。URLを開いての承認や、利用者の手で行う作業を頼む時も含む。その時は request_decision でも申請する。利用者が申請に気づきやすいので、強く推奨する。答えは利用者がスマホやWebで出す。",
  "request_decision を呼ぶと、申請はすぐには受け付けられず、自分の申請の一覧と check_token が返る。一覧を見て、内容が変わった申請は amend_decision、要らなくなった申請は cancel_decision で先に済ませる。答えが出ていれば、その答えに従う。問題が無ければ、同じ申請に check_token を付けて出し直すと受け付けられる。",
  "答えが自分の会話へ届く設定なら、申請したあと答えを待って何度も呼ばない。届かない設定なら、利用者に「答えたら知らせてほしい」と伝え、知らされた時に get_decision で答えを取る。",
  "利用者へ申請の話をする時は、件名で伝える。アプリには件名・申請者・作業名が出て、申請のID（K-…）は出ない。IDは道具を呼ぶ時に使う。",
].join("\n");

const optionSchema = { type: "object", properties: { id: { type: "string" }, label: { type: "string" } }, required: ["id", "label"], additionalProperties: false };

function tools(callBridge: boolean) {
  const requester = {
    ...(callBridge ? { requester_id: { type: "string", description: "申請するあなた自身のID（電話帳のid）。答えはこのIDのあなたへ通話で届く" } } : {}),
    requester_name: {
      type: "string",
      description: callBridge
        ? "申請するあなた自身の名前（電話帳の名前）。利用者はこれで、誰からの申請かを見分ける"
        : "申請するあなた自身の名前（60字まで）。Botや担当としての名前を持つなら、その名前を書く。利用者はこれで、誰からの申請かを見分ける。名前を持たないAIは空文字にする（今までどおり、AIの種類と作業名で出る）",
    },
  };
  return [
    {
      name: "list_my_decisions",
      description: "この接続から出した申請の一覧（未決・保留と、直近24時間に答えが出た・取り下げた申請）と、request_decision に付ける check_token（1回だけ使える）を返す。申請の前に必ず呼ぶ。",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "request_decision",
      description: QUESTION_STYLE + "\n利用者に判断・承認・操作を申請する。check_token なしの1回目は受け付けず、自分の申請の一覧と check_token を返す。list_my_decisions が返した check_token を付ければ、1回で受け付ける。直す・取り下げる申請が無いか確かめ、要れば amend_decision・cancel_decision を済ませてから、check_token を付けて同じ申請を出し直す。"
        + (callBridge ? "答えは requester_id のあなたへ、Approval Boxからの通話で自動で届く。待って何度も呼ばない。" : ""),
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: "件名（120字まで）。何を決めてほしいか一行で" },
          context: { type: "string", description: "判断に必要な理由・影響・未確認事項を先に。プレーンテキスト" },
          options: { type: "array", items: optionSchema, minItems: 2, maxItems: 6, description: "選択肢（2〜6）" },
          recommendation: { type: "string", description: "AIの推奨する選択肢のid" },
          urgency: { type: "string", enum: ["low", "normal", "high"] },
          deadline: { type: "string", description: "期限（ISO 8601）" },
          ...requester,
          session_label: { type: "string", description: "何の仕事の申請か（例: プロジェクト名 / 作業名）。利用者はこれで、どの仕事の申請かを見分ける" },
          distinct_reason: { type: "string", description: "同じ件名の未決があるのに別件として出す時だけ、その理由" },
          request_attachment_ids: { type: "array", items: { type: "string" }, maxItems: 10, description: "upload_request_imageの返却ID。全画像が揃ってから申請する" },
          check_token: { type: "string", description: "1回目の request_decision、または list_my_decisions で返った確認の札（1回だけ使える）" },
        },
        required: ["title", "context", "options", "requester_name", "session_label", ...(callBridge ? ["requester_id"] : [])],
        additionalProperties: false,
      },
    },
    {
      name: "amend_decision",
      description: "未決・保留の自分の申請を直す。note に何をなぜ直したかを書く。version は list_my_decisions の値。",
      inputSchema: {
        type: "object",
        properties: {
          decision_id: { type: "string" }, version: { type: "integer" }, note: { type: "string" },
          changes: {
            type: "object",
            properties: {
              request_attachment_ids: { type: "array", items: { type: "string" }, maxItems: 10 },
              title: { type: "string" }, context: { type: "string" }, options: { type: "array", items: optionSchema, minItems: 2, maxItems: 6 },
              recommendation: { type: ["string", "null"] }, urgency: { type: "string", enum: ["low", "normal", "high"] }, deadline: { type: ["string", "null"] },
            },
            additionalProperties: false,
          },
        },
        required: ["decision_id", "version", "note", "changes"],
        additionalProperties: false,
      },
    },
    {
      name: "cancel_decision",
      description: "未決・保留の自分の申請を取り下げる。reason に理由を書く。",
      inputSchema: { type: "object", properties: { decision_id: { type: "string" }, reason: { type: "string" } }, required: ["decision_id", "reason"], additionalProperties: false },
    },
    {
      name: "get_decision",
      description: "申請の今の状態と答えを見る。答えが届かなかった時や、利用者に「答えた」と言われた時に使う。",
      inputSchema: { type: "object", properties: { decision_id: { type: "string" } }, required: ["decision_id"], additionalProperties: false },
    },
    {
      name: "upload_request_image",
      description: "申請に添える画像を下書きとして上げる。申請/通知はまだ出ない。返却attachment.idをrequest_decision.request_attachment_idsへ渡す。画像単体20MiBまで。",
      inputSchema: { type: "object", properties: { name: { type: "string" }, content_type: { type: "string", enum: ["image/jpeg","image/png","image/gif","image/webp","image/heic","image/heif"] }, data_base64: { type: "string" } }, required: ["name","content_type","data_base64"], additionalProperties: false },
    },
    {
      name: "get_attachment",
      description: "申請画像または利用者の回答添付の中身を取る。attachment_id は答えの文か get_decision の answer.attachments にある。画像は画像として、書類はファイルとして返す。",
      inputSchema: { type: "object", properties: { decision_id: { type: "string" }, attachment_id: { type: "string" } }, required: ["decision_id", "attachment_id"], additionalProperties: false },
    },
  ];
}

/** モデルがそのまま見られる画像の形式。HEICなどはファイルとして渡す。 */
const VIEWABLE_IMAGES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
const TEXT_TYPES = ["text/plain", "text/markdown", "text/csv", "application/json"];

function describe(items: Awaited<ReturnType<Decisions["listMine"]>>): string {
  if (!items.length) return "この接続から出した申請はありません。";
  return items.map((d) => {
    return `- ${d.decision_id}「${d.content_removed ? "（中身は削除済み）" : d.title}」 status=${d.status} version=${d.version}${d.requester ? ` 申請者=${d.requester}` : ""} 作業=${d.session_label}${d.has_answer ? " 答えあり（get_decisionで確認）" : ""}`;
  }).join("\n");
}

function result(text: string, structured?: Record<string, unknown>, isError = false) {
  return { content: [{ type: "text" as const, text }], ...(structured ? { structuredContent: structured } : {}), ...(isError ? { isError: true } : {}) };
}

const requesterSchema = z.object({
  requester_id: z.string().trim().min(1).max(100),
  requester_name: z.string().trim().min(1).max(60),
});

function buildServer(conn: Connection, accounts: Accounts, decisions: Decisions, callBridge: boolean, attachments?: Attachments) {
  const server = new Server({ name: "approval-box", version: "remote" }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools(callBridge) }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    try {
      if (name === "list_my_decisions") {
        const items = await decisions.listMine(conn);
        const check_token = decisions.issueCheckToken(conn);
        return result(`${describe(items)}\n\n${JSON.stringify({ items, check_token })}`, { items, check_token });
      }
      if (name === "request_decision") {
        const { requester_id: _id, requester_name: _name, ...rest } = args;
        let route: { channel_id: string; harness: string } | undefined;
        // 名前は申請したAIの自己申告。表示の組み立て（call-bridge の「（申告）」を含む）は displayLabel が持つ。
        let requester = typeof _name === "string" && _name.trim() ? _name.trim() : undefined;
        if (callBridge) {
          const who = requesterSchema.parse(args);
          route = { channel_id: who.requester_id, harness: SERVER_HARNESS };
          requester = who.requester_name;
        }
        // call-bridge でない接続は、名前を持たないAIが空文字で出す。道具の一覧を古いまま持つ client が requester_name を送らなくても受け付ける。
        const input = createSchema.parse({ ...rest, ...(requester ? { requester } : {}), client: "other", ...(route ? { route } : {}) });
        accounts.assertCanUse(conn.user_id);
        try {
          const row = await decisions.create(conn, input, { via: "remote" });
          const decision = decisions.toAi(row);
          const tail = callBridge
            ? "答えは、利用者が答えた時にApproval Boxからの通話であなたへ届きます。待って呼び直さず、他の作業を続けてください。"
            : `答えが出たら get_decision で取ってください。利用者に「${row.resume_phrase}」と言われた時が目安です。`;
          return result(`申請しました: 「${decision.title}」（申請のID: ${decision.decision_id}）。${SPEAK_BY_TITLE}${tail}\n\n${JSON.stringify(decision)}`, decision);
        } catch (error) {
          if (error instanceof ApiError && error.code === "confirm_required") {
            // message が一覧と札を含む。textへ重ねず、structuredContent に同じ値を持つ。
            return result(error.message, { error: error.code, ...error.extra }, true);
          }
          if (error instanceof ApiError && error.code === "duplicate_suspected") {
            const existing = (error.extra.existing ?? []) as Awaited<ReturnType<Decisions["listMine"]>>;
            return result(`${error.message}\n既存の申請:\n${describe(existing)}`, { error: error.code, existing }, true);
          }
          throw error;
        }
      }
      if (name === "amend_decision") {
        const body = amendSchema.parse({ version: args.version, note: args.note, changes: args.changes });
        const decision = await decisions.amend(conn, String(args.decision_id), body);
        attachments?.gc();
        return result(`直しました: 「${decision.title}」（申請のID: ${decision.decision_id}） version=${decision.version}\n\n${JSON.stringify(decision)}`, decision);
      }
      if (name === "cancel_decision") {
        const reason = z.string().trim().min(1).max(500).parse(args.reason);
        const decision = await decisions.cancel(conn, String(args.decision_id), reason);
        return result(`取り下げました: 「${decision.title}」（申請のID: ${decision.decision_id}）\n\n${JSON.stringify(decision)}`, decision);
      }
      if (name === "get_decision") {
        const row = decisions.forConnection(conn, String(args.decision_id));
        // 答えを取ったら、自動の配送はもう要らない（二重に届けない）。
        if (row.status === "answered" && row.delivery === "waiting") decisions.markFetched(row);
        const decision = await decisions.aiRead(conn, row.id);
        const head = "message" in decision ? String(decision.message) : decision.answer_text ? String(decision.answer_text) : `${decision.decision_id}「${decision.title}」 status=${decision.status}（まだ答えはありません）`;
        return result(`${head}\n\n${JSON.stringify(decision)}`, decision);
      }
      if (name === "upload_request_image") {
        if (!attachments) throw new ApiError("not_found", "このサーバーでは添付を使えません。");
        const input = z.object({name:z.string().min(1).max(200),content_type:z.string().max(100),data_base64:z.string().min(4).max(Math.ceil(MAX_FILE_BYTES / 3) * 4)}).parse(args);
        if (input.data_base64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(input.data_base64)) throw new ApiError("validation_failed", "画像のbase64が正しくありません。");
        const data = Buffer.from(input.data_base64, "base64");
        if (data.toString("base64") !== input.data_base64) throw new ApiError("validation_failed", "画像のbase64が正しくありません。");
        accounts.assertCanUse(conn.user_id);
        const attachment = await attachments.uploadRequest(conn,{name:input.name,contentType:input.content_type,data});
        return result(`画像を下書きに保存しました。request_attachment_idsへ ${attachment.id} を渡してください。申請はまだ作っていません。`,{attachment});
      }
      if (name === "get_attachment") {
        const row = decisions.forConnection(conn, String(args.decision_id));
        if (!attachments) throw new ApiError("not_found", "このサーバーでは添付を使えません。");
        const { meta, data } = await attachments.readForAi(row.id, String(args.attachment_id));
        const head = { type: "text" as const, text: `${row.id} の添付: ${meta.name}（${meta.content_type}、${formatBytes(meta.size)}） attachment_id=${meta.id} sha256=${meta.sha256}` };
        const uri = `approval-box://decisions/${row.id}/attachments/${meta.id}`;
        const body = VIEWABLE_IMAGES.includes(meta.content_type)
          ? { type: "image" as const, data: data.toString("base64"), mimeType: meta.content_type }
          : TEXT_TYPES.includes(meta.content_type)
            ? { type: "resource" as const, resource: { uri, mimeType: meta.content_type, text: data.toString("utf8") } }
            : { type: "resource" as const, resource: { uri, mimeType: meta.content_type, blob: data.toString("base64") } };
        return { content: [head, body], structuredContent: { decision_id: row.id, attachment: meta } };
      }
      return result(`知らないツールです: ${name}`, undefined, true);
    } catch (error) {
      if (error instanceof ApiError) return result(`Approval Box: ${error.message}\n\n${JSON.stringify(error.body())}`, error.body() as Record<string, unknown>, true);
      if (error instanceof ZodError) {
        const issue = error.issues[0];
        const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
        return result(`Approval Box: 入力が正しくありません。${where}${issue?.message ?? ""}`, { error: "validation_failed" }, true);
      }
      throw error;
    }
  });
  return server;
}

/** POST /mcp（GET・DELETE は状態を持たないので 405）。 */
export function remoteMcpHandler(accounts: Accounts, decisions: Decisions, oauth: OAuth, options: RemoteMcpOptions = {}) {
  return async (c: Context) => {
    const header = c.req.header("authorization");
    const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
    const conn = token ? (await oauth.connectionByAccessToken(token)) ?? (await accounts.legacyMcpConnection(token)) : undefined;
    if (!conn) return c.json(new ApiError("unauthorized", "この接続は使えません。接続するアプリで、もう一度接続してください。").body(), 401, { "www-authenticate": oauth.challenge(!!token) });
    const server = buildServer(conn, accounts, decisions, options.callBridgeConnections?.has(conn.id) ?? false, options.attachments);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: 32 * 1024 * 1024 });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      void server.close();
    }
  };
}
