import { parseDiffFiles } from "./lib/diff-parse";
import { parseCrossSessionMessage } from "../shared/cross-session";
import { phrase } from "../shared/i18n";
import { t, tLabel } from "./lib/i18n";

interface DisplayMessage {
  role?: string;
  kind?: string;
  content?: string;
  sender?: string | null;
}

export function normalizePromptForMatch(value: unknown): string {
  return String(value ?? "").replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
}

// CLI 대기열에 들어 있는 글의 임시 말풍선을 숨긴다. 화면에서 읽은 글은 끝이 잘릴 수 있어 앞부분만 맞춰 본다(#133).
export function withoutCliQueued(messages: Array<Record<string, any>>, queued: string[]): Array<Record<string, any>> {
  const heads = queued.map((text) => normalizePromptForMatch(text).replace(/(…|\.\.\.)$/, "")).filter(Boolean);
  if (!heads.length) return messages;
  return messages.filter((message) => !message.optimistic || !heads.some((head) => normalizePromptForMatch(message.content).startsWith(head)));
}

// 현재 메시지 목록 기준으로, 새 낙관적 사용자 메시지가 JSONL에 확정되기 위해 필요한
// 동일 내용(정규화 기준)의 누적 기록 개수를 계산한다.
export function nextOptimisticTargetCount(
  current: Array<Record<string, any>>,
  text: string,
): number {
  const normalized = normalizePromptForMatch(text);
  let sameCount = 0;
  for (const item of current) {
    if (item.role === "user" && normalizePromptForMatch(item.content) === normalized) {
      sameCount += 1;
    }
  }
  return sameCount + 1;
}

const DISPATCH_RECORDED_SKEW_MS = 10_000;

// 대기열에서 방금 발사된 프롬프트를 낙관적 말풍선으로 추가한다.
// 히스토리 갱신이 dispatch 알림보다 먼저 도착해 이미 해당 시점 근방에 같은 user 메시지가 기록됐다면
// targetCount를 +1로 부풀려 영구 잔존시키지 않도록 추가를 생략한다.
export function appendDispatchedOptimisticMessage(
  current: Array<Record<string, any>>,
  dispatched: { id: string; text: string; sentAt?: string },
): Array<Record<string, any>> {
  const optimisticId = `optimistic:queue:${dispatched.id}`;
  if (current.some((item) => item.id === optimisticId)) return current;
  const normalized = normalizePromptForMatch(dispatched.text);
  const sentAtMs = dispatched.sentAt ? Date.parse(dispatched.sentAt) : Number.NaN;
  if (Number.isFinite(sentAtMs)) {
    let recentRecordedCount = 0;
    let pendingSameOptimisticCount = 0;
    for (const item of current) {
      if (item.role !== "user" || normalizePromptForMatch(item.content) !== normalized) continue;
      if (item.optimistic) {
        pendingSameOptimisticCount += 1;
        continue;
      }
      const recordedMs = Date.parse(String(item.createdAt ?? ""));
      if (Number.isFinite(recordedMs) && recordedMs >= sentAtMs - DISPATCH_RECORDED_SKEW_MS) {
        recentRecordedCount += 1;
      }
    }
    if (recentRecordedCount > pendingSameOptimisticCount) {
      return current;
    }
  }
  const createdAt = dispatched.sentAt || new Date().toISOString();
  const optimisticMessage: Record<string, any> = {
    id: optimisticId,
    role: "user",
    kind: "text",
    content: dispatched.text,
    createdAt,
    optimistic: true,
    queuedWhileBusy: false,
    deliveryState: "starting",
    requiredRecordedCount: nextOptimisticTargetCount(current, dispatched.text),
  };
  return [...current, optimisticMessage];
}

