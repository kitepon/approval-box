import type { Locale } from "./locales.ts";
// クライアント別の登録手順（GET /v1/onboarding）。文面はアプリに焼き込まず、ここから配る。

export const SETUP_PHRASE = "Approval Boxのsetup_testを実行して";

type Step = { text: string; copy?: string };
type Guide = { client: string; title: string; steps: Step[] };
type Text = Record<"title" | "terminal" | "pair" | "pair_child" | "restart" | "phrase" | "answer" | "codex" | "cursor", string>;

const CLIENTS = [{ client: "claude-code", name: "Claude Code" }, { client: "codex", name: "Codex" }, { client: "cursor", name: "Cursor" }, { client: "grok", name: "Grok" }];

const TEXTS: Partial<Record<Locale, Text>> = {
  ja: {
    title: "{name}を登録する",
    terminal: "PCの端末で次の1行を実行します。PCにあるClaude Code・Codex・Cursor・Grokへまとめて登録します（Node.js 20以上が要ります）。",
    pair: "PCに出たQRコードかコードを、「接続」の「AIをつなぐ」で読み取るか入力します。画面の無いPCでは「画面のない端末を登録」で出る1行を使います。",
    pair_child: "PCに出たQRコードかコードを、同じアカウントの iPhone・iPad・Mac・Android の決裁箱アプリで「接続」の「AIをつなぐ」を開いて読み取るか入力します。",
    restart: "{name}を開き直して、こう言います。",
    phrase: "Approval Boxのsetup_testを実行して",
    answer: "届いたテストの申請に答えます。答えが{name}に届けば準備完了です。",
    codex: "作業中にも答えを割り込ませるには、開いているCodexをすべて閉じて開き直します。",
    cursor: "Cursorは、答えを受け取るコマンドの実行を一度だけ確かめてくることがあります。許可してください。",
  },
  en: {
    title: "Set up {name}",
    terminal: "Run this command in a terminal on your computer. It registers Approval Box with Claude Code, Codex, Cursor, and Grok (Node.js 20 or later required).",
    pair: "Scan the QR code or enter the code under Connect an AI on the Connections screen. On a headless computer, use the command from Register a device without a screen.",
    pair_child: "On your parent device (iPhone, iPad, Mac or Android) with the same account, open Connections, then Connect an AI, in the Approval Box app, and scan the QR code or enter the code shown on your computer.",
    restart: "Restart {name} and ask:",
    phrase: "Run Approval Box setup_test",
    answer: "Answer the test request. Setup is complete when your answer reaches {name}.",
    codex: "To receive answers while working, close all open Codex windows and reopen them.",
    cursor: "Cursor may ask once for permission to run the command that receives your answer. Allow it to continue.",
  },
  ko: {
      title: "{name} 설정", terminal: "PC의 터미널에서 다음 명령을 실행하세요. Claude Code·Codex·Cursor·Grok에 한 번에 등록됩니다(Node.js 20 이상 필요).",
      pair: "연결의 AI 연결하기에서 QR 코드를 스캔하거나 코드를 입력하세요. 화면이 없는 PC는 화면이 없는 기기 등록에서 제공하는 명령을 사용하세요.",
      restart: "{name}를 다시 시작한 뒤 다음과 같이 요청하세요.", phrase: "Approval Box의 setup_test를 실행해 줘",
      answer: "도착한 테스트 요청에 답변하세요. 답변이 {name}에 도착하면 설정이 완료됩니다.",
      codex: "작업 중에도 답변을 받으려면 열려 있는 Codex를 모두 닫고 다시 여세요.", cursor: "Cursor가 답변을 받는 명령의 실행 권한을 한 번 물어볼 수 있습니다. 허용해 주세요.",
    pair_child: "PC에 표시된 QR 코드나 코드를 같은 계정의 iPhone, iPad, Mac 또는 Android 결재함 앱에서 「연결」의 「AI 연결하기」를 열어 스캔하거나 입력하세요.",
  },
  "zh-Hans": {
      title: "设置{name}", terminal: "请在电脑终端中运行以下命令，一次性为Claude Code、Codex、Cursor和Grok注册Approval Box（需要Node.js 20或更高版本）。",
      pair: "请在“连接”的“连接 AI”中扫描二维码或输入配对码。无屏幕电脑请使用“注册无屏幕设备”提供的命令。",
      restart: "重启{name}后，对它说：", phrase: "运行Approval Box的setup_test", answer: "请答复收到的测试请求。答复送达{name}后即完成设置。",
      codex: "如需在工作时接收答复，请关闭所有已打开的Codex窗口并重新打开。", cursor: "Cursor可能会询问一次是否允许执行接收答复的命令，请允许。",
    pair_child: "请在使用同一账户的 iPhone、iPad、Mac 或 Android 决裁箱应用中打开“连接”的“连接 AI”，扫描电脑上显示的二维码或输入配对码。",
  },
  "zh-Hant": {
      title: "設定{name}", terminal: "請在電腦終端機中執行以下指令，一次為Claude Code、Codex、Cursor和Grok註冊Approval Box（需要Node.js 20或更新版本）。",
      pair: "請在「連線」的「連接 AI」中掃描QR碼或輸入配對碼。無螢幕電腦請使用「註冊無螢幕裝置」提供的指令。",
      restart: "重新啟動{name}後，對它說：", phrase: "執行Approval Box的setup_test", answer: "請答覆收到的測試請求。答覆送達{name}後即完成設定。",
      codex: "如需在工作時接收答覆，請關閉所有已開啟的Codex視窗並重新開啟。", cursor: "Cursor可能會詢問一次是否允許執行接收答覆的指令，請允許。",
    pair_child: "請在使用同一帳戶的 iPhone、iPad、Mac 或 Android 決裁箱 App 中開啟「連線」的「連接 AI」，掃描電腦上顯示的 QR 碼或輸入配對碼。",
  },
};
export function addOnboardingText(locale: Locale, text: Text) { TEXTS[locale] = text; }

/** A child device cannot approve a connection, so its guide points at the parent app instead. */
export function onboarding(publicUrl: string, locale: Locale = "ja", child = false): Guide[] {
  const command = `npx -y approval-box@latest setup --server ${publicUrl}`;
  const text = TEXTS[locale] ?? TEXTS.ja!;
  return CLIENTS.map(({ client, name }) => {
    const fill = (value: string) => value.replaceAll("{name}", name);
    const note = client === "codex" ? ` ${text.codex}` : client === "cursor" ? ` ${text.cursor}` : "";
    return { client, title: fill(text.title), steps: [
      { text: text.terminal, copy: command },
      { text: child ? text.pair_child : text.pair },
      { text: fill(text.restart), copy: text.phrase },
      { text: fill(text.answer) + note },
    ] };
  });
}
