import crypto from "node:crypto";
import type { AppDatabase } from "../core/database";
import type { ChatRecord } from "../../shared/types";
import type { NormalizedAgentEvent } from "../../shared/provider-runtime";
import {
  CodexStructuredSessionAdapter,
  type CodexStructuredApprovalRequest,
  type CodexStructuredUserInputRequest,
  type CodexStructuredConnector,
} from "../providers/codex-structured-session";
import type { ApprovalService } from "./approval";
import type { AgentAccountService } from "./agent-accounts";
import type { CredentialVault } from "./credential-vault";
import { PromptDeliveryUnknownError } from "./prompt-delivery";
import { chatCallerArgs, type ChatCallerRegistry } from "./chat-caller";
import { projectProfileLaunch } from "./project-profile-launch";
import { TextError, errorValue } from "../core/text-error";
import { phrase, plainText, type LocalizedText, type Message } from "../../shared/i18n";

interface StructuredChatRow extends ChatRecord {
  workspace_path: string;
  model: string | null;
  preset_config_json: string | null;
}

interface TransportRow {
  chat_id: number;
  cohort: string;
  state: string;
  thread_id: string | null;
  current_turn_id: string | null;
  last_command_id: string | null;
}

interface StructuredSession {
  adapter: CodexStructuredSessionAdapter;
  connecting: Promise<void>;
}

export interface CodexStructuredTransportCallbacks {
  onStatus(chatId: number, status: ChatRecord["status"], error: string | null, errorText?: LocalizedText): void;
  onBusy(chatId: number, busy: boolean): void;
  onEvent(event: NormalizedAgentEvent): void;
  onHistorySignal(): void;
}

export interface CodexStructuredTransportOptions {
  enabled: boolean;
  cohort?: string;
  maxNewChats?: number;
  readiness: { snapshot(): Record<string, unknown> };
  callers?: Pick<ChatCallerRegistry, "environment">;
  connector?: CodexStructuredConnector;
  now?: () => Date;
  // 터미널을 쓸 수 없는 설치본에서 직접 켜는 모드. 모든 Codex 채팅(기존 대화 포함)을 app-server로
  // 보내고, 연결 실패는 TUI fallback 대신 다시 시도할 수 있는 오류로 남긴다(#143).
  appServerOnly?: boolean;
}

export class CodexStructuredPreDeliveryError extends Error {
  constructor(message = "Codex 구조화 연결 전 실패로 TUI 경로를 사용합니다.") {
    super(message);
    this.name = "CodexStructuredPreDeliveryError";
  }
}

// chats.model은 화면 표시용이라 Codex 기록에서 "gpt-5.6-sol high"처럼 effort가 붙어 있다. app-server에는 모델 ID만 넘긴다
// (붙은 채로 보내면 "model is not supported" 400, Windows 실측).
export function codexModelId(display: string | null | undefined): string | null {
  return display?.trim().split(/\s+/)[0] || null;
}

// 응답 실패 사유를 화면 문구로 바꾼다. 서버가 JSON 본문을 그대로 주면 message만 꺼내고, 이 PC의 CLI가 모르는 모델이면
// 할 일을 알려 준다. 앱에서 쓰던 최신 모델을 오래된 CLI로 이어 갈 때 생긴다(#122).
export function describeCodexTurnFailure(reason: string | undefined): string {
  return plainText(codexTurnFailure(reason));
}