// 이전 페이지(과거)와 새 페이지(최신 재조회)를 id 기준 중복 제거 후 시간순으로 합친다.
// 아직 JSONL에 기록되지 않은 낙관적(optimistic) 메시지는 기록된 메시지 사이에 끼어들지 않도록
// 항상 기록된 메시지 목록 뒤에 자신의 전송 시각 순으로 유지한다.
export function mergeMessages(...batches: Array<Array<Record<string, any>>>): Array<Record<string, any>> {
  const byId = new Map<string, Record<string, any>>();
  for (const batch of batches) for (const message of batch) byId.set(message.id, message);
  const recorded: Array<Record<string, any>> = [];
  const optimistic: Array<Record<string, any>> = [];
  let lastRecordedUserAt = -Infinity;
  for (const message of byId.values()) {
    if (message.role === "user" && !message.optimistic) lastRecordedUserAt = Math.max(lastRecordedUserAt, Date.parse(String(message.createdAt ?? "")) || -Infinity);
  }
  for (const message of byId.values()) {
    // 뒤에 보낸 글이 먼저 기록됐으면 이 글은 전달되지 않았을 수 있다. 맨 아래에 붙박이지 않게 보낸 자리에 둔다(#194).
    if (message.optimistic && ["starting", "delivery_unknown"].includes(message.deliveryState)
      && lastRecordedUserAt > Date.parse(String(message.createdAt ?? "")) + DISPATCH_RECORDED_SKEW_MS) {
      recorded.push({ ...message, deliveryState: "delivery_unknown", queuedWhileBusy: false });
      continue;
    }
    // 창만 여는 슬래시 명령은 기록에 남지 않아 확정되지 않는다. 맨 아래에 붙박이지 않게 보낸 시각 자리에 둔다(#107).
    if (message.optimistic && message.deliveryState !== "command_sent") optimistic.push(message);
    else recorded.push(message);
  }
  recorded.sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")));
  optimistic.sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")));
  return [...recorded, ...optimistic];
}

// 새로 받은 최신 페이지가 지금 목록과 이어지지 않는지 본다. 앱이 뒤로 가 있는 동안 한 페이지보다 많이 쌓이면 사이가 빈다(#128).
export function hasMessageGap(current: Array<Record<string, any>>, incoming: Array<Record<string, any>>): boolean {
  const recordedIds = new Set(current.filter((item) => !item.optimistic).map((item) => item.id));
  return recordedIds.size > 0 && incoming.length > 0 && !incoming.some((item) => recordedIds.has(item.id));
}

// 사이가 끝내 이어지지 않으면 최신 구간으로 바꾼다. 그 구간보다 먼저 보낸 말풍선의 기록은 빈 구간에 있으므로 지우고,
// 남은 말풍선은 새 구간을 기준으로 다시 짝짓는다. 전달 여부가 불확실한 메시지는 사용자가 확인하도록 남긴다.
export function replaceWithLatestMessages(current: Array<Record<string, any>>, incoming: Array<Record<string, any>>): Array<Record<string, any>> {
  const oldest = Date.parse(String(incoming[0]?.createdAt ?? ""));
  let next = mergeMessages(incoming);
  // 같은 문구를 연달아 보냈을 때 기록 하나로 말풍선 여러 개를 지우지 않도록, 보낸 순서대로 하나씩 짝짓는다.
  const unmatched = next.filter((message) => message.role === "user" && !message.optimistic);
  for (const item of mergeMessages(current.filter((message) => message.optimistic))) {
    const sentAt = Date.parse(String(item.createdAt ?? ""));
    if (item.deliveryState !== "delivery_unknown" && sentAt < oldest) continue;
    const normalized = normalizePromptForMatch(item.content);
    const recordedIndex = unmatched.findIndex((message) => normalizePromptForMatch(message.content) === normalized
      && Date.parse(String(message.createdAt ?? "")) >= sentAt - DISPATCH_RECORDED_SKEW_MS);
    if (recordedIndex >= 0) unmatched.splice(recordedIndex, 1);
    else next = [...next, { ...item, requiredRecordedCount: nextOptimisticTargetCount(next, item.content) }];
  }
  return next;
}

