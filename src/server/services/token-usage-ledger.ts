import type { AppDatabase } from "../core/database";
import type { HistorySession } from "../providers/provider";
import { costSql, PRICES_CHECKED_ON } from "./token-prices";
import { phrase } from "../../shared/i18n";

export type TokenUsageGroup = "day" | "project" | "chat" | "provider" | "account" | "model";

export interface TokenUsageSnapshot {
  accountId: number | null;
  accountLabel: string | null;
  projectId: number | null;
  projectName: string | null;
  projectPath: string | null;
  chatId: number | null;
  chatTitle: string | null;
  model: string | null;
  chatDeleted: boolean;
}

// 현재 채팅·프로젝트·계정 표시값을 삭제 후에도 남길 스냅샷 형태로 읽는다.
export function tokenUsageSnapshotForChat(database: AppDatabase, chatId: number, chatDeleted = false, sessionId?: string): TokenUsageSnapshot | null {
  const row = database.prepare(`
    SELECT c.id AS chatId, c.title AS chatTitle, c.model,
      p.id AS projectId, p.name AS projectName, p.path AS projectPath,
      a.id AS accountId, a.label AS accountLabel
    FROM chats c
    JOIN projects p ON p.id = c.project_id
    JOIN chat_conversations s ON s.chat_id = c.id
    LEFT JOIN agent_accounts a ON a.id = s.account_id
    WHERE c.id = ? AND CASE WHEN ? IS NULL THEN s.active ELSE s.provider_session_id = ? END
  `).get(chatId, sessionId ?? null, sessionId ?? null) as Omit<TokenUsageSnapshot, "chatDeleted"> | undefined;
  return row ? { ...row, chatDeleted } : null;
}

interface AggregateOptions {
  groupBy: TokenUsageGroup;
  days: number | null;
  // 한 프로젝트만 볼 때의 키(projects 목록의 key).
  project?: string | null;
  timezoneOffsetMinutes: number;
  now?: Date;
}

interface GroupDimension {
  key: string;
  label: string;
  detail: string;
  parameter?: string;
}

// 이름을 모를 때 보일 글. 화면이 고른 언어로 바꾼다.
const UNKNOWN_PROJECT = phrase("알 수 없는 프로젝트"); const UNKNOWN_ACCOUNT = phrase("계정 미상"); const UNKNOWN_MODEL = phrase("모델 미상");
const PROVIDER_LABEL = "CASE provider WHEN 'codex' THEN 'Codex' WHEN 'grok' THEN 'Grok' WHEN 'antigravity' THEN 'Antigravity' ELSE 'Claude' END";
// Codex·Grok은 모델 이름 뒤에 추론 강도를 붙여 저장하기도 한다("gpt-6.1-sol high"). 같은 모델이 강도마다 나뉘지 않게 뗀다.
const BASE_MODEL = "CASE WHEN provider IN ('codex', 'grok') AND instr(model, ' ') > 0 THEN substr(model, 1, instr(model, ' ') - 1) ELSE model END";
// agy는 추론 강도가 모델 ID에 들어 있다("gemini-4-neon-high"). 단가를 찾을 때만 뗀다.
const PRICED_MODEL = `CASE WHEN provider = 'antigravity' THEN replace(replace(replace(replace(model, '-high', ''), '-medium', ''), '-low', ''), '-tiered', '') ELSE ${BASE_MODEL} END`;
const COST = costSql(PRICED_MODEL);
const PROJECT_KEY = "COALESCE('path:' || project_path, 'id:' || project_id, 'unknown')";
// 새로 처리한 토큰(새 입력·캐시 쓰기·출력). 캐시로 다시 읽은 양은 요청마다 지난 대화 전체가 더해져 실제보다 훨씬 커 보이므로 뺀다(#236).
// Codex·Grok은 입력에 캐시가 들어 있고 Claude·agy는 따로 있지만, 총합에서 빼면 네 공급자가 같은 뜻이 된다.
const FRESH_TOKENS = "MAX(total_tokens - cached_input_tokens - cache_read_input_tokens, 0)";
const SUM_COLUMNS = `
  SUM(input_tokens) AS inputTokens,
  SUM(cached_input_tokens) AS cachedInputTokens,
  SUM(cache_creation_input_tokens) AS cacheCreationInputTokens,
  SUM(cache_read_input_tokens) AS cacheReadInputTokens,
  SUM(output_tokens) AS outputTokens,
  SUM(reasoning_output_tokens) AS reasoningOutputTokens,
  SUM(total_tokens) AS totalTokens,
  SUM(${FRESH_TOKENS}) AS freshTokens,
  SUM(${COST}) AS cost
`;