// 응답 실패 문구를 번역할 수 있게 틀과 값으로 만든다.
function codexTurnFailure(reason: string | undefined): Message {
  if (!reason) return phrase("Codex 응답 실패: 원인을 알 수 없습니다. Codex 로그인과 네트워크를 확인하세요.");
  let message = reason;
  try {
    const body = JSON.parse(reason) as { error?: { message?: unknown }; message?: unknown };
    const inner = body.error?.message ?? body.message;
    if (typeof inner === "string" && inner) message = inner;
  } catch { /* JSON이 아니면 원문을 그대로 쓴다. */ }
  const model = /['"`]([^'"`]+)['"`] model is not supported/i.exec(message)?.[1];
  if (!model) return phrase("Codex 응답 실패: {message}", { message });
  return phrase("이 컴퓨터의 Codex CLI에서 {model} 모델을 쓸 수 없습니다. Codex CLI를 최신 버전으로 업데이트하고 WAM을 다시 시작하거나, 위에서 다른 모델을 골라 '모델 적용'을 누른 뒤 다시 보내세요. ({message})", { model, message });
}

const CODEX_APP_SERVER_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);

// chats.model 표시값("gpt-5.6-sol high", "gpt-5.6-sol extra-high" 등)에서 Codex app-server용 effort 값을 꺼낸다.
export function codexReasoningEffort(display: string | null | undefined): string | null {
  const parts = display?.trim().split(/\s+/).slice(1) ?? [];
  if (!parts.length) return null;
  const joined = parts.join("-").toLowerCase();
  if (joined === "extra-high" || joined === "x-high") return "xhigh";
  return CODEX_APP_SERVER_EFFORTS.has(joined) ? joined : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? value as Record<string, unknown> : null;
}

function candidateEligible(snapshot: Record<string, unknown>): boolean {
  return record(snapshot.readiness)?.candidateEligible === true;
}

function safeErrorCode(error: unknown): string {
  const code = record(error)?.code;
  if (typeof code === "number" && Number.isFinite(code)) return `rpc_${code}`;
  const message = error instanceof Error ? error.message : String(error);
  if (/시간이 초과|timed? out/i.test(message)) return "timeout";
  if (/종료|닫혀|closed|exit/i.test(message)) return "connection_closed";
  return "app_server_error";
}

function contentHash(text: string): string {
  return crypto.createHash("sha256").update(text.replace(/\r\n/g, "\n").trim()).digest("hex");
}

// 명시적 cohort/quota 안의 신규 Codex 채팅만 소유하는 limited transport다. 메시지 본문은 저장하지
// 않고 Codex의 영속 history를 계속 정본으로 사용하며, 여기에는 thread/turn ACK와 실패 분류만 남긴다.
export class CodexStructuredTransportService {
  private readonly sessions = new Map<number, StructuredSession>();
  private readonly now: () => Date;
  private readonly maxNewChats: number;

  constructor(
    private readonly database: AppDatabase,
    private readonly accounts: AgentAccountService,
    private readonly approvals: Pick<ApprovalService, "awaitCodexAppServerDecision" | "closeChatApprovals"> & Partial<Pick<ApprovalService, "awaitCodexUserInput">>,
    private readonly credentialVault: Pick<CredentialVault, "withMcpEnvironment"> | undefined,
    private readonly callbacks: CodexStructuredTransportCallbacks,
    private readonly options: CodexStructuredTransportOptions,
  ) {
    this.now = options.now ?? (() => new Date());
    this.maxNewChats = Math.min(20, Math.max(0, Math.trunc(options.maxNewChats ?? 0)));
  }

  // 서버 재시작 중 turn/start 응답을 기다리던 요청은 전달 여부를 알 수 없으므로 재전송하지 않는다.
  // ACK까지 받은 진행 중 turn도 app-server child와 함께 관찰 채널이 끊겼으므로, 완료를 추정해 새 입력을
  // 받지 않고 운영자가 history/공급자 상태를 대조할 때까지 확인 필요 상태로 잠근다.
  recoverInterruptedDeliveries(): number {
    const dispatching = this.database.prepare(`SELECT command_id, chat_id FROM codex_structured_delivery_receipts
      WHERE state = 'dispatching'`).all() as Array<{ command_id: string; chat_id: number }>;
    const accepted = this.database.prepare(`SELECT chat_id FROM codex_structured_transports
      WHERE state = 'turn_accepted'`).all() as Array<{ chat_id: number }>;
    if (!dispatching.length && !accepted.length) return 0;
    const at = this.now().toISOString();
    this.database.transaction(() => {
      for (const row of dispatching) {
        this.database.prepare(`UPDATE codex_structured_delivery_receipts
          SET state='delivery_unknown', error_code='server_restart_before_turn_ack', updated_at=? WHERE command_id=?`)
          .run(at, row.command_id);
        this.database.prepare(`UPDATE codex_structured_transports
          SET state='delivery_unknown', error_code='server_restart_before_turn_ack', updated_at=? WHERE chat_id=?`)
          .run(at, row.chat_id);
      }
      for (const row of accepted) {
        this.database.prepare(`UPDATE codex_structured_transports
          SET state='error', error_code='server_restart_after_turn_ack_requires_reconciliation', updated_at=? WHERE chat_id=?`)
          .run(at, row.chat_id);
      }
    })();
    const affected = new Set([...dispatching.map((row) => row.chat_id), ...accepted.map((row) => row.chat_id)]);
    for (const chatId of affected) {
      this.callbacks.onBusy(chatId, false);
      this.callbacks.onStatus(chatId, "error", phrase("서버 재시작으로 응답이 끊겼습니다. 대화를 확인한 뒤 '세션 시작'을 누르면 이어서 쓸 수 있습니다."));
    }
    return affected.size;
  }

  // app-server 전용 모드를 끈 설치본에서, 그 모드로 배정된 채팅을 실제 CLI 터미널로 돌려보낸다(#246).
  // 예전 Windows 기본값이 이 모드였다. 대화 번호는 채팅에 남아 있어 CLI가 같은 대화를 이어 연다.
  releaseAppServerOnly(): number {
    if (this.options.appServerOnly) return 0;
    return this.database.prepare(`UPDATE codex_structured_transports SET state='fallback_tui', fallback_reason='terminal_available', current_turn_id=NULL, updated_at=?
      WHERE cohort='app-server-only' AND state<>'fallback_tui'`).run(this.now().toISOString()).changes;
  }

  // 이미 배정된 채팅은 계속 같은 transport를 사용한다. 새 배정은 flag, cohort, quota, 두 shadow gate,
  // 신규/무기록 Codex 채팅 조건이 모두 맞을 때만 원자적으로 이루어진다.
  claimOrOwn(chatId: number): boolean {
    const existing = this.row(chatId);
    if (this.options.appServerOnly) return this.claimAppServerOnly(chatId, existing);
    if (existing) return existing.state !== "fallback_tui";
    if (!this.options.enabled || !this.options.cohort || this.maxNewChats < 1) return false;
    if (!candidateEligible(this.options.readiness.snapshot())) return false;
    const chat = this.database.prepare(`SELECT provider, provider_session_id, history_file, status FROM chats WHERE id=?`)
      .get(chatId) as { provider: string; provider_session_id: string | null; history_file: string | null; status: string } | undefined;
    if (!chat || chat.provider !== "codex" || chat.provider_session_id || chat.history_file || !["starting", "stopped"].includes(chat.status)) return false;
    const at = this.now().toISOString();
    return this.database.transaction(() => {
      const count = (this.database.prepare("SELECT COUNT(*) AS count FROM codex_structured_transports WHERE cohort=?")
        .get(this.options.cohort) as { count: number }).count;
      if (count >= this.maxNewChats) return false;
      return this.database.prepare(`INSERT OR IGNORE INTO codex_structured_transports(
        chat_id, cohort, state, assigned_at, updated_at
      ) VALUES (?, ?, 'assigned', ?, ?)`).run(chatId, this.options.cohort, at, at).changes === 1;
    })();
  }

  // app-server 전용 설치본: Codex 채팅이면 기록 유무와 상관없이 배정하고, 예전 TUI fallback 표시도 되돌린다.
  private claimAppServerOnly(chatId: number, existing: TransportRow | undefined): boolean {
    const chat = this.database.prepare("SELECT provider FROM chats WHERE id=?").get(chatId) as { provider: string } | undefined;
    if (!chat || chat.provider !== "codex") return false;
    const at = this.now().toISOString();
    if (existing) {
      if (existing.state === "fallback_tui") {
        this.database.prepare("UPDATE codex_structured_transports SET state='assigned', fallback_reason=NULL, updated_at=? WHERE chat_id=?").run(at, chatId);
      }
      return true;
    }
    this.database.prepare(`INSERT OR IGNORE INTO codex_structured_transports(chat_id, cohort, state, assigned_at, updated_at)
      VALUES (?, 'app-server-only', 'assigned', ?, ?)`).run(chatId, at, at);
    return true;
  }

  owns(chatId: number): boolean {
    const row = this.row(chatId);
    return Boolean(row && row.state !== "fallback_tui");
  }

  // 전송 시 구조화 경로를 쓸지 정한다. 앱 서버 전용(Windows)은 아직 배정 안 된 채팅(Codex 앱에서 만든 외부 채팅 등)도
  // 여기서 배정한다. owns()만 보면 TUI 경로로 가서, start()가 앱 서버를 비동기로 띄운 뒤 없는 터미널을 15초 기다리다 실패했다.
  ownsForSend(chatId: number): boolean {
    return this.options.appServerOnly ? this.claimOrOwn(chatId) : this.owns(chatId);
  }

  state(chatId: number): { transport: "app_server" | "tui"; state: string; cohort: string | null } {
    const row = this.row(chatId);
    return row && row.state !== "fallback_tui"
      ? { transport: "app_server", state: row.state, cohort: row.cohort }
      : { transport: "tui", state: row?.state ?? "default", cohort: row?.cohort ?? null };
  }

  start(chatId: number): Promise<void> {
    if (!this.owns(chatId)) return Promise.reject(new CodexStructuredPreDeliveryError());
    return this.ensureConnected(chatId);
  }

  async send(chatId: number, commandId: string, content: string): Promise<string> {
    let session: StructuredSession;
    try {
      await this.ensureConnected(chatId);
      session = this.sessions.get(chatId)!;
    } catch (error) {
      if (error instanceof CodexStructuredPreDeliveryError) throw error;
      // 앱 서버 전용은 TUI로 되돌릴 수 없으므로 실제 연결 오류를 그대로 알린다(감싸면 없는 TUI를 기다리다 시간 초과로 가려진다).
      if (this.options.appServerOnly) throw error;
      throw new CodexStructuredPreDeliveryError();
    }
    const existing = this.database.prepare("SELECT state FROM codex_structured_delivery_receipts WHERE command_id=?")
      .get(commandId) as { state: string } | undefined;
    if (existing) {
      if (existing.state === "accepted") return content;
      throw new PromptDeliveryUnknownError("동일 구조화 명령의 전달 상태를 자동 재시도할 수 없습니다.", contentHash(content));
    }
    const row = this.requireRow(chatId);
    if (row.current_turn_id || row.state === "turn_accepted") {
      throw new TextError("Codex 구조화 채팅이 응답 중입니다. 완료 후 다음 메시지를 보내주세요.");
    }
    const at = this.now().toISOString();
    this.database.prepare(`INSERT INTO codex_structured_delivery_receipts(
      command_id, chat_id, thread_id, state, created_at, updated_at
    ) VALUES (?, ?, ?, 'dispatching', ?, ?)`).run(commandId, chatId, row.thread_id, at, at);
    this.database.prepare(`UPDATE codex_structured_transports SET last_command_id=?, updated_at=? WHERE chat_id=?`)
      .run(commandId, at, chatId);
    const chat = this.chat(chatId);
    const profile = projectProfileLaunch(chat.preset_config_json, chat.workspace_path);
    const turnModel = profile?.model ?? codexModelId(chat.model);
    const turnEffort = codexReasoningEffort(chat.model);
    try {
      // 이 호출을 시작한 뒤에는 응답 유실과 미수락을 구분할 수 없으므로 어떤 오류도 TUI fallback하지 않는다.
      const receipt = await session.adapter.send(commandId, content, { model: turnModel, effort: turnEffort });
      const acceptedAt = receipt.acceptedAt || this.now().toISOString();
      this.database.transaction(() => {
        this.database.prepare(`UPDATE codex_structured_delivery_receipts
          SET thread_id=?, turn_id=?, state='accepted', accepted_at=?, updated_at=? WHERE command_id=? AND state='dispatching'`)
          .run(receipt.threadId, receipt.turnId, acceptedAt, acceptedAt, commandId);
        this.database.prepare(`UPDATE codex_structured_transports
          SET state='turn_accepted', thread_id=?, current_turn_id=?, error_code=NULL, updated_at=? WHERE chat_id=?`)
          .run(receipt.threadId, receipt.turnId, acceptedAt, chatId);
      })();
      this.callbacks.onBusy(chatId, true);
      return content;
    } catch (error) {
      const code = safeErrorCode(error);
      const failedAt = this.now().toISOString();
      this.database.transaction(() => {
        this.database.prepare(`UPDATE codex_structured_delivery_receipts
          SET state='delivery_unknown', error_code=?, updated_at=? WHERE command_id=? AND state='dispatching'`)
          .run(code, failedAt, commandId);
        this.database.prepare(`UPDATE codex_structured_transports
          SET state='delivery_unknown', error_code=?, updated_at=? WHERE chat_id=?`)
          .run(code, failedAt, chatId);
      })();
      this.callbacks.onStatus(chatId, "error", phrase("메시지가 전달됐는지 확인하지 못해 다시 보내지 않았습니다. 대화를 확인한 뒤 '세션 시작'을 눌러 주세요."));
      throw new PromptDeliveryUnknownError(
        "Codex에 turn 시작을 요청했지만 ACK를 확인하지 못했습니다. 자동 재전송하지 않고 확인 필요 상태로 보존했습니다.",
        contentHash(content),
      );
    }
  }

  async interrupt(chatId: number): Promise<void> {
    await this.ensureConnected(chatId);
    const row = this.requireRow(chatId);
    if (!row.current_turn_id) throw new TextError("중단할 Codex 구조화 turn이 없습니다.");
    await this.sessions.get(chatId)!.adapter.interrupt(row.current_turn_id);
  }

  stop(chatId: number): void {
    this.sessions.get(chatId)?.adapter.close();
    this.sessions.delete(chatId);
    const at = this.now().toISOString();
    const row = this.requireRow(chatId);
    const needsReconciliation = ["delivery_unknown", "error"].includes(row.state);
    if (!needsReconciliation) {
      this.database.prepare(`UPDATE codex_structured_transports
        SET state='stopped', current_turn_id=NULL, updated_at=? WHERE chat_id=? AND state <> 'fallback_tui'`).run(at, chatId);
    }
    this.approvals.closeChatApprovals(chatId, "Codex 구조화 세션이 종료되어 자동으로 정리되었습니다.");
    this.callbacks.onBusy(chatId, false);
    this.callbacks.onStatus(chatId, needsReconciliation ? "error" : "stopped",
      needsReconciliation ? phrase("메시지 처리 여부를 확인하지 못했습니다. 대화를 확인한 뒤 '세션 시작'을 눌러 주세요.") : null);
  }

  close(): void {
    for (const session of this.sessions.values()) session.adapter.close();
    this.sessions.clear();
  }

  private ensureConnected(chatId: number): Promise<void> {
    const live = this.sessions.get(chatId);
    if (live) return live.connecting;
    const row = this.requireRow(chatId);
    if (["delivery_unknown", "error"].includes(row.state)) {
      return Promise.reject(new TextError("앞선 메시지의 처리 여부를 확인하지 못했습니다. 대화를 확인한 뒤 '세션 시작'을 누르면 이어서 쓸 수 있습니다."));
    }
    const chat = this.chat(chatId);
    const adapter: CodexStructuredSessionAdapter = new CodexStructuredSessionAdapter(
      this.options.connector,
      (event) => this.observeEvent(event),
      this.now,
      (request: CodexStructuredApprovalRequest) => this.approvals.awaitCodexAppServerDecision(request),
      () => this.callbacks.onHistorySignal(),
      this.approvals.awaitCodexUserInput
        ? (request: CodexStructuredUserInputRequest) => this.approvals.awaitCodexUserInput!(request)
        : undefined,
      () => this.handleDisconnect(chatId, adapter),
    );
    const at = this.now().toISOString();
    this.database.prepare("UPDATE codex_structured_transports SET state='connecting', updated_at=? WHERE chat_id=?")
      .run(at, chatId);
    this.callbacks.onStatus(chatId, row.thread_id || chat.provider_session_id ? "resuming" : "starting", null);
    const connect = async (): Promise<void> => {
      try {
        const account = this.accounts.resolveForChat("codex", chat.account_id);
        const accountEnvironment = this.accounts.environment(account);
        const open = (mcpEnvironment: Record<string, string>) => {
          const profile = projectProfileLaunch(chat.preset_config_json, chat.workspace_path);
          if (profile && (profile.additionalWritePaths.length || profile.allowedTools.length || profile.disallowedTools.length || profile.reasoningEffort)) {
            throw new TextError("Codex app-server 후보는 이 project profile 실행 옵션을 아직 안전하게 적용할 수 없습니다.");
          }
          const input = {
            chatId,
            cwd: chat.workspace_path,
            environment: { ...accountEnvironment, ...mcpEnvironment, WEB_AGENT_MANAGER_CHAT_ID: String(chatId), ...this.options.callers?.environment(chatId) },
            args: this.options.callers ? chatCallerArgs("codex", accountEnvironment) : [],
            model: profile?.model ?? codexModelId(chat.model),
            approvalPolicy: profile?.approvalMode ?? "on-request" as const,
            sandbox: profile?.sandbox ?? "workspace-write" as const,
          };
          const threadId = row.thread_id ?? chat.provider_session_id;
          return threadId ? adapter.resume({ ...input, threadId }) : adapter.start(input);
        };
        const handle = this.credentialVault
          ? await this.credentialVault.withMcpEnvironment("codex", chat.project_id, `chat:${chatId}:app-server`, open)
          : await open({});
        const connectedAt = this.now().toISOString();
        this.database.transaction(() => {
          this.database.prepare(`UPDATE codex_structured_transports SET
            state='active', thread_id=?, current_turn_id=NULL, connected_at=COALESCE(connected_at, ?), error_code=NULL, updated_at=?
            WHERE chat_id=?`).run(handle.threadId, connectedAt, connectedAt, chatId);
          this.database.prepare("UPDATE chats SET provider_session_id=?, status='running', last_error=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?")
            .run(handle.threadId, chatId);
        })();
        this.callbacks.onStatus(chatId, "running", null);
      } catch (error) {
        adapter.close();
        this.sessions.delete(chatId);
        const current = this.requireRow(chatId);
        const hasDelivery = Boolean(this.database.prepare("SELECT 1 FROM codex_structured_delivery_receipts WHERE chat_id=? LIMIT 1").get(chatId));
        if (this.options.appServerOnly && !current.current_turn_id) {
          // TUI로 되돌릴 수 없으므로 배정 상태로 남겨 다음 시작·전송 때 다시 연결을 시도한다.
          const failedAt = this.now().toISOString();
          const message = error instanceof Error ? error.message : String(error);
          this.database.prepare("UPDATE codex_structured_transports SET state='assigned', error_code=?, updated_at=? WHERE chat_id=?")
            .run(safeErrorCode(error), failedAt, chatId);
          this.callbacks.onStatus(chatId, "stopped", `Codex app-server에 연결하지 못했습니다: ${message}`, phrase("Codex app-server에 연결하지 못했습니다: {message}", { message: errorValue(error) }));
          throw new TextError("Codex app-server에 연결하지 못했습니다. Codex CLI 설치·로그인을 확인하세요. ({message})", { message });
        }
        if (!hasDelivery && !current.current_turn_id) {
          const failedAt = this.now().toISOString();
          this.database.prepare(`UPDATE codex_structured_transports SET
            state='fallback_tui', fallback_reason='connect_failed_before_delivery', error_code=?, updated_at=? WHERE chat_id=?`)
            .run(safeErrorCode(error), failedAt, chatId);
          this.callbacks.onStatus(chatId, "stopped", null);
          throw new CodexStructuredPreDeliveryError();
        }
        const failedAt = this.now().toISOString();
        this.database.prepare("UPDATE codex_structured_transports SET state='error', error_code=?, updated_at=? WHERE chat_id=?")
          .run(safeErrorCode(error), failedAt, chatId);
        this.callbacks.onStatus(chatId, "error", phrase("Codex 구조화 세션 연결을 복구하지 못했습니다."));
        throw error;
      }
    };
    const connecting = connect();
    this.sessions.set(chatId, { adapter, connecting });
    return connecting;
  }

  // app-server가 예기치 않게 끝나면 죽은 연결을 버린다. 다음 전송 때 같은 thread를 새 연결로 이어간다(#110).
  private handleDisconnect(chatId: number, adapter: CodexStructuredSessionAdapter): void {
    const row = this.row(chatId);
    // 연결 중에 끊긴 경우는 connect()의 오류 처리가 맡는다.
    if (!row || row.state === "connecting" || this.sessions.get(chatId)?.adapter !== adapter) return;
    const interrupted = Boolean(row.current_turn_id);
    if (interrupted) {
      this.observeEvent({
        schemaVersion: 1, id: `disconnect:${row.current_turn_id}`, provider: "codex", chatId, sessionId: row.thread_id, turnId: row.current_turn_id,
        type: "turn.failed", source: "provider_api", observedAt: this.now().toISOString(), payload: { reason: "app_server_exited" },
      });
    }
    this.sessions.delete(chatId);
    adapter.close();
    this.database.prepare("UPDATE codex_structured_transports SET state='stopped', current_turn_id=NULL, updated_at=? WHERE chat_id=? AND state <> 'delivery_unknown'")
      .run(this.now().toISOString(), chatId);
    this.approvals.closeChatApprovals(chatId, "Codex app-server가 종료되어 자동으로 정리되었습니다.");
    this.callbacks.onBusy(chatId, false);
    this.callbacks.onStatus(chatId, "stopped", interrupted ? phrase("Codex app-server가 종료되어 응답이 중단되었습니다. 메시지를 보내면 다시 연결합니다.") : null);
  }

  // 사용자가 화면에서 직접 다시 시작했을 때만 확인 필요 상태를 푼다. 불확실한 메시지는 다시 보내지 않고 기록도 그대로 둔다(#110).
  acknowledge(chatId: number): void {
    this.database.prepare(`UPDATE codex_structured_transports SET state='stopped', current_turn_id=NULL, error_code=NULL, updated_at=?
      WHERE chat_id=? AND state IN ('delivery_unknown', 'error')`).run(this.now().toISOString(), chatId);
  }

  private observeEvent(event: NormalizedAgentEvent): void {
    const row = this.row(event.chatId);
    if (!row || (event.sessionId && row.thread_id && event.sessionId !== row.thread_id)) return;
    this.callbacks.onEvent(event);
    const at = event.observedAt;
    if (event.type === "prompt.started") {
      this.database.prepare(`UPDATE codex_structured_transports
        SET state='turn_accepted', current_turn_id=COALESCE(?, current_turn_id), updated_at=? WHERE chat_id=?`)
        .run(event.turnId, at, event.chatId);
      this.callbacks.onBusy(event.chatId, true);
    }
    if (["turn.completed", "turn.failed", "turn.interrupted"].includes(event.type)) {
      const state = event.type === "turn.completed" ? "completed" : event.type === "turn.failed" ? "failed" : "interrupted";
      this.database.transaction(() => {
        if (event.turnId) this.database.prepare(`UPDATE codex_structured_delivery_receipts
          SET state=?, terminal_at=?, updated_at=? WHERE chat_id=? AND turn_id=? AND state='accepted'`)
          .run(state, at, at, event.chatId, event.turnId);
        this.database.prepare(`UPDATE codex_structured_transports
          SET state='active', current_turn_id=NULL, updated_at=? WHERE chat_id=? AND state <> 'delivery_unknown'`)
          .run(at, event.chatId);
      })();
      // app-server는 턴이 끝나면 답을 기다리던 요청을 거둔다. 시간을 두지 않고 기다리므로 카드도 여기서 닫는다(#432).
      this.approvals.closeChatApprovals(event.chatId, "Codex 턴이 끝나 자동으로 정리되었습니다.", "app_server_");
      this.callbacks.onBusy(event.chatId, false);
      this.callbacks.onHistorySignal();
      // 터미널이 없는 app-server 채팅은 실패 사유를 채팅 오류로 보여주고, 다음 턴이 성공하면 지운다(#143).
      const reason = event.type === "turn.failed" ? this.sessions.get(event.chatId)?.adapter.takeTurnError(event.chatId) : undefined;
      const failure = event.type === "turn.failed" ? codexTurnFailure(reason) : null;
      const previous = this.database.prepare("SELECT last_error AS error FROM chats WHERE id=?").get(event.chatId) as { error: string | null } | undefined;
      if (failure || previous?.error) this.callbacks.onStatus(event.chatId, "running", failure && plainText(failure), failure && typeof failure !== "string" ? failure : undefined);
    }
    if (event.type === "session.ended") {
      this.callbacks.onStatus(event.chatId, "stopped", null);
      this.callbacks.onBusy(event.chatId, false);
    }
  }

  private row(chatId: number): TransportRow | undefined {
    return this.database.prepare("SELECT * FROM codex_structured_transports WHERE chat_id=?").get(chatId) as TransportRow | undefined;
  }

  private requireRow(chatId: number): TransportRow {
    const row = this.row(chatId);
    if (!row) throw new CodexStructuredPreDeliveryError();
    return row;
  }

  private chat(chatId: number): StructuredChatRow {
    const chat = this.database.prepare(`SELECT c.*, COALESCE(c.worktree_path, p.path) AS workspace_path
      FROM chats c JOIN projects p ON p.id=c.project_id WHERE c.id=?`).get(chatId) as StructuredChatRow | undefined;
    if (!chat || chat.provider !== "codex") throw new TextError("Codex 구조화 채팅을 찾을 수 없습니다.");
    return chat;
  }
}