// 새로 기록된 실제 user 메시지와 일치하는 낙관적 메시지만 하나씩 확정해 나머지 큐 입력을 보존한다.
// 공백·줄바꿈 차이나 시계 편차·폴링 경합으로 같은 메시지가 중복 남는 일을 방지한다.
export function reconcileOptimisticMessages(
  current: Array<Record<string, any>>,
  incoming: Array<Record<string, any>>,
): Array<Record<string, any>> {
  const recordedCurrent = current.filter((item) => !item.optimistic);
  const knownIds = new Set(recordedCurrent.map((item) => item.id));
  const mergedRecorded = mergeMessages(recordedCurrent, incoming);
  const recordedCountByText = new Map<string, number>();
  for (const item of mergedRecorded) {
    if (item.role !== "user") continue;
    const normalized = normalizePromptForMatch(item.content);
    recordedCountByText.set(normalized, (recordedCountByText.get(normalized) ?? 0) + 1);
  }

  const newlyRecordedUsers = incoming
    .filter((item) => item.role === "user" && !knownIds.has(item.id))
    .map((item) => normalizePromptForMatch(item.content));

  // CLI가 대기열에 쌓인 글을 한 메시지로 합쳐 기록하면 보낸 글마다 같은 기록이 없다. 줄 단위로 들어 있는지 본다(#226).
  const lines = (value: unknown): string => `\n${String(value ?? "").trim().split(/\r?\n/).map((line) => line.trim()).join("\n")}\n`;
  const newlyRecorded = incoming.filter((item) => item.role === "user" && !knownIds.has(item.id));
  const wasMerged = (item: Record<string, any>): boolean => item.queuedWhileBusy === true && newlyRecorded.some((record) =>
    normalizePromptForMatch(record.content) !== normalizePromptForMatch(item.content)
    && Date.parse(String(record.createdAt ?? "")) >= Date.parse(String(item.createdAt ?? "")) - DISPATCH_RECORDED_SKEW_MS
    && lines(record.content).includes(lines(item.content)));

  const pendingOptimistic = current.filter((item) => {
    if (!item.optimistic || wasMerged(item)) return false;
    const normalized = normalizePromptForMatch(item.content);
    if (typeof item.requiredRecordedCount === "number" && Number.isFinite(item.requiredRecordedCount)) {
      return (recordedCountByText.get(normalized) ?? 0) < item.requiredRecordedCount;
    }
    const newIndex = newlyRecordedUsers.indexOf(normalized);
    if (newIndex >= 0) {
      newlyRecordedUsers.splice(newIndex, 1);
      return false;
    }
    return true;
  });

  return mergeMessages(mergedRecorded, pendingOptimistic);
}

export interface AutomaticMessage {
  label: string;
  // 보낸 쪽. 없으면 WAM이 넣은 글이다.
  source?: string;
  // 접힌 상태로 보여줄 한 줄. null이면 본문(body)을 펼쳐 보여준다.
  summary: string | null;
  body: string;
}