// 분류마다 줄 아래에 함께 보여줄 두 번째 분류.
const CHILD_GROUP: Record<TokenUsageGroup, TokenUsageGroup> = { account: "model", model: "account", project: "model", chat: "model", provider: "model", day: "account" };

// 외부 기록의 토큰 값이 DB 정수 범위를 벗어나거나 음수가 되지 않게 정규화한다.
function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

// 허용된 그룹 키만 고정 SQL 식으로 변환해 동적 SQL 주입 가능성을 없앤다.
function groupDimension(groupBy: TokenUsageGroup, timezoneOffsetMinutes: number): GroupDimension {
  if (groupBy === "day") {
    const offset = Math.max(-840, Math.min(840, Math.trunc(timezoneOffsetMinutes)));
    return {
      key: "date(occurred_at, ?)",
      label: "date(occurred_at, ?)",
      detail: "''",
      parameter: `${offset >= 0 ? "+" : ""}${offset} minutes`,
    };
  }
  if (groupBy === "project") return {
    key: PROJECT_KEY,
    label: `COALESCE(project_name, project_path, '${UNKNOWN_PROJECT}')`,
    detail: "COALESCE(project_path, '')",
  };
  if (groupBy === "chat") return {
    key: "COALESCE('id:' || chat_id, provider || ':' || session_id)",
    label: "COALESCE(chat_title, '채팅 ' || session_id)",
    detail: `(${PROVIDER_LABEL}) || CASE WHEN project_name IS NULL THEN '' ELSE ' · ' || project_name END`,
  };
  if (groupBy === "provider") return {
    key: "provider",
    label: PROVIDER_LABEL,
    detail: "''",
  };
  if (groupBy === "account") return {
    key: "COALESCE('id:' || account_id, provider || ':' || account_label, provider || ':unknown')",
    label: `${PROVIDER_LABEL} || ' · ' || COALESCE(account_label, '${UNKNOWN_ACCOUNT}')`,
    detail: "''",
  };
  return {
    key: `provider || ':' || COALESCE(${BASE_MODEL}, 'unknown')`,
    label: `COALESCE(${BASE_MODEL}, '${UNKNOWN_MODEL}')`,
    detail: PROVIDER_LABEL,
  };
}

// 메시지별 토큰 이벤트를 영구 보존하고 기간·차원별 통계를 만든다.
export class TokenUsageLedger {
  constructor(private readonly database: AppDatabase) {}

  // 공급자가 안에서 띄운 서브에이전트의 응답을 원래 채팅의 사용량에 합친다. 이미 따로 집계한 대화면 두 번 세지 않는다(#238).
  recordSubagent(session: HistorySession, childId: string, parentSessionId: string, snapshot: TokenUsageSnapshot): number {
    if (!session.tokenEvents?.length) return 0;
    if (this.database.prepare("SELECT 1 FROM token_usage_events WHERE provider = ? AND session_id = ? LIMIT 1").get(session.provider, childId)) return 0;
    const tokenEvents = session.tokenEvents.map((event) => ({ ...event, key: `${session.provider}:sub:${childId}:${event.key}` }));
    return this.recordSession({ ...session, sessionId: parentSessionId, tokenEvents }, snapshot, true);
  }

