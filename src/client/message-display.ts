interface DisplayMessage {
  role?: string;
  kind?: string;
  content?: string;
}

export function normalizePromptForMatch(value: unknown): string {
  return String(value ?? "").replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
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
  for (const message of byId.values()) {
    if (message.optimistic) optimistic.push(message);
    else recorded.push(message);
  }
  recorded.sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")));
  optimistic.sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")));
  return [...recorded, ...optimistic];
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

  const pendingOptimistic = current.filter((item) => {
    if (!item.optimistic) return false;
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
  const detailOnly = message.role === "tool" || message.role === "system";
  if (detailOnly) {
    const detailLabel = kind === "project_instructions" ? "프로젝트 지침 보기" : kind === "local_command" ? "로컬 명령 실행 보기" : kind === "task_notification" ? "백그라운드 작업 알림 보기" : kind === "compact_summary" ? "컨텍스트 요약 보기(자동 생성, 실제 발화 아님)" : message.role === "system" ? "시스템 정보 보기" : "도구 실행 내용 보기";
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
  const detailLabel = /(?:diff|patch|변경|Begin Patch)/i.test(detailText) ? "변경사항 보기" : "도구 실행 내용 보기";
  return { primary: primary.trim(), details, detailLabel };
}
