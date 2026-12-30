import { phrase } from "../../shared/i18n";
import type { Provider } from "../../shared/types";

// 자동완성에 보여줄 내장 명령. 인자를 받는 명령은 args를 true로 둬 고르면 뒤에 빈칸을 붙인다.
export interface BuiltinCommand { provider: Provider; source: string; name: string; description: string; args?: boolean }

type Row = [name: string, description: string, args?: true];

// 실제 CLI의 `/` 자동완성에서 확인한 명령(2026-12-22, Codex 0.179.0 · Claude Code 2.1.355 · Antigravity 1.6.2).
// Grok은 로그인이 풀려 있어 설치본에 든 공식 문서(04-slash-commands.md)를 기준으로 했다(#107).
const CLAUDE: Row[] = [
  ["autocompact", phrase("문맥이 얼마나 찼을 때 자동으로 요약할지 정합니다."), true],
  ["bug", phrase("버그를 신고하거나 세션을 공유합니다.")],
  ["changelog", phrase("릴리스 노트를 봅니다. Alias: /release-notes")],
  ["import", phrase("다른 AI 코딩 에이전트의 설정을 가져옵니다.")],
  ["list-agents", phrase("메시지를 보낼 수 있는 서브에이전트와 다른 Claude 세션을 봅니다.")],
  ["output-style", phrase("출력 스타일을 보거나 바꿉니다."), true],
  ["rate-limit-options", phrase("사용량 한도와 업그레이드 선택지를 봅니다.")],
  ["restart", phrase("세션을 유지한 채 Claude Code를 다시 시작합니다.")],
  ["skill-doctor", phrase("쓰지 않으면서 문맥을 차지하는 스킬을 찾습니다.")],
  ["subtask", phrase("현재 문맥을 그대로 가진 서브에이전트에 일을 맡깁니다."), true],
];
const CODEX: Row[] = [
  ["goal", phrase("오래 걸리는 작업용 지속 모드입니다. /goal 할 일로 보내면 모드를 켜고 시작하며, 이 채팅에서 계속 유지되고 사용량을 더 씁니다. /model에서 강도를 바꾸면 꺼집니다."), true],
  ["persistent", phrase("/goal과 같은 지속 모드를 켭니다(지원하는 모델만).")],
  ["agents", phrase("에이전트 관리 화면을 엽니다.")],
  ["cd", phrase("작업 폴더를 바꿉니다."), true],
  ["config", phrase("Codex 설정을 바꿉니다.")],
  ["daemon", phrase("로컬 백그라운드 서버를 관리합니다.")],
  ["daybreak", phrase("Daybreak(보안 작업용 확장 권한) 안내를 엽니다.")],
  ["export", phrase("대화를 Markdown으로 내보냅니다.")],
  ["presets", phrase("저장한 프롬프트와 명령을 실행하거나 저장합니다.")],
  ["pwd", phrase("현재 작업 폴더를 보여줍니다.")],
  ["rc", phrase("로컬 백그라운드 서버의 원격 제어를 관리합니다.")],
  ["recap", phrase("지금까지의 대화를 요약합니다.")],
  ["tui", phrase("다음 실행 때 쓸 화면 모드를 고릅니다.")],
  ["voice", phrase("음성 입력을 시작하거나 멈춥니다.")],
  ["warnings", phrase("보관된 경고와 진단 내용을 봅니다.")],
  ["worktree", phrase("새 worktree에서 대화를 시작하거나 이어갑니다.")],
];
const ANTIGRAVITY: Row[] = [
  ["add-dir", phrase("작업공간에 폴더를 추가합니다."), true],
  ["agents", phrase("서브에이전트와 사용자 정의 에이전트를 봅니다.")],
  ["artifact", phrase("산출물을 보고 검토합니다.")],
  ["boost", phrase("복잡한 작업에 Boost 다중 에이전트를 씁니다."), true],
  ["browser", phrase("웹 작업용 브라우저 에이전트를 부릅니다."), true],
  ["btw", phrase("진행 중인 작업을 멈추지 않고 곁가지 질문을 합니다."), true],
  ["changelog", phrase("릴리스 노트와 변경 내용을 봅니다.")],
  ["clear", phrase("대화를 비우고 새로 시작합니다.")],
  ["compact", phrase("대화를 요약해 문맥 공간을 확보합니다.")],
  ["config", phrase("설정 화면을 엽니다.")],
  ["context", phrase("현재 문맥 사용량을 봅니다.")],
  ["copy", phrase("마지막 답변을 복사합니다.")],
  ["credits", phrase("남은 G1 크레딧을 봅니다.")],
  ["diff", phrase("커밋하지 않은 변경과 턴별 diff를 봅니다.")],
  ["effort", phrase("추론 강도를 정합니다."), true],
  ["exit", phrase("CLI를 종료합니다.")],
  ["feedback", phrase("에이전트 개선 의견을 보냅니다.")],
  ["fork", phrase("이 시점의 대화를 분기합니다.")],
  ["goal", phrase("정한 목표가 끝날 때까지 계속 실행합니다."), true],
  ["grill-me", phrase("계획을 맞추기 위해 나에게 질문하게 합니다."), true],
  ["help", phrase("명령어와 단축키를 봅니다.")],
  ["hooks", phrase("도구 이벤트 훅을 관리합니다.")],
  ["keybindings", phrase("단축키를 바꿉니다.")],
  ["learn", phrase("최근 성공과 수정 사항을 돌아보고 재사용할 내용을 남깁니다."), true],
  ["logout", phrase("로그아웃합니다.")],
  ["mcp", phrase("MCP 서버를 관리합니다.")],
  ["model", phrase("모델을 바꾸거나 한 번만 다른 모델로 실행합니다."), true],
  ["open", phrase("파일을 열거나 최근에 보고 고친 파일을 봅니다."), true],
  ["permissions", phrase("도구 권한을 관리합니다.")],
  ["plan", phrase("실행하기 전에 꼼꼼히 계획합니다."), true],
  ["plugin", phrase("플러그인을 찾고 설치하고 켜고 끕니다.")],
  ["projects", phrase("프로젝트를 만들고 고칩니다.")],
  ["remote-control", phrase("이 세션의 원격 제어를 켭니다(off로 끔)."), true],
  ["rename", phrase("현재 대화의 이름을 바꿉니다."), true],
  ["resume", phrase("지난 대화를 골라 이어갑니다.")],
  ["rewind", phrase("대화를 이전 메시지 시점으로 되돌립니다.")],
  ["schedule", phrase("지시를 주기적으로 또는 한 번 예약 실행합니다."), true],
  ["skills", phrase("사용할 수 있는 스킬을 봅니다.")],
  ["statusline", phrase("상태줄 표시를 켜고 끕니다.")],
  ["swarm", phrase("여러 에이전트를 함께 실행합니다(미리보기, 사용량 많음)."), true],
  ["tasks", phrase("백그라운드 작업을 봅니다.")],
  ["teamwork", phrase("에이전트 팀으로 큰 프로젝트를 진행합니다."), true],
  ["theme", phrase("CLI 색상 테마를 고릅니다.")],
  ["thinking", phrase("모델의 전체 사고 과정 표시를 켜고 끕니다.")],
  ["title", phrase("터미널 창 제목 표시를 켜고 끕니다.")],
  ["upgrade", phrase("요금제를 보고 업그레이드 페이지를 엽니다.")],
  ["usage", phrase("모델 사용량 한도를 봅니다.")],
  ["voice", phrase("음성으로 입력하거나 대화합니다.")],
];
const GROK: Row[] = [
  ["auto-review", phrase("안전한 도구는 분류기가 자동 승인하는 모드를 켜고 끕니다.")],
  ["btw", phrase("진행 중인 작업을 멈추지 않고 곁가지 질문을 합니다."), true],
  ["compact-mode", phrase("촘촘한 표시를 켜고 끕니다.")],
  ["config-agents", phrase("에이전트 정의를 보고 관리합니다. Alias: /agents")],
  ["context", phrase("문맥 사용량을 항목별로 봅니다.")],
  ["context-window", phrase("현재 모델의 문맥 크기를 정합니다(지원 모델만)."), true],
  ["copy", phrase("최근 답변을 복사합니다."), true],
  ["dashboard", phrase("이 컴퓨터의 세션 대시보드를 엽니다.")],
  ["deep-research", phrase("백그라운드 조사 작업을 시작합니다."), true],
  ["delete", phrase("현재 세션 기록을 삭제합니다(먼저 확인함).")],
  ["density", phrase("도구 호출을 얼마나 자세히 보여줄지 정합니다."), true],
  ["docs", phrase("사용 안내서를 봅니다."), true],
  ["doctor", phrase("터미널·클립보드·샌드박스 문제를 점검합니다.")],
  ["dream", phrase("모아 둔 메모리를 지금 정리합니다.")],
  ["effort", phrase("현재 모델의 추론 강도를 정합니다."), true],
  ["export", phrase("대화를 파일이나 클립보드로 내보냅니다."), true],
  ["fork", phrase("현재 세션을 새 에이전트로 분기합니다.")],
  ["goal", phrase("자율 목표를 정하고 관리합니다."), true],
  ["history", phrase("이 세션에서 보낸 프롬프트를 검색합니다.")],
  ["home", phrase("세션을 나와 시작 화면으로 돌아갑니다.")],
  ["hooks", phrase("훅을 보고 관리합니다.")],
  ["imagine", phrase("설명으로 이미지를 만듭니다."), true],
  ["imagine-video", phrase("설명으로 영상을 만듭니다."), true],
  ["import-claude", phrase("Claude 설정을 가져옵니다.")],
  ["login", phrase("로그인하거나 다시 인증합니다.")],
  ["logout", phrase("로그아웃합니다.")],
  ["loop", phrase("프롬프트를 일정 간격으로 반복합니다."), true],
  ["marketplace", phrase("플러그인 마켓을 봅니다.")],
  ["mcps", phrase("MCP 서버를 관리합니다.")],
  ["models", phrase("모델 목록을 다시 읽습니다.")],
  ["personas", phrase("페르소나를 만들고 고칩니다.")],
  ["plan", phrase("계획 모드로 들어갑니다.")],
  ["privacy", phrase("데이터 보관·학습 설정을 엽니다.")],
  ["release-notes", phrase("릴리스 노트를 봅니다. Alias: /changelog")],
  ["remember", phrase("메모를 전역 메모리에 저장합니다."), true],
  ["remote", phrase("원격 제어 화면을 엽니다.")],
  ["rename", phrase("현재 세션의 이름을 바꿉니다."), true],
  ["resume", phrase("이전 세션을 불러옵니다."), true],
  ["session-info", phrase("인증 방식·모델·턴 수·문맥 사용량을 봅니다. Alias: /status")],
  ["settings", phrase("설정을 봅니다. Alias: /config")],
  ["theme", phrase("색상 테마를 바꿉니다.")],
  ["timestamps", phrase("시각을 표시할 줄을 정합니다."), true],
  ["tutorial", phrase("처음 쓰는 사람용 안내를 엽니다.")],
  ["usage", phrase("크레딧 사용량을 봅니다. Alias: /cost")],
  ["view-plan", phrase("저장된 계획을 봅니다.")],
  ["vim-mode", phrase("vim 단축키를 켜고 끕니다.")],
  ["workflow", phrase("저장된 워크플로를 실행하거나 관리합니다."), true],
  ["workflows", phrase("워크플로 목록을 봅니다.")],
];

