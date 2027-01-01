import type { Provider } from "../../shared/types";
import { stripAnsi } from "../core/security";
import { phrase, type LocalizedText } from "../../shared/i18n";

// CLI가 대화를 시작하기 전에 사용자의 답을 기다리는 화면의 종류(#258).
export type StartupBlocker = "login" | "terms" | "setup";

interface StartupScreens { screens: Array<{ kind: StartupBlocker; title: RegExp }>; footer: RegExp }

// 설치된 CLI를 빈 HOME에서 켜 본 화면과 실행 파일의 문구에서 뽑았다(Claude 2.1.358, Codex 0.180.0, Grok 1.0.116, agy 1.6.5).
// 로그인한 뒤에만 나오는 화면은 실행 파일의 문구로만 확인했다: Claude 약관 변경·터미널 설정, Codex 로그인 완료·훅·새 모델 안내,
// Grok 데이터 안내, agy 요금제·계정 확인·색 고르기·약관.
const STARTUP_SCREENS: Record<Provider, StartupScreens> = {
  claude: {
    screens: [
      { kind: "login", title: /^(?:Select login method:|Using 3rd-party platforms$|Browser didn't open\? Use the URL below to sign in|Paste code here if prompted)/ },
      { kind: "terms", title: /^Updates to Consumer Terms and Policies/ },
      { kind: "setup", title: /^(?:Choose the text style that looks best|Detected a custom API key in your environment|1\. Claude can make mistakes\.|Use Claude Code's terminal setup\?)/ },
    ],
    footer: /^(?:(?:press )?enter to |[↑↓].*\benter to |esc to (?!interrupt)|(?:❯ )?\d+\. |Foundry: |>$)/i,
  },
  codex: {
    screens: [
      { kind: "login", title: /^(?:Choose how you want to use Codex|Sign in another way$|Finish signing in via your browser|Preparing device code login|Paste or type your API key|If the link doesn't open automatically)/ },
      { kind: "setup", title: /^(?:(?:\S )?Signed in with your ChatGPT account|(?:[›>] )?(?:\d+\. )?Try new model\b)/ },
    ],
    footer: /^press \S+ to /i,
  },
  grok: {
    screens: [
      { kind: "login", title: /^(?:Approve in your browser|A browser window will open for authentication|Sign in (?:to Grok|with )|Opening your browser to sign in|Paste your token here)/ },
      { kind: "terms", title: /Opt-in to allow \S+ to retain coding data/ },
    ],
    footer: /ctrl\+q\s+quit$|^Waiting for approval|\benter\b/i,
  },
  antigravity: {
    screens: [
      { kind: "login", title: /^(?:Welcome .*\bYou are$|Welcome .*You are currently not signed in|(?:> )?1\. Continue with Google$|Your browser should open automatically|If you aren't automatically redirected|Workforce Identity Federation URL|Verify your account to continue using|Google Workspace(?:, Gemini Teams, and| and) Gemini)/ },
      { kind: "terms", title: /^Terms of Service & Data Use/ },
      { kind: "setup", title: /^Choose your color scheme:/ },
    ],
    footer: /\b(?:Navigate|Select|Confirm|Toggle|Continue|Retry|Sign in with SSO)\b/i,
  },
};

// 제목 아래에 이 줄이 있으면 제목은 지나간 대화다. 입력창과 승인 창은 화면 왼쪽 끝에서 시작하는 가로줄이나 세로 막대, 정해진 제목으로 시작한다.
const CONVERSATION_PATTERN = /^(?:[─━]{8}|\s*[╭┌][─━]{8}|\s*┃|\s*(?:Would you like to|Do you want to approve|Do you trust the contents|Trust this folder\?|Update available|Requesting permission for:|Question \d+\/\d+:))/m;

// 첫 실행 화면이 지금 떠 있으면 종류를 돌려준다. 제목이 줄의 처음에 있고, 화면이 그 창의 안내로 끝나고, 제목 아래에 입력창이나 승인 창이 없어야 한다.
export function readStartupBlocker(provider: Provider, output: string): StartupBlocker | null {
  const lines = stripAnsi(output).replace(/\s+$/, "").split("\n").slice(-60);
  const { screens, footer } = STARTUP_SCREENS[provider];
  const ending = lines.map((line) => line.trim()).filter(Boolean).slice(-3);
  if (!ending.some((line) => footer.test(line))) return null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const screen = screens.find(({ title }) => title.test(lines[index].trim()));
    if (screen) return CONVERSATION_PATTERN.test(lines.slice(index + 1).join("\n")) ? null : screen.kind;
  }
  return null;
}

// 메시지를 보내지 못한 이유와 할 일을 알려 준다. 약관 동의와 설정은 사용자가 정할 일이라 대신 고르지 않는다.
export function startupBlockerMessage(label: string, kind: StartupBlocker): LocalizedText {
  if (kind === "login") return phrase("{name}에 로그인해야 해서 메시지를 보내지 않았습니다. 설정의 'CLI 계정·인증'이나 터미널 탭에서 로그인한 뒤 다시 보내주세요.", { name: label });
  if (kind === "terms") return phrase("{name}의 약관 동의가 필요해 메시지를 보내지 않았습니다. 터미널 탭에서 내용을 읽고 정한 뒤 다시 보내주세요.", { name: label });
  return phrase("{name}의 첫 설정이 끝나지 않아 메시지를 보내지 않았습니다. 터미널 탭에서 설정을 마친 뒤 다시 보내주세요.", { name: label });
}