const DELEGATION_FOOTER = /\s+---\s+(?:\[WAM 오케스트레이션 안내\][\s\S]*?\s+---\s+)?\[WAM 위임 안내\] 부모 채팅은 (메인 WAM(?:의 채팅 #\d+)?|#\d+)입니다\.[\s\S]*$/;

// WAM이 자동 메시지 제목에 적는 단계 이름. 같은 말의 단추와 뜻이 갈리는 것은 쓰임을 적어 나눈다.
const STEPS = [
  phrase("독립 의견"), phrase("검토와 반박"),
  phrase("위험한 곳 정리"), phrase("찾기||단계"), phrase("확인||단계"), phrase("고치기||단계"), phrase("다시 확인||단계"),
  phrase("계획"), phrase("구현"), phrase("수정||단계"), phrase("시간 알림"), phrase("커밋 확인"), phrase("제출 준비"),
];

// 단계 이름을 고른 언어로 바꾼다. 뒤에 붙은 번호는 함께 옮기고, 분야 이름은 받은 그대로 둔다.
function stepLabel(text: string): string {
  const [, name = text, number, area = ""] = /^(.+?)(?: (\d+)번째)?( · .+)?$/.exec(text) ?? [];
  const label = tLabel(STEPS.find((step) => step.split("||")[0] === name) ?? name);
  return `${label}${number ? ` ${t("{number}번째", { number })}` : ""}${area}`;
}

// WAM이 입력창에 대신 넣은 토론·위임 메시지를 알아본다. CLI 기록에는 사람이 친 것과 똑같이 남아 문구로 구분한다(#106).
export function automaticMessage(message: DisplayMessage): AutomaticMessage | null {
  if (message.kind === "peer_message") return { label: message.sender || t("이름 없음"), source: t("다른 Claude 세션"), summary: null, body: String(message.content ?? "").trim() };
  if (message.role !== "user") return null;
  const body = String(message.content ?? "").trim();
  const line = (pattern: RegExp): string => body.match(pattern)?.[1] ?? "";
  const result = body.match(/^\[WAM 토론 결과\] (.+?) \((\d+)라운드, discussionId: [0-9a-f-]+\)/);
  if (result) return { label: t("토론 결과"), summary: t("{topic} · {count}라운드", { topic: tLabel(result[1]), count: result[2] }), body };
  const round = body.match(/^\[WAM 토론 (\d+)라운드 · ([^\]]+)\] 당신은 참가자|^\[WAM 토론 (\d+)라운드 · ([^\]]+)\] 다른 참가자/);
  if (round) return { label: t("토론 질문"), summary: t("{round}라운드 · {seat}", { round: round[1] ?? round[3], seat: stepLabel(round[2] ?? round[4]) }), body };
  if (/^\[WAM 위임\] (?:부모 채팅 #\S+|메인 WAM(?:의 채팅 #\d+)?)이 질문에 답했습니다/.test(body)) return { label: t("부모 채팅의 답변"), summary: line(/^답변: (.+)$/m) || t("답변 보기"), body };
  const child = body.match(/^\[WAM 위임\] (?:작업을 맡긴|.+? 컴퓨터에서 작업하는) 자식 채팅 #(\d+)/);
  if (child) return { label: t("자식 채팅 #{id}의 질문", { id: child[1] }), summary: line(/^질문: (.+)$/m) || t("질문 보기"), body };
  const continued = body.match(/^\[WAM 이어하기\] (?:(.+?) 컴퓨터의 )?채팅 #(\d+)/);
  if (continued) return { label: continued[1] ? t("{computer}의 채팅 #{id}에서 이어받음", { computer: continued[1], id: continued[2] }) : t("채팅 #{id}에서 이어받음", { id: continued[2] }), summary: line(/^이어서 할 일: (.+)$/m) || t("지난 대화를 읽고 정리"), body };
  // 나눠 맡기기를 켰다는 알림, 멈춤·결과 알림, 자식에게 이어서 시킨 말(#170).
  const split = body.match(/^\[WAM 오케스트레이션 결과\] (.+?) \(orchestrationId: /);
  if (split) return { label: t("나눠 맡긴 작업 결과"), summary: split[1], body };
  if (/^\[WAM 오케스트레이션\] 사용자가 이 채팅의 오케스트레이션을 껐습니다/.test(body)) return { label: t("오케스트레이션 꺼짐"), summary: t("큰 작업을 더는 나눠 맡기지 않습니다"), body };
  if (/^\[WAM 오케스트레이션\] 사용자가 이 채팅의/.test(body)) return { label: t("오케스트레이션 켜짐"), summary: t("큰 작업을 나눠 맡길 수 있습니다"), body };
  const stalled = body.match(/^\[WAM 오케스트레이션\] "(.+?)"이 나아가지/);
  if (stalled) return { label: t("나눠 맡긴 작업이 멈춤"), summary: stalled[1], body };
  const again = body.match(/^\[WAM 오케스트레이션\] (.+)/);
  if (again) return { label: t("맡긴 작업 이어서 하기"), summary: again[1], body };
  // 취약점 검사가 보내는 글(#213).
  const scan = body.match(/^\[WAM 취약점 검사(?: · ([^\]]+))?\] (.+)/);
  if (scan) return { label: scan[1] ? t("취약점 검사 · {step}", { step: stepLabel(scan[1]) }) : t("취약점 검사"), summary: scan[2], body };
  // 과제 모드가 단계마다 보내는 글(#211).
  const assignment = body.match(/^\[WAM 과제 · ([^\]]+)\] (.+)/);
  if (assignment) return { label: t("과제 · {step}", { step: stepLabel(assignment[1]) }), summary: assignment[2], body };
  const footer = body.match(DELEGATION_FOOTER);
  if (footer) return { label: t("{from}에서 맡긴 작업", { from: footer[1].startsWith("#") ? t("채팅 {id}", { id: footer[1] }) : footer[1] }), summary: null, body: body.replace(DELEGATION_FOOTER, "") };
  return null;
}

// CLI 대기열의 글을 보여줄 모양으로 바꾼다. 다른 세션이 보낸 것이면 보낸 쪽을 함께 돌려준다(#295).
export function queuedText(text: string): { sender: string | null; body: string } {
  const peer = parseCrossSessionMessage(text);
  return peer ? { sender: peer.name ? t("다른 Claude 세션({name})이 보낸 메시지", { name: peer.name }) : t("다른 Claude 세션이 보낸 메시지"), body: peer.body } : { sender: null, body: text };
}

export interface MessageDisplay {
  primary: string;
  details: string[];
  detailLabel: string;
}

const TOOL_MARKER = /(?:^|\n)\[(?:도구(?::[^\]]+)?|도구 결과)\]/m;
const FENCED_CHANGE = /```(?:diff|patch)\s*\n[\s\S]*?```/gi;
const RAW_CHANGE = /(?:^|\n)(?:diff --git |--- a\/|\*\*\* Begin Patch)/m;

// 메시지 본문과 기본 접힘 상태로 표시할 도구·변경 상세를 분리한다.
export function splitMessageContent(message: DisplayMessage): MessageDisplay {
  const content = String(message.content ?? "").trim();
  const kind = String(message.kind ?? "");
  const detailOnly = message.role === "tool" || (message.role === "system" && kind !== "peer_message");
  if (detailOnly) {
    const detailLabel = kind === "project_instructions" ? t("프로젝트 지침 보기") : kind === "local_command" ? t("로컬 명령 실행 보기") : kind === "task_notification" ? t("백그라운드 작업 알림 보기") : kind === "skill_instructions" ? t("스킬 설명 보기(자동 입력)") : kind === "cli_note" ? t("CLI 자동 안내 보기") : kind === "compact_summary" ? t("컨텍스트 요약 보기(자동 생성, 실제 발화 아님)") : message.role === "system" ? t("시스템 정보 보기") : t("도구 실행 내용 보기");
    return { primary: "", details: content ? [content] : [], detailLabel };
  }

  const details: string[] = [];
  let primary = content;
  primary = primary.replace(FENCED_CHANGE, (block) => {
    details.push(block.trim());
    return "";
  });

  const toolIndex = primary.search(TOOL_MARKER);
  if (toolIndex >= 0) {
    details.push(primary.slice(toolIndex).trim());
    primary = primary.slice(0, toolIndex).trim();
  }

  const rawChangeIndex = primary.search(RAW_CHANGE);
  if (rawChangeIndex >= 0) {
    details.push(primary.slice(rawChangeIndex).trim());
    primary = primary.slice(0, rawChangeIndex).trim();
  }

  const detailText = `${kind}\n${details.join("\n")}`;
  const detailLabel = /(?:diff|patch|변경|Begin Patch)/i.test(detailText) ? t("변경사항 보기") : t("도구 실행 내용 보기");
  return { primary: primary.trim(), details, detailLabel };
}

const TOOL_CALL = /(?:^|\n)\[도구: ([^\]]+)\]\n?/g;
const EDIT_TOOL = /^(?:edit|multiedit|write|notebookedit|apply_patch|write_file|replace|search_replace)$/i;
const COMMAND_TOOL = /^(?:bash|shell|local_shell|exec_command|run_command|run_shell_command|run_terminal_cmd)$/i;

// 도구 호출이 다룬 파일·명령·설명 중 알아보기 쉬운 값을 고른다.
function toolTarget(detail: string): string {
  const value = detail.match(/"(?:description|file_path|path|command|cmd|pattern|query)":\s*"((?:[^"\\]|\\.)*)"/)?.[1] ?? "";
  return value.replace(/\\n/g, " ").replace(/\\(.)/g, "$1").trim();
}

