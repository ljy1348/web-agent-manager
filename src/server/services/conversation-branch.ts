import crypto from "node:crypto";
import type { AuthUser, ChatRecord, Provider } from "../../shared/types";
import type { AppDatabase } from "../core/database";
import { writeAudit } from "../core/audit";
import type { ProviderAdapter } from "../providers/provider";
import { CodexAppServerClient, codexAppServerClientVersion } from "../providers/codex-app-server";
import type { AgentAccountService } from "./agent-accounts";
import { buildContinuationPrompt, buildContinuationTranscript } from "./chat-continuation";
import { writeChatAttachment } from "./chat-prompt";
import type { HistoryCache } from "./history-cache";
import { inheritedRestrictions, projectProfileLaunch } from "./project-profile-launch";
import { assertProviderEnabled } from "./provider-preferences";
import type { RealtimeHub } from "./realtime";
import { TextError, errorValue } from "../core/text-error";
import { phrase, type Message } from "../../shared/i18n";

interface ChatRowWithWorkspace extends ChatRecord {
  project_path: string;
  workspace_path: string;
  model?: string | null;
  preset_version_id?: number | null;
  preset_config_json?: string | null;
}

export interface CodexBranchClient {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  close(): void;
}

export type CodexBranchClientFactory = (environment: Record<string, string>) => Promise<CodexBranchClient>;

export interface ConversationBranchSessionController {
  isAttached(chatId: number): boolean;
  start(chatId: number, resume?: boolean): void;
  startForked(chatId: number, sourceSessionId: string, newSessionId?: string): void | Promise<void>;
  stop(chatId: number, user: AuthUser | null): Promise<void>;
  triggerRewindTui(chatId: number): Promise<"slash_rewind" | "double_escape">;
}

export interface ForkChatOptions {
  turnId?: string;
  title?: string;
  startImmediately?: boolean;
}

export interface ContinueChatOptions {
  provider: Provider;
  accountId?: number | null;
  instruction?: string;
}

export interface RewindChatOptions {
  beforeTurnId?: string;
  mode?: "revert" | "tui";
}

export interface RewindChatResult {
  rewound: true;
  mode: "revert" | "tui";
  chatId: number;
  beforeTurnId?: string;
  trigger?: "slash_rewind" | "double_escape";
  openTerminal?: boolean;
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function defaultCodexClientFactory(): CodexBranchClientFactory {
  let cachedVersion: string | null = null;
  return async (environment: Record<string, string>) => {
    cachedVersion ??= codexAppServerClientVersion();
    return CodexAppServerClient.connect({
      environment,
      clientVersion: cachedVersion,
      requestTimeoutMs: 20_000,
    });
  };
}

// 공급자 공식 CLI/RPC를 사용해 대화를 네이티브 분기(Fork)하거나 이전 턴으로 되감는다(Rewind).
// JSONL을 임의로 자르는 가짜 복원은 공급자 내부 상태(SQLite/protobuf/체크포인트)와 어긋나므로 사용하지 않는다.
export class ConversationBranchService {
  private readonly adapters: Map<Provider, ProviderAdapter>;
  private readonly connectCodex: CodexBranchClientFactory;

  constructor(
    private readonly database: AppDatabase,
    adapters: ProviderAdapter[],
    private readonly accounts: AgentAccountService,
    private readonly sessions: ConversationBranchSessionController,
    private readonly historyCache: HistoryCache,
    private readonly realtime: Pick<RealtimeHub, "broadcast">,
    connectCodex?: CodexBranchClientFactory,
  ) {
    this.adapters = new Map(adapters.map((adapter) => [adapter.id, adapter]));
    this.connectCodex = connectCodex ?? defaultCodexClientFactory();
  }

  private getChat(chatId: number): ChatRowWithWorkspace {
    const row = this.database.prepare(`
      SELECT c.*, p.path AS project_path, COALESCE(c.worktree_path, p.path) AS workspace_path
      FROM chats c JOIN projects p ON p.id = c.project_id
      WHERE c.id = ?
    `).get(chatId) as ChatRowWithWorkspace | undefined;
    if (!row) {
      throw new TextError("채팅을 찾을 수 없습니다.", {}, 404);
    }
    return row;
  }