// 공급자별 표를 한 목록으로 펼친다.
export const EXTRA_BUILTIN_COMMANDS: BuiltinCommand[] = ([
  ["claude", "Claude Code", CLAUDE], ["codex", "Codex CLI", CODEX], ["antigravity", "Antigravity CLI", ANTIGRAVITY], ["grok", "Grok CLI", GROK],
] as Array<[Provider, string, Row[]]>).flatMap(([provider, source, rows]) => rows.map(([name, description, args]) => ({ provider, source, name, description, args })));

// 목록 설명(`Alias: /x, /y`)에 적지 않은 내장 명령과 다른 이름. Grok은 1.0.116 설치본의 명령 표와 공식 문서를 기계로 대조했고, agy는 1.6.4 설치본의 안내문에서 확인했다.
const EXTRA_ALIASES: Partial<Record<Provider, string[]>> = { claude: ["/quit"], grok: [
  "/agents-dashboard", "/announcements", "/cd", "/clear", "/cloud", "/connectors", "/debug", "/edit-prompt", "/expand", "/find", "/full", "/fullscreen", "/gboom", "/guides",
  "/hooks-remove", "/hooks-untrust", "/howto", "/info", "/jump", "/load", "/logm", "/mem", "/minimal", "/ml", "/multiline", "/new", "/onboarding", "/plan-view", "/preferences", "/prefs",
  "/queue", "/quit", "/rc", "/recap", "/reload-plugins", "/remote-control", "/rewind", "/sessions", "/share", "/show-plan", "/summarize", "/t", "/tasks", "/team", "/terminal-check",
  "/terminal-info", "/terminal-setup", "/timeline", "/title", "/toggle-mouse-reporting", "/tour", "/transcript", "/tree", "/undo", "/voice", "/welcome",
], antigravity: ["/quit", "/settings", "/new"] };

// 내장 명령의 이름과 다른 이름을 소문자로 모은다. CLI는 다른 이름도 같은 이름의 스킬보다 먼저 실행한다.
export function builtinNames(provider: Provider, commands: Array<{ name: string; description: string }>): Set<string> {
  const aliases = commands.flatMap(({ description }) => /Alias(?: for)?:? (\/[\w-]+(?:, \/[\w-]+)*)/.exec(description)?.[1].split(", ") ?? []);
  return new Set([...commands.map(({ name }) => name), ...aliases, ...EXTRA_ALIASES[provider] ?? []].map((name) => name.toLowerCase()));
}
