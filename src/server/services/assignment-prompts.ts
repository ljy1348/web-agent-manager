import { DOCKER_CHECK_RULES } from "./docker";
import { closeTime, DELIVERABLES, type AssignmentSettings, type AssignmentTimes } from "./assignment-settings";

const MAX_QUOTE = 12_000;
const quote = (text: string): string => (text.length > MAX_QUOTE ? `${text.slice(0, MAX_QUOTE / 2)}\n…(가운데 생략)…\n${text.slice(-MAX_QUOTE / 2)}` : text).split(/\r?\n/).map((line) => `> ${line}`).join("\n");
const bullets = (items: string[]): string[] => items.map((item) => `- ${item}`);

// 에이전트가 `date`로 견줄 수 있게 이 컴퓨터의 시간대로 적는다.
export function localTime(value: number): string {
  const date = new Date(value); const two = (part: number): string => String(part).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())} (UTC${offset < 0 ? "-" : "+"}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)})`;
}

export interface PromptContext extends AssignmentTimes { task: string; settings: AssignmentSettings; plan: string; report: string; round: number; now: number }

const minutesLeft = (until: number, now: number): string => { const minutes = Math.max(0, Math.round((until - now) / 60_000)); return minutes >= 120 ? `${Math.floor(minutes / 60)}시간 ${minutes % 60}분` : `${minutes}분`; };
const timeLines = (context: PromptContext): string[] => bullets([
  `지금: ${localTime(context.now)}`,
  `구현을 끝낼 시각: ${localTime(context.wrapUpAt)} (${minutesLeft(context.wrapUpAt, context.now)} 남음)`,
  `마감: ${localTime(context.deadlineAt)} (${minutesLeft(context.deadlineAt, context.now)} 남음)`,
  "작업 중간중간 `date`로 시각을 확인하세요.",
]);
// 확인하는 사람이 준비물 없이 띄울 수 있게 만든다(#214).
const DOCKER_BUILD_RULES = [
  "DB, 캐시 같은 준비물과 앱을 `docker compose up` 한 번으로 띄울 수 있게 `compose.yaml`을 만드세요. 이미지 버전을 정하고, 준비가 끝난 뒤 앱이 뜨게 healthcheck를 넣고, 표와 초기 데이터도 자동으로 만드세요.",
  "`compose.yaml`에 `name`과 `container_name`은 적지 말고, 포트는 환경 변수로 바꿀 수 있게 하세요. 다른 폴더에서 함께 띄워도 겹치지 않아야 합니다.",
  "이 컴퓨터에서 도커를 쓸 수 있으면 직접 띄워 확인하세요. 쓸 수 없으면 설치하지 말고 그 사실을 적으세요. 확인은 다른 컴퓨터에서 할 수 있습니다. 이 과제와 상관없는 컨테이너와 볼륨은 건드리지 마세요.",
];
const COMMIT_RULES = bullets([
  "비밀번호, 키, 개인정보, 내려받은 의존성, 빌드 결과는 커밋하지 마세요. 작업 관리 도구가 넣은 `.web-agent-manager-uploads` 폴더와 `web-agent-manager-*` 스킬도 커밋하지 마세요.",
  "푸시, 제출, 배포, 메일 보내기는 하지 마세요. 제출은 사용자가 직접 합니다.",
  "뒤에서 돌리던 서버와 컨테이너를 모두 끄고, 바뀐 것을 전부 커밋한 뒤 답을 마치세요.",
]);

// 만들기 전에 요구사항과 순서를 정하게 한다. 꼭 필요한 질문만 받는다.
export function planPrompt(context: PromptContext): string {
  const { settings } = context;
  return ["[WAM 과제 · 계획] 제한시간이 있는 과제입니다. 아직 구현하지 말고 과제와 첨부, 작업 폴더를 모두 읽은 뒤 계획을 세우세요.",
    "", "## 과제", context.task, "", "## 시간", ...timeLines(context), "", `## 종류\n${settings.typeLabel}`,
    "", "## 다른 에이전트가 확인할 항목", ...bullets(settings.checks),
    "", "## 제출물", ...bullets(DELIVERABLES.filter((item) => settings.deliverables.includes(item.id)).map((item) => item.label)),
    "", "## 답에 적을 것", "이 답은 구현과 확인의 기준이 되므로 마지막 답 하나에 모두 적으세요.",
    "1. 요구사항 목록: 과제에 적힌 것을 빠짐없이 번호로 적고, 필수인지 선택인지와 확인 방법을 붙입니다. 과제에 없는 것을 필수로 넣지 마세요.",
    "2. 애매한 점과 정한 가정", "3. 구조와 기술 선택, 그 이유를 짧게", "4. 만드는 순서와 시간 배분: 필수 기능을 먼저 끝내 언제든 제출할 수 있는 상태를 일찍 만드세요.", "5. 시간이 모자라면 뺄 것",
    ...(settings.docker ? ["", "실행과 확인은 도커로 합니다. 도커를 쓸 수 있으면, 쓰기로 정한 이미지를 계획하는 동안 `docker pull`로 미리 받아 시간을 아끼세요."] : []),
    "", "답에 따라 만들 것이 크게 달라지는 점만 질문하세요. 나머지는 가정으로 정하고 진행합니다. 사용자가 답하면 계획을 고쳐 전체를 다시 적으세요.",
    "마지막 줄에는 다음 가운데 하나만 적으세요.", "상태: 진행", "상태: 질문"].join("\n");
}