  // 파싱된 세션의 과금 단위 토큰 이벤트(없으면 메시지 usage)를 안정 키로 멱등 저장한다.
  recordSession(session: HistorySession, snapshot: TokenUsageSnapshot, subagent = false): number {
    const statement = this.database.prepare(`
      INSERT INTO token_usage_events(
        provider, session_id, message_id, occurred_at,
        account_id, account_label, project_id, project_name, project_path, chat_id, chat_title, model,
        input_tokens, cached_input_tokens, cache_creation_input_tokens, cache_read_input_tokens,
        output_tokens, reasoning_output_tokens, total_tokens, chat_deleted, cache_creation_5m_tokens, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(provider, session_id, message_id) DO UPDATE SET
        occurred_at = excluded.occurred_at,
        account_id = excluded.account_id,
        account_label = excluded.account_label,
        project_id = excluded.project_id,
        project_name = excluded.project_name,
        project_path = excluded.project_path,
        chat_id = excluded.chat_id,
        chat_title = excluded.chat_title,
        model = excluded.model,
        input_tokens = excluded.input_tokens,
        cached_input_tokens = excluded.cached_input_tokens,
        cache_creation_input_tokens = excluded.cache_creation_input_tokens,
        cache_read_input_tokens = excluded.cache_read_input_tokens,
        output_tokens = excluded.output_tokens,
        reasoning_output_tokens = excluded.reasoning_output_tokens,
        total_tokens = excluded.total_tokens,
        chat_deleted = excluded.chat_deleted,
        cache_creation_5m_tokens = excluded.cache_creation_5m_tokens,
        updated_at = CURRENT_TIMESTAMP
    `);
    // 공급자가 과금 단위 이벤트를 내면 그것을 기록한다. 화면 메시지에 붙은 usage는 단위가 달라
    // 중복(Claude 분할 레코드)·누락(Codex 도구 단계 호출)·시각 오류(Grok)가 생겼다(#134).
    const events = session.tokenEvents ?? session.messages.flatMap((message) => message.tokenUsage
      ? [{ ...message.tokenUsage, key: message.id, occurredAt: message.createdAt || session.updatedAt, model: null }]
      : []);
    let recorded = 0;
    this.database.transaction(() => {
      // 서브에이전트 기록만으로는 부모의 예전 기록을 대신할 수 없으므로 지우지 않는다.
      if (session.tokenEvents?.length && !subagent) {
        // 새 키는 "{provider}:"로 시작한다. 예전 메시지 키 행만 지워, 이벤트 일부만 담은 오래된 백업을
        // 기록해도 이미 저장된 새 키 행은 지워지지 않는다.
        this.database.prepare(`
          DELETE FROM token_usage_events WHERE provider = ? AND session_id = ? AND substr(message_id, 1, ?) <> ?
        `).run(session.provider, session.sessionId, session.provider.length + 1, `${session.provider}:`);
      }
      for (const event of events) {
        if (tokenCount(event.totalTokens) < 1) continue;
        statement.run(
          session.provider, session.sessionId, event.key, event.occurredAt,
          snapshot.accountId, snapshot.accountLabel, snapshot.projectId, snapshot.projectName, snapshot.projectPath,
          snapshot.chatId, snapshot.chatTitle, event.model ?? session.model ?? snapshot.model ?? null,
          tokenCount(event.inputTokens), tokenCount(event.cachedInputTokens), tokenCount(event.cacheCreationInputTokens),
          tokenCount(event.cacheReadInputTokens), tokenCount(event.outputTokens), tokenCount(event.reasoningOutputTokens),
          tokenCount(event.totalTokens), snapshot.chatDeleted ? 1 : 0, Math.min(tokenCount(event.cacheCreation5mInputTokens), tokenCount(event.cacheCreationInputTokens)),
        );
        recorded += 1;
      }
    })();
    return recorded;
  }