  async forkChat(chatId: number, user: AuthUser, options: ForkChatOptions = {}): Promise<ChatRecord> {
    const source = this.getChat(chatId);
    const adapter = this.adapters.get(source.provider);
    if (!adapter) throw new TextError("지원하지 않는 공급자입니다.");
    if (!adapter.supportsFork) {
      throw new TextError("{provider}는 CLI/API 대화 분기를 아직 지원하지 않습니다.", { provider: adapter.displayLabel });
    }
    if (!source.provider_session_id) {
      throw new TextError("분기할 공급자 세션 기록이 아직 없습니다. 대화를 한 번 이상 주고받은 뒤 시도해주세요.");
    }
    if (source.busy) {
      throw new TextError("작업 중인 채팅은 응답이 완료된 뒤 분기할 수 있습니다.");
    }
    const turnId = options.turnId?.trim() || undefined;
    const baseTitle = options.title?.trim() || `${source.title || adapter.displayLabel} (분기)`;
    const title = baseTitle.slice(0, 120);

    if (source.provider === "codex") {
      return this.forkCodexChat(source, user, title, turnId, options.startImmediately !== false);
    }

    if (turnId) {
      throw new TextError("{provider}는 특정 턴 지정 분기를 CLI에서 지원하지 않습니다. 현재 시점 분기만 가능합니다.", { provider: adapter.displayLabel });
    }
    if (!adapter.createForkLaunch && !adapter.forkInTerminal) {
      throw new TextError("{provider} 대화 분기 실행기가 준비되지 않았습니다.", { provider: adapter.displayLabel });
    }

    const newSessionId = adapter.supportsNewSessionId ? crypto.randomUUID() : null;
    const createdId = this.insertForkedChatRow(source, title, newSessionId, null);
    try {
      await this.sessions.startForked(createdId, source.provider_session_id, newSessionId ?? undefined);
    } catch (error) {
      this.database.prepare("DELETE FROM chats WHERE id = ?").run(createdId);
      throw error;
    }
    writeAudit(this.database, user.id, "chat.fork", "chat", createdId, {
      sourceChatId: source.id,
      provider: source.provider,
      newSessionId,
    });
    return this.database.prepare("SELECT * FROM chats WHERE id = ?").get(createdId) as ChatRecord;
  }

  private async forkCodexChat(
    source: ChatRowWithWorkspace,
    user: AuthUser,
    title: string,
    turnId: string | undefined,
    startImmediately: boolean,
  ): Promise<ChatRecord> {
    const account = this.accounts.resolveForChat("codex", source.account_id);
    const client = await this.connectCodex(this.accounts.environment(account));
    let forkedThreadId = "";
    let forkedPath: string | null = null;
    try {
      const response = object(await client.request("thread/fork", {
        threadId: source.provider_session_id,
        cwd: source.workspace_path,
        ...(turnId ? { lastTurnId: turnId } : {}),
      }));
      const thread = object(response?.thread);
      forkedThreadId = typeof thread?.id === "string" ? thread.id.trim() : "";
      forkedPath = typeof thread?.path === "string" && thread.path.trim() ? thread.path.trim() : null;
      if (!forkedThreadId) throw new TextError("Codex thread/fork 응답에서 새 스레드 ID를 받지 못했습니다.");
      // 분기 직후 로드된 스레드 writer 잠금을 즉시 해제해 후속 resume·revert에서 active writer 충돌을 막는다.
      await client.request("thread/unsubscribe", { threadId: forkedThreadId }).catch(() => undefined);
    } finally {
      client.close();
    }

    if (forkedPath) this.historyCache.invalidate(forkedPath);
    const createdId = this.insertForkedChatRow(source, title, forkedThreadId, forkedPath);
    if (startImmediately) {
      this.sessions.start(createdId, true);
    }
    this.realtime.broadcast("history_updated", { chatId: createdId });
    writeAudit(this.database, user.id, "chat.fork", "chat", createdId, {
      sourceChatId: source.id,
      provider: "codex",
      turnId: turnId ?? null,
      forkedThreadId,
    });
    return this.database.prepare("SELECT * FROM chats WHERE id = ?").get(createdId) as ChatRecord;
  }