// 도구 결과가 파일 변경(diff)만 담고 있는지 본다. 명령 출력에 섞인 diff는 명령 결과로 둔다.
export function isDiffDetail(detail: string): boolean {
  return detail.startsWith("diff --git ");
}

// 펼친 목록에서 도구 실행 하나를 나타낼 제목.
export function toolStepTitle(detail: string): string {
  if (isDiffDetail(detail)) {
    const files = parseDiffFiles(detail);
    const total = (key: "additions" | "deletions"): number => files.reduce((sum, file) => sum + file[key], 0);
    return t("변경 내용 · {target} +{additions} −{deletions}", { target: files.length === 1 ? files[0].path : t("파일 {count}개", { count: files.length }), additions: total("additions"), deletions: total("deletions") });
  }
  const name = /^\s*\[도구: ([^\]]+)\]/.exec(detail)?.[1];
  if (!name) return /^\s*\[도구 결과\]/.test(detail) ? t("결과") : /(?:diff --git|Begin Patch|```(?:diff|patch))/.test(detail) ? t("변경 내용") : t("실행 결과");
  const target = toolTarget(detail);
  return target ? `${name} · ${target.slice(0, 120)}` : name;
}

// 도구 실행 기록을 고친 파일 수와 실행한 명령 수로 줄인다. 도구 실행이 없으면 빈 문자열이다.
export function summarizeToolSteps(details: string[]): string {
  const files = new Set<string>();
  let commands = 0;
  let others = 0;
  for (const detail of details) {
    const calls = [...detail.matchAll(TOOL_CALL)];
    calls.forEach((call, index) => {
      const body = detail.slice(call.index, calls[index + 1]?.index);
      if (EDIT_TOOL.test(call[1])) files.add(body.match(/"(?:file_path|notebook_path|path)":\s*"([^"]+)"/)?.[1] ?? `${files.size}`);
      else if (COMMAND_TOOL.test(call[1])) commands += 1;
      else others += 1;
    });
    // 수정 도구 호출은 절대 경로, 그 결과의 diff는 상대 경로라 같은 파일을 두 번 세지 않게 맞춰 본다.
    if (isDiffDetail(detail)) for (const { path } of parseDiffFiles(detail)) if (![...files].some((file) => file === path || file.endsWith(`/${path}`))) files.add(path);
  }
  const parts = [files.size && t("파일 {count}개 수정", { count: files.size }), commands && t("명령 {count}개 실행", { count: commands }), others && t("도구 {count}번 사용", { count: others })].filter(Boolean);
  return parts.join(", ");
}

export interface ToolStepDetail { title: string; body: string }
export interface ToolStepRow { id: string; kind: "tool_steps"; summary: string; details: ToolStepDetail[] }

// 도구 상세를 켠 화면에서 도구 실행과 자동 기록을 앞 메시지 뒤의 한 줄로 모은다(#130). 끈 화면에서는 아예 보이지 않는다. 불러온 구간의 맨 앞은
// 앞부분이 잘려 있을 수 있고, 이전 메시지를 불러오면 줄이 바뀌어 스크롤 위치가 흔들리므로 만들지 않는다.
export function withToolStepRows(messages: Array<Record<string, any>>): Array<Record<string, any>> {
  const rows: Array<Record<string, any>> = [];
  let anchor: string | null = null;
  let details: ToolStepDetail[] = [];
  let results = 0;
  let notes = 0;
  const flush = (): void => {
    const tools = summarizeToolSteps(details.map((detail) => detail.body)) || (results ? t("도구 {count}번 사용", { count: results }) : details.length > notes ? t("변경 내용 {count}개", { count: details.length - notes }) : "");
    const summary = [tools, notes && t("자동 기록 {count}개", { count: notes })].filter(Boolean).join(", ");
    if (anchor && summary) rows.push({ id: `steps:${anchor}`, kind: "tool_steps", summary, details } satisfies ToolStepRow);
    details = [];
    results = 0;
    notes = 0;
  };
  for (const message of messages) {
    const display = splitMessageContent(message);
    if (display.primary) {
      flush();
      rows.push(message);
      anchor = String(message.id);
    }
    const system = message.role === "system";
    details.push(...display.details.map((body) => ({ title: system ? display.detailLabel.replace(/ 보기(?=$|\()/, "") : toolStepTitle(body), body })));
    if (system) notes += display.details.length;
    if (message.role === "tool") results += display.details.length;
  }
  flush();
  return rows;
}

// 도구 상세를 끈 화면: 사람과 AI가 쓴 글만 남긴다.
export function withoutToolDetails(messages: Array<Record<string, any>>): Array<Record<string, any>> {
  return messages.filter((message) => !!splitMessageContent(message).primary);
}