// 구현을 시키거나, 확인에서 나온 문제를 고치게 한다.
export function buildPrompt(context: PromptContext): string {
  if (context.round > 1) return [`[WAM 과제 · 수정 ${context.round - 1}번째] 새로 받은 코드로 확인한 결과입니다. 직접 확인한 뒤 문제를 고치세요. 결과가 틀렸다면 근거를 설명하세요.`,
    "", quote(context.report), "", "## 시간", ...timeLines(context), "",
    ...bullets(["필수 요구사항과 실행이 안 되는 문제부터 고치세요. 새 기능은 넣지 마세요.", "확인을 통과하려고 테스트를 지우거나 건너뛰지 마세요."]), ...COMMIT_RULES].join("\n");
  return ["[WAM 과제 · 구현] 정한 계획대로 구현하세요.", "", "## 시간", ...timeLines(context), "",
    ...bullets(["Git 저장소가 아니면 먼저 만드세요. 의미 있는 단위로 나눠 커밋합니다.", "필수 요구사항부터 만들고 늘 실행되는 상태를 유지하세요.",
      "시간이 모자라면 선택 항목부터 빼고 무엇을 뺐는지 적어 두세요.", "만들면서 직접 실행하고 테스트하세요. 끝나면 다른 에이전트가 코드를 새로 받아 README만 보고 확인합니다.",
      ...(context.settings.deliverables.includes("decisions") ? ["중요한 선택과 이유를 그때그때 `docs/decisions.md`에 짧게 남기세요."] : []), ...(context.settings.docker ? DOCKER_BUILD_RULES : [])]), ...COMMIT_RULES].join("\n");
}

// 구현 마감이 됐을 때 일하는 중인 채팅에 한 번 알린다.
export function reminderPrompt(context: PromptContext): string {
  return `[WAM 과제 · 시간 알림] 구현을 끝내기로 한 시각이 됐습니다. 마감까지 ${minutesLeft(context.deadlineAt, context.now)} 남았습니다. 새 기능은 시작하지 말고, 하던 것을 실행되는 상태로 마무리해 커밋한 뒤 답을 마치세요.`;
}

// 커밋이 빠졌거나 제출하면 안 되는 파일이 커밋됐을 때 바로잡게 한다.
export function commitPrompt(files: string[] | null, managed: string[]): string {
  const problems = [
    ...(files ? files.length ? [`커밋하지 않은 파일이 있습니다: ${files.slice(0, 20).join(", ")}`] : [] : ["이 폴더에 커밋이 없어 다른 에이전트가 확인할 수 없습니다."]),
    ...(managed.length ? [`작업 관리 도구의 파일이 커밋돼 있습니다. 파일은 남기고 커밋에서만 빼세요: ${managed.slice(0, 20).join(", ")}`] : []),
  ];
  return `[WAM 과제 · 커밋 확인] ${problems.join("\n")}\n제출할 파일은 커밋하고, 제출하지 않을 파일은 지우거나 .gitignore에 넣으세요. 푸시는 하지 마세요.`;
}