  // 다른 계정·공급자의 새 채팅을 같은 작업 폴더에 열고, 지난 대화를 정리한 파일과 첫 메시지를 만든다(#127).
  // 세션 파일을 옮겨 재개하지 않는 이유는 공급자마다 기록 형식과 내부 상태가 다르기 때문이다. 원래 채팅은 바꾸지 않는다.
  continueChat(chatId: number, user: AuthUser, options: ContinueChatOptions): { chat: ChatRecord; prompt: string } {
    const source = this.getChat(chatId);
    const sourceAdapter = this.adapters.get(source.provider);
    const adapter = this.adapters.get(options.provider);
    if (!sourceAdapter || !adapter) throw new TextError("지원하지 않는 공급자입니다.");
    assertProviderEnabled(this.database, options.provider, adapter.displayLabel ?? options.provider);
    if (source.busy) throw new TextError("작업 중인 채팅은 응답이 끝나거나 중단한 뒤 이어받을 수 있습니다.");
    const account = this.accounts.requireForProvider(options.provider, options.accountId ?? null);
    const session = source.history_file ? this.historyCache.get(sourceAdapter, source.history_file) : null;
    const sourceLabel = sourceAdapter.displayLabel ?? source.provider;
    const transcript = buildContinuationTranscript({ chatId, label: sourceLabel, title: source.title }, session?.messages ?? []);
    if (!transcript) throw new TextError("이어받을 대화가 아직 없습니다. 한 번 이상 주고받은 채팅에서 시도해주세요.");
    const title = `${source.title || sourceLabel} (이어서)`.slice(0, 120);
    // 모델은 공급자마다 달라 새 채팅의 기본값을 쓰고, 권한 제한은 그대로 물려준다. 그 제한을 지킬 수 없는 공급자로는 이어가지 않는다.
    const restrictions = this.continuedRestrictions(source, adapter);
    const createdId = this.insertForkedChatRow(
      { ...source, provider: options.provider, account_id: account.id, model: null, preset_version_id: null, preset_config_json: restrictions }, title, null, null,
    );
    try {
      const attachment = writeChatAttachment(createdId, source.project_path, source.workspace_path, `continued-from-${chatId}.md`, transcript);
      this.sessions.start(createdId, false);
      writeAudit(this.database, user.id, "chat.continue", "chat", createdId, { sourceChatId: chatId, from: source.provider, to: options.provider, accountId: account.id });
      return {
        chat: this.database.prepare("SELECT * FROM chats WHERE id = ?").get(createdId) as ChatRecord,
        prompt: buildContinuationPrompt({ chatId, label: sourceLabel }, attachment, options.instruction ?? ""),
      };
    } catch (error) {
      this.database.prepare("DELETE FROM chats WHERE id = ?").run(createdId);
      throw error;
    }
  }

  // 이 채팅을 그 공급자로 이어갈 수 없는 이유. 권한 제한을 지킬 수 있으면 null이다.
  continuationProblem(chatId: number, provider: Provider): Message | null {
    const adapter = this.adapters.get(provider);
    if (!adapter) return phrase("지원하지 않는 공급자입니다.");
    try { this.continuedRestrictions(this.getChat(chatId), adapter); return null; } catch (error) { return errorValue(error); }
  }

  // 이어받는 채팅에 넣을 권한 설정을 만들고, 공급자가 그대로 실행할 수 있는지 실행 인자를 만들어 확인한다.
  private continuedRestrictions(source: ChatRowWithWorkspace, adapter: ProviderAdapter): string | null {
    const restrictions = inheritedRestrictions(source.preset_config_json, adapter.id, source.workspace_path);
    const profile = projectProfileLaunch(restrictions, source.workspace_path);
    if (!profile) return null;
    try { adapter.createLaunch(source.workspace_path, undefined, undefined, profile); } catch (error) {
      throw new TextError("이 채팅의 권한 설정을 {provider}에서 지킬 수 없어 이어갈 수 없습니다: {error}", { provider: adapter.displayLabel ?? adapter.id, error: errorValue(error) });
    }
    return restrictions;
  }

