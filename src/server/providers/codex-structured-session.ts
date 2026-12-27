import crypto from "node:crypto";
import type { NormalizedAgentEvent, NormalizedAgentEventType } from "../../shared/provider-runtime";
import { CodexAppServerClient, codexAppServerClientVersion, type CodexAppServerNotification, type CodexAppServerRequestId } from "./codex-app-server";

export type CodexApprovalPolicy = "untrusted" | "on-request" | "never";
export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export interface CodexStructuredSessionInput {
  chatId: number;
  cwd: string;
  environment?: Record<string, string>;
  args?: string[];
  model?: string | null;
  approvalPolicy?: CodexApprovalPolicy;
  sandbox?: CodexSandboxMode;
  developerInstructions?: string | null;
}

export interface CodexStructuredSessionHandle {
  chatId: number;
  threadId: string;
}

export interface CodexStructuredDeliveryReceipt {
  commandId: string;
  threadId: string;
  turnId: string;
  acceptedAt: string;
}

export type CodexStructuredApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";

export interface CodexStructuredApprovalRequest {
  requestId: CodexAppServerRequestId;
  chatId: number;
  requestType: "command_execution" | "file_change";
  threadId: string;
  turnId: string;
  itemId: string;
  availableDecisions: CodexStructuredApprovalDecision[];
  manualOnly?: boolean;
  // 승인 카드에 보여줄 명령이나 바꿀 파일. 받지 못했으면 없다.
  detail?: Record<string, unknown>;
}

export interface CodexStructuredUserInputOption {
  label: string;
  description: string;
}

export interface CodexStructuredUserInputQuestion {
  id: string;
  header: string;
  question: string;
  isOther?: boolean;
  isSecret?: boolean;
  options: CodexStructuredUserInputOption[] | null;
}

export interface CodexStructuredUserInputRequest {
  requestId: CodexAppServerRequestId;
  chatId: number;
  threadId: string;
  turnId: string;
  itemId: string;
  isBlocking: boolean;
  questions: CodexStructuredUserInputQuestion[];
}

export interface CodexStructuredUserInputResponse {
  answers: Record<string, { answers: string[] }>;
}

export interface CodexStructuredClient {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  close(): void;
}

export type CodexStructuredConnector = (options: {
  environment: Record<string, string>;
  args?: string[];
  onNotification: (notification: CodexAppServerNotification) => void;
  onServerRequest: (request: { id: CodexAppServerRequestId; method: string; params: unknown }) => Promise<unknown>;
  onDisconnect?: () => void;
}) => Promise<CodexStructuredClient>;

const defaultConnector: CodexStructuredConnector = async ({ environment, args, onNotification, onServerRequest, onDisconnect }) => CodexAppServerClient.connect({
  environment,
  args,
  clientVersion: codexAppServerClientVersion(),
  onNotification,
  onServerRequest,
  onDisconnect,
});

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? value as Record<string, unknown> : null;
}

function idFromResult(result: unknown, container: "thread" | "turn"): string {
  const id = object(object(result)?.[container])?.id;
  if (typeof id !== "string" || !id) throw new Error(`Codex app-server ${container} 응답에 ID가 없습니다.`);
  return id;
}

// app-server session/turn 쓰기 계약을 캡슐화한다. limited 후보 transport가 사용하며,
// browser/web API가 이 class를 직접 생성하는 경로는 없다.
// 승인 카드에 보여주지 않아도 되는 값. 식별자이거나, 명령을 풀어 쓴 것이거나, WAM이 보내지 않는 선택지에만 쓰인다.
// 여기에 없는 값은 새로 생긴 것이라도 카드에 보여준다.
const HIDDEN_APPROVAL_PARAMS = new Set(["threadId", "turnId", "itemId", "approvalId", "startedAtMs", "availableDecisions", "kind", "commandActions", "proposedExecpolicyAmendment", "proposedNetworkPolicyAmendments"]);

export class CodexStructuredSessionAdapter {
  private client: CodexStructuredClient | undefined;
  private handle: CodexStructuredSessionHandle | undefined;