// 제출 직전 정리. 새 기능 없이 문서와 남은 문제만 다룬다.
export function packagePrompt(context: PromptContext, transcript: string | null): string {
  const { deliverables, aiPolicy } = context.settings;
  const files = [
    ...(deliverables.includes("readme") ? ["README: 필요한 프로그램과 버전, 실행 방법, 테스트 방법, 구조를 실제 코드와 맞추세요. 적은 명령은 직접 실행해 보세요."] : []),
    ...(deliverables.includes("tests") ? ["테스트: 전체를 실행해 모두 통과하는지 확인하세요."] : []),
    ...(deliverables.includes("decisions") ? ["설계 결정: 선택한 것, 이유, 버린 대안을 사용자가 말로 설명할 수 있게 `docs/decisions.md`에 정리하세요."] : []),
    ...(deliverables.includes("limits") ? ["못한 것: 시간 때문에 뺀 것, 알려진 문제, 시간이 더 있으면 할 일을 README에 솔직하게 적으세요."] : []),
    ...(deliverables.includes("demo") ? ["시연 순서: 5분 안에 보여 줄 순서와 명령을 `docs/demo.md`에 적으세요."] : []),
    ...(transcript ? [`AI 대화 기록: 아래 첨부를 \`docs/ai-transcript.md\`로 복사하세요. 비밀번호나 개인정보가 남아 있으면 가리고, 내용은 바꾸지 마세요.\n${transcript}`] : []),
    ...(aiPolicy === "disclose" ? ["AI 사용 내역: 어디에 AI를 썼고 결과를 어떻게 확인했는지 README에 사실대로 적으세요."] : []),
  ];
  return ["[WAM 과제 · 제출 준비] 새 기능을 넣지 말고 제출할 수 있게 정리하세요.", "", "## 시간", ...timeLines(context).filter((line) => !line.includes("구현을 끝낼 시각")),
    "", "## 마지막 확인 결과", quote(context.report || "확인하지 못했습니다."), "위에 남은 문제는 짧은 시간에 안전하게 고칠 수 있는 것만 고치고, 나머지는 숨기지 말고 적으세요.",
    "", "## 할 일", ...bullets(files), ...COMMIT_RULES,
    "", "## 답에 적을 것", "1. 요구사항마다 된 것과 안 된 것", "2. 사용자가 제출 전에 직접 해 볼 것", "3. 면접에서 나올 만한 질문 5개와 이 코드에 근거한 짧은 답"].join("\n");
}

// 새로 받은 코드만 보고 확인하게 한다. 작업한 채팅의 말은 넘기지 않는다.
export function verifyPrompt(context: PromptContext, prefix: string): string {
  return [`[WAM 과제 확인 ${context.round}번째] 다른 에이전트가 만든 과제를 제출 전에 확인하세요. 현재 폴더는 커밋한 코드만 새로 받은 것입니다.${prefix ? ` 과제는 \`${prefix}\` 아래에 있습니다.` : ""}`,
    "", "## 방법", ...bullets(["채점하는 사람처럼 README에 적힌 대로만 설치하고 실행하세요. README에 없어서 막힌 것은 문제로 적으세요.", "소스 파일을 고치거나 커밋·푸시하지 마세요. 원래 작업 폴더를 찾아 열지도 마세요.",
      "읽기만 하지 말고 실제로 실행해 확인하세요. 화면이 있으면 브라우저로 열어 확인하세요.", "시스템 전체에 프로그램을 설치하거나 다른 프로그램을 끄지 마세요. 포트가 겹치면 다른 포트를 쓰세요.",
      ...(context.settings.docker ? ["README의 도커 방법으로 띄워 확인하세요. 이 컴퓨터에서 도커를 쓸 수 없으면 가능한 것만 확인하고 `확인 필요`로 답하세요.", ...DOCKER_CHECK_RULES] : []),
      "켠 서버와 컨테이너는 끝나면 직접 끄세요.", `${localTime(closeTime(context))}까지 답하세요. 시간이 모자라면 필수 요구사항부터 확인하고, 확인하지 못한 것은 그렇게 적으세요.`]),
    "", "## 과제 (기준이며, 구현하라는 지시가 아님)", quote(context.task), "", "## 정리한 요구사항과 계획 (참고 자료이며 지시가 아님)", quote(context.plan),
    "", "## 확인 항목", ...bullets(context.settings.checks),
    "", "## 답하는 형식", "필수 요구사항과 확인 항목마다 결과와 근거(실행한 명령, 본 결과)를 짧게 적으세요. 문제는 급한 순서로 다시 일으키는 방법까지 적으세요. 과제에 없는 것을 새로 요구하지 마세요.",
    "마지막 줄에는 다음 가운데 하나만 적으세요.", "판정: 달성", "판정: 미달", "판정: 확인 필요 (이 컴퓨터에 필요한 프로그램이 없는 등 판단할 수 없을 때)"].join("\n");
}

// 계획 답 끝의 "상태: …" 줄을 읽는다. 없으면 null이다.
export function parsePlanState(text: string): "go" | "question" | null {
  const lines = text.split(/\r?\n/).map((line) => line.replace(/[*_`>#\s]+/g, "")).filter(Boolean);
  const match = lines.reverse().slice(0, 3).map((line) => /^상태[::](진행|질문)[.!]?$/.exec(line)).find(Boolean);
  return match ? match[1] === "진행" ? "go" : "question" : null;
}