  private insertForkedChatRow(
    source: ChatRowWithWorkspace,
    title: string,
    providerSessionId: string | null,
    historyFile: string | null,
  ): number {
    const inserted = this.database.prepare(`
      INSERT INTO chats(
        project_id, provider, provider_session_id, tmux_name, status, title, title_source,
        history_file, model, busy, git_branch, worktree_path, account_id,
        preset_version_id, preset_config_json, origin
      )
      VALUES (?, ?, ?, '', 'stopped', ?, 'manual', ?, ?, 0, ?, ?, ?, ?, ?, 'user')
    `).run(
      source.project_id,
      source.provider,
      providerSessionId,
      title,
      historyFile,
      source.model ?? null,
      source.git_branch ?? null,
      source.worktree_path ?? null,
      source.account_id ?? null,
      source.preset_version_id ?? null,
      source.preset_config_json ?? null,
    );
    const createdId = Number(inserted.lastInsertRowid);
    this.database.prepare("UPDATE chats SET tmux_name = ? WHERE id = ?").run(`web_agent_manager_chat_${createdId}`, createdId);
    return createdId;
  }

  async rewindChat(chatId: number, user: AuthUser, options: RewindChatOptions = {}): Promise<RewindChatResult> {
    const chat = this.getChat(chatId);
    const adapter = this.adapters.get(chat.provider);
    if (!adapter) throw new TextError("지원하지 않는 공급자입니다.");
    if (chat.busy) throw new TextError("작업 중인 채팅은 완료되거나 중지한 뒤 되감을 수 있습니다.");

    if (options.mode === "tui" || (!options.beforeTurnId && adapter.rewindTuiTrigger)) {
      if (!adapter.rewindTuiTrigger) {
        throw new TextError("{provider}는 TUI 되감기 피커를 지원하지 않습니다.", { provider: adapter.displayLabel });
      }
      const trigger = await this.sessions.triggerRewindTui(chatId);
      writeAudit(this.database, user.id, "chat.rewind_tui", "chat", chatId, { provider: chat.provider, trigger });
      return { rewound: true, mode: "tui", chatId, trigger, openTerminal: true };
    }

    if (chat.provider !== "codex") {
      throw new TextError("{provider}는 턴 지정 API 되감기를 지원하지 않습니다.", { provider: adapter.displayLabel });
    }
    const beforeTurnId = options.beforeTurnId?.trim();
    if (!beforeTurnId) throw new TextError("되감을 기준 턴 ID(beforeTurnId)가 필요합니다.");
    if (!chat.provider_session_id) throw new TextError("되감을 Codex 스레드 ID가 없습니다.");

    const wasRunning = chat.status === "running" || this.sessions.isAttached(chatId);
    if (wasRunning) {
      await this.sessions.stop(chatId, user);
    }

    const account = this.accounts.resolveForChat("codex", chat.account_id);
    const client = await this.connectCodex(this.accounts.environment(account));
    let updatedPath: string | null = null;
    try {
      const resumeThread = async (): Promise<void> => {
        try {
          await client.request("thread/resume", {
            threadId: chat.provider_session_id,
            cwd: chat.workspace_path,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!/active writer/i.test(message)) throw error;
          // 직전 TUI/fork가 막 닫히며 writer lease를 해제하는 중인 경우 짧게 기다린 뒤 한 번 재시도한다.
          await client.request("thread/unsubscribe", { threadId: chat.provider_session_id }).catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, 600));
          await client.request("thread/resume", {
            threadId: chat.provider_session_id,
            cwd: chat.workspace_path,
          });
        }
      };
      await resumeThread();
      const response = object(await client.request("thread/revert", {
        threadId: chat.provider_session_id,
        beforeTurnId,
      }));
      const thread = object(response?.thread);
      updatedPath = typeof thread?.path === "string" && thread.path.trim() ? thread.path.trim() : null;
      await client.request("thread/unsubscribe", { threadId: chat.provider_session_id }).catch(() => undefined);
    } finally {
      client.close();
    }

    if (chat.history_file) this.historyCache.invalidate(chat.history_file);
    if (updatedPath) {
      this.historyCache.invalidate(updatedPath);
      if (updatedPath !== chat.history_file) {
        this.database.prepare("UPDATE chats SET history_file = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(updatedPath, chatId);
      }
    }
    if (wasRunning) {
      this.sessions.start(chatId, true);
    }
    this.realtime.broadcast("history_updated", { chatId, replace: true });
    writeAudit(this.database, user.id, "chat.rewind", "chat", chatId, {
      provider: "codex",
      beforeTurnId,
    });
    return { rewound: true, mode: "revert", chatId, beforeTurnId };
  }
}