  constructor(
    private readonly connector: CodexStructuredConnector = defaultConnector,
    private readonly onEvent?: (event: NormalizedAgentEvent) => void,
    private readonly now: () => Date = () => new Date(),
    private readonly approvalDecider?: (request: CodexStructuredApprovalRequest) => Promise<CodexStructuredApprovalDecision>,
    // assistant delta 본문을 WAM 원장에 복제하지 않고 Codex JSONL 동기화만 앞당기는 신호다.
    private readonly onHistorySignal?: () => void,
    private readonly userInputHandler?: (request: CodexStructuredUserInputRequest) => Promise<CodexStructuredUserInputResponse>,
    private readonly onDisconnect?: () => void,
  ) {}

  async start(input: CodexStructuredSessionInput): Promise<CodexStructuredSessionHandle> {
    this.assertDisconnected();
    this.client = await this.connector({
      environment: input.environment ?? {},
      ...(input.args?.length ? { args: input.args } : {}),
      onNotification: (notification) => this.observe(input.chatId, notification),
      onServerRequest: (request) => this.handleServerRequest(input.chatId, request),
      onDisconnect: () => this.onDisconnect?.(),
    });
    try {
      const result = await this.client.request("thread/start", {
        cwd: input.cwd,
        ...(input.model ? { model: input.model } : {}),
        ...(input.approvalPolicy ? { approvalPolicy: input.approvalPolicy } : {}),
        ...(input.sandbox ? { sandbox: input.sandbox } : {}),
        ...(input.developerInstructions ? { developerInstructions: input.developerInstructions } : {}),
        ephemeral: false,
      });
      this.handle = { chatId: input.chatId, threadId: idFromResult(result, "thread") };
      return this.handle;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  async resume(input: CodexStructuredSessionInput & { threadId: string }): Promise<CodexStructuredSessionHandle> {
    this.assertDisconnected();
    this.client = await this.connector({
      environment: input.environment ?? {},
      ...(input.args?.length ? { args: input.args } : {}),
      onNotification: (notification) => this.observe(input.chatId, notification),
      onServerRequest: (request) => this.handleServerRequest(input.chatId, request),
      onDisconnect: () => this.onDisconnect?.(),
    });
    try {
      const result = await this.client.request("thread/resume", {
        threadId: input.threadId,
        cwd: input.cwd,
        ...(input.model ? { model: input.model } : {}),
        ...(input.approvalPolicy ? { approvalPolicy: input.approvalPolicy } : {}),
        ...(input.sandbox ? { sandbox: input.sandbox } : {}),
        ...(input.developerInstructions ? { developerInstructions: input.developerInstructions } : {}),
        excludeTurns: true,
      });
      const threadId = idFromResult(result, "thread");
      if (threadId !== input.threadId) throw new Error("Codex app-server가 다른 thread ID를 반환했습니다.");
      this.handle = { chatId: input.chatId, threadId };
      return this.handle;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  async send(commandId: string, content: string, options?: { model?: string | null; effort?: string | null }): Promise<CodexStructuredDeliveryReceipt> {
    const { client, handle } = this.assertConnected();
    const result = await client.request("turn/start", {
      threadId: handle.threadId,
      clientUserMessageId: commandId,
      input: [{ type: "text", text: content, text_elements: [] }],
      ...(options?.model ? { model: options.model } : {}),
      ...(options?.effort ? { effort: options.effort } : {}),
    });
    return {
      commandId,
      threadId: handle.threadId,
      turnId: idFromResult(result, "turn"),
      acceptedAt: this.now().toISOString(),
    };
  }

  async interrupt(turnId: string): Promise<void> {
    const { client, handle } = this.assertConnected();
    await client.request("turn/interrupt", { threadId: handle.threadId, turnId });
  }

  close(): void {
    this.client?.close();
    this.client = undefined;
    this.handle = undefined;
  }

  currentHandle(): CodexStructuredSessionHandle | null {
    return this.handle ?? null;
  }

  private readonly turnErrors = new Map<number, string>();
  // 파일 변경 승인 요청에는 바꿀 내용이 없어, 먼저 온 항목 알림에서 기억해 둔다.
  private readonly fileChanges = new Map<string, unknown>();

  // 마지막으로 실패한 턴의 사유를 한 번만 꺼낸다(없으면 빈 문자열이나 undefined).
  takeTurnError(chatId: number): string | undefined {
    const message = this.turnErrors.get(chatId);
    this.turnErrors.delete(chatId);
    return message;
  }

  private observe(chatId: number, notification: CodexAppServerNotification): void {
    const params = object(notification.params);
    if (!params) return;
    if (notification.method === "item/agentMessage/delta" || notification.method === "item/completed" || notification.method === "turn/completed") {
      this.onHistorySignal?.();
    }
    const thread = object(params.thread);
    const turn = object(params.turn);
    const threadId = typeof params.threadId === "string" ? params.threadId : typeof thread?.id === "string" ? thread.id : null;
    const turnId = typeof params.turnId === "string" ? params.turnId : typeof turn?.id === "string" ? turn.id : null;
    let type: NormalizedAgentEventType | null = null;
    if (notification.method === "thread/started") type = "session.started";
    else if (notification.method === "thread/closed") type = "session.ended";
    else if (notification.method === "turn/started") type = "prompt.started";
    else if (notification.method === "turn/completed") {
      const status = turn?.status;
      type = status === "failed" ? "turn.failed" : status === "interrupted" ? "turn.interrupted" : "turn.completed";
    } else if (notification.method === "item/started" || notification.method === "item/completed") {
      const item = object(params.item);
      const itemType = item?.type;
      if (itemType === "commandExecution" || itemType === "fileChange" || itemType === "mcpToolCall" || itemType === "dynamicToolCall") {
        type = notification.method === "item/started" ? "tool.started" : "tool.completed";
      }
    }
    const started = notification.method === "item/started" ? object(params.item) : null;
    if (started?.type === "fileChange" && typeof started.id === "string") this.fileChanges.set(started.id, started.changes);
    if (notification.method === "turn/completed") this.fileChanges.clear();
    if (!type) return;
    // 실패 사유(예: 401 인증 없음)는 공통 이벤트·저널에 넣지 않고 따로 보관해, 전송 계층이 채팅 오류로만 쓴다(#143).
    if (type === "turn.failed") {
      const message = object(turn?.error)?.message;
      this.turnErrors.set(chatId, typeof message === "string" ? message.slice(0, 500) : "");
    }
    this.onEvent?.({
      schemaVersion: 1,
      id: crypto.randomUUID(),
      provider: "codex",
      chatId,
      sessionId: threadId,
      turnId,
      type,
      source: "provider_api",
      observedAt: this.now().toISOString(),
      payload: {
        method: notification.method,
        ...(turn && typeof turn.status === "string" ? { status: turn.status } : {}),
        ...(object(params.item) && typeof object(params.item)?.type === "string" ? { itemType: object(params.item)!.type } : {}),
      },
    });
  }

  // 실행·파일 변경 및 인터랙티브 질문(item/tool/requestUserInput)을 웹 승인·질문 경로로 연결한다.
  private async handleServerRequest(
    chatId: number,
    request: { id: CodexAppServerRequestId; method: string; params: unknown },
  ): Promise<{ decision: CodexStructuredApprovalDecision } | CodexStructuredUserInputResponse> {
    const params = object(request.params);
    if (request.method === "item/tool/requestUserInput") {
      if (!this.userInputHandler) throw new Error("Codex 구조화 질문 handler가 연결되어 있지 않습니다.");
      const threadId = typeof params?.threadId === "string" ? params.threadId : "";
      const turnId = typeof params?.turnId === "string" ? params.turnId : "";
      const itemId = typeof params?.itemId === "string" ? params.itemId : "";
      const rawQuestions = Array.isArray(params?.questions) ? params.questions : [];
      const questions: CodexStructuredUserInputQuestion[] = rawQuestions
        .map((entry): CodexStructuredUserInputQuestion | null => {
          const item = object(entry);
          const id = typeof item?.id === "string" ? item.id : "";
          const question = typeof item?.question === "string" ? item.question : "";
          const header = typeof item?.header === "string" ? item.header : "";
          if (!id || !question) return null;
          const options = Array.isArray(item?.options)
            ? item.options
              .map((opt) => {
                const o = object(opt);
                return typeof o?.label === "string"
                  ? { label: o.label, description: typeof o.description === "string" ? o.description : "" }
                  : null;
              })
              .filter((opt): opt is CodexStructuredUserInputOption => opt !== null)
            : null;
          return {
            id,
            header,
            question,
            isOther: Boolean(item?.isOther),
            isSecret: Boolean(item?.isSecret),
            options,
          };
        })
        .filter((entry): entry is CodexStructuredUserInputQuestion => entry !== null);
      if (!threadId || !turnId || !itemId || !questions.length) {
        throw new Error("Codex 구조화 질문 요청 형식이 올바르지 않습니다.");
      }
      if (this.handle && threadId !== this.handle.threadId) throw new Error("다른 Codex thread의 질문 요청입니다.");
      return this.userInputHandler({
        requestId: request.id,
        chatId,
        threadId,
        turnId,
        itemId,
        isBlocking: params?.isBlocking !== false,
        questions,
      });
    }
    if (!this.approvalDecider) throw new Error("Codex 구조화 승인 handler가 연결되어 있지 않습니다.");
    const requestType = request.method === "item/commandExecution/requestApproval"
      ? "command_execution"
      : request.method === "item/fileChange/requestApproval" ? "file_change" : null;
    if (!params || !requestType) throw new Error(`지원하지 않는 Codex app-server 요청입니다: ${request.method}`);
    const threadId = typeof params.threadId === "string" ? params.threadId : "";
    const turnId = typeof params.turnId === "string" ? params.turnId : "";
    const itemId = typeof params.itemId === "string" ? params.itemId : "";
    if (!threadId || !turnId || !itemId) throw new Error("Codex 구조화 승인 요청 식별자가 불완전합니다.");
    if (this.handle && threadId !== this.handle.threadId) throw new Error("다른 Codex thread의 승인 요청입니다.");
    const supported: CodexStructuredApprovalDecision[] = ["accept", "acceptForSession", "decline", "cancel"];
    const advertised = Array.isArray(params.availableDecisions)
      ? params.availableDecisions.filter((value): value is CodexStructuredApprovalDecision => typeof value === "string" && supported.includes(value as CodexStructuredApprovalDecision))
      : [];
    const availableDecisions = params.availableDecisions == null ? supported : advertised;
    if (!availableDecisions.length) throw new Error("지원하는 Codex 승인 선택지가 없습니다.");
    const changes = Array.isArray(params.changes) ? params.changes : this.fileChanges.get(itemId);
    const subject = requestType === "command_execution" ? { command: params.command } : { changes: Array.isArray(changes) && changes.length ? changes : undefined };
    const detail = Object.fromEntries(Object.entries({ ...subject, grantRoot: params.grantRoot, cwd: params.cwd, reason: params.reason, ...Object.fromEntries(Object.entries(params).filter(([name]) => !HIDDEN_APPROVAL_PARAMS.has(name) && !(name in subject))) }).filter(([, value]) => value != null && value !== ""));
    const approval: CodexStructuredApprovalRequest = {
      requestId: request.id,
      chatId,
      requestType,
      threadId,
      turnId,
      itemId,
      availableDecisions,
      ...(requestType === "command_execution" && params.kind != null && params.kind !== "command" && params.kind !== "humanCommand" ? { manualOnly: true } : {}),
      ...("command" in detail || "changes" in detail ? { detail } : {}),
    };
    this.emitApprovalEvent(approval, "approval.requested");
    const decision = await this.approvalDecider(approval);
    if (!supported.includes(decision) || !availableDecisions.includes(decision)) throw new Error("허용되지 않은 Codex 구조화 승인 결정입니다.");
    this.emitApprovalEvent(approval, "approval.resolved", decision);
    return { decision };
  }

  private emitApprovalEvent(
    request: CodexStructuredApprovalRequest,
    type: "approval.requested" | "approval.resolved",
    decision?: CodexStructuredApprovalDecision,
  ): void {
    this.onEvent?.({
      schemaVersion: 1,
      id: crypto.randomUUID(),
      provider: "codex",
      chatId: request.chatId,
      sessionId: request.threadId,
      turnId: request.turnId,
      type,
      source: "provider_api",
      observedAt: this.now().toISOString(),
      payload: {
        requestId: String(request.requestId),
        requestType: request.requestType,
        itemId: request.itemId,
        availableDecisions: request.availableDecisions,
        ...(decision ? { decision } : {}),
      },
    });
  }

  private assertDisconnected(): void {
    if (this.client) throw new Error("Codex 구조화 세션이 이미 연결되어 있습니다.");
  }

  private assertConnected(): { client: CodexStructuredClient; handle: CodexStructuredSessionHandle } {
    if (!this.client || !this.handle) throw new Error("Codex 구조화 세션이 연결되어 있지 않습니다.");
    return { client: this.client, handle: this.handle };
  }
}