  // 현재 채팅을 지우기 전에 이미 저장된 이벤트도 삭제된 채팅으로 표시한다.
  markChatDeleted(chatId: number): void {
    this.database.prepare("UPDATE token_usage_events SET chat_deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE chat_id = ?").run(chatId);
  }

  // 선택 기간의 전체 합계와 그룹별 합계를 한 번에 반환한다.
  aggregate(options: AggregateOptions): Record<string, unknown> {
    const dimension = groupDimension(options.groupBy, options.timezoneOffsetMinutes);
    const since = options.days === null
      ? null
      : new Date((options.now ?? new Date()).getTime() - options.days * 86_400_000).toISOString();
    // 예전 방식으로 한 응답을 여러 줄로 저장한 기록은 한 번만 센다(#236).
    const period = `WHERE duplicate = 0${since ? " AND occurred_at >= ?" : ""}`;
    const where = `${period}${options.project ? ` AND ${PROJECT_KEY} = ?` : ""}`;
    const filters = [...(since ? [since] : []), ...(options.project ? [options.project] : [])];
    const summary = this.database.prepare(`
      SELECT COUNT(*) AS messageCount,
        COUNT(DISTINCT provider || ':' || session_id) AS chatCount,
        COUNT(DISTINCT COALESCE('path:' || project_path, 'id:' || project_id)) AS projectCount,
        SUM(CASE WHEN ${COST} IS NULL THEN ${FRESH_TOKENS} ELSE 0 END) AS unpricedTokens,
        ${SUM_COLUMNS}
      FROM token_usage_events ${where}
    `).get(...filters) as Record<string, unknown>;
    const parameters: string[] = [];
    if (dimension.parameter) parameters.push(dimension.parameter, dimension.parameter);
    parameters.push(...filters);
    const rows = this.database.prepare(`
      SELECT ${dimension.key} AS key, ${dimension.label} AS label, ${dimension.detail} AS detail,
        COUNT(*) AS messageCount,
        COUNT(DISTINCT provider || ':' || session_id) AS chatCount,
        MAX(chat_deleted) AS deleted,
        ${SUM_COLUMNS}
      FROM token_usage_events ${where}
      GROUP BY key
      ORDER BY ${options.groupBy === "day" ? "key DESC" : "freshTokens DESC, label ASC"}
      LIMIT 300
    `).all(...parameters) as Array<Record<string, unknown>>;
    const child = groupDimension(CHILD_GROUP[options.groupBy], options.timezoneOffsetMinutes);
    const children = new Map<unknown, Array<Record<string, unknown>>>();
    for (const row of this.database.prepare(`
      SELECT ${dimension.key} AS parent, ${child.key} AS key, ${child.label} AS label, COUNT(*) AS messageCount, ${SUM_COLUMNS}
      FROM token_usage_events ${where}
      GROUP BY parent, key
      ORDER BY freshTokens DESC, label ASC
    `).all(...(dimension.parameter ? [dimension.parameter] : []), ...filters) as Array<Record<string, unknown>>) {
      const { parent, ...value } = row;
      children.set(parent, [...(children.get(parent) ?? []), value]);
    }
    // 프로젝트를 고른 뒤에도 다른 프로젝트로 바꿀 수 있게, 목록은 기간만 적용한다.
    const projects = this.database.prepare(`
      SELECT ${PROJECT_KEY} AS key, COALESCE(project_name, project_path, '${UNKNOWN_PROJECT}') AS label, SUM(${FRESH_TOKENS}) AS freshTokens, SUM(${COST}) AS cost
      FROM token_usage_events ${period}
      GROUP BY key ORDER BY freshTokens DESC, label ASC
    `).all(...(since ? [since] : []));
    return {
      groupBy: options.groupBy,
      projects,
      pricesCheckedOn: PRICES_CHECKED_ON,
      subagentsIncluded: true,
      days: options.days,
      summary: summary ?? {},
      rows: rows.map((row) => ({ ...row, deleted: Number(row.deleted) === 1, children: children.get(row.key) ?? [] })),
    };
  }
}
