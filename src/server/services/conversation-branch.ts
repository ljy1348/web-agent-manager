import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AuthUser, ChatRecord, Provider } from "../../shared/types";
import type { AppDatabase } from "../core/database";
import { writeAudit } from "../core/audit";
import type { ProviderAdapter } from "../providers/provider";
import { CodexAppServerClient, codexAppServerClientVersion } from "../providers/codex-app-server";
import type { AgentAccountService } from "./agent-accounts";
import { runGitCommand } from "../core/git-command";
import { resolveProjectPath } from "../routes/helpers";
import { buildContinuationPrompt, buildContinuationTranscript, CONTINUATION_MAX_CHARACTERS, type ContinuationGit, type ContinuationOrigin } from "./chat-continuation";
import { ATTACHMENTS_DIRNAME, writeChatAttachment } from "./chat-prompt";
import type { HistoryCache } from "./history-cache";
import { inheritedRestrictions, projectProfileLaunch } from "./project-profile-launch";
import { createProjectlessWorkspace } from "./projectless";
import { assertProviderEnabled } from "./provider-preferences";
import { matchingProjects, projectHint, type ProjectHint } from "./remote-delegation";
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

// 새 채팅에 물려주는 값.
type NewChatRow = Pick<ChatRowWithWorkspace, "project_id" | "provider"> & Partial<Pick<ChatRowWithWorkspace, "model" | "git_branch" | "worktree_path" | "account_id" | "preset_version_id" | "preset_config_json">>;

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

// 이어갈 곳을 고를 때만 쓰는 가벼운 메타 정보(#406). 전체 대화 본문은 만들지 않는다.
export interface ChatContinuationMeta {
  project: ProjectHint & { projectless?: unknown };
  git: ContinuationGit | null;
}

// 다른 컴퓨터로 넘기는 대화(#406). 받는 쪽은 parseContinuation으로 확인한 뒤에만 쓴다.
export interface ChatContinuation extends ChatContinuationMeta {
  chatId: number;
  label: string;
  title: string;
  transcript: string;
  // 원래 채팅의 권한 설정. 제한이 없는 채팅은 null이고, 이 값이 빠진 요청은 받지 않는다.
  restrictions: string | null;
}

export interface ReceiveChatOptions extends ContinueChatOptions { projectId: number; computer: string }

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

// 다른 컴퓨터가 보낸 글을 첫 메시지의 한 줄에 넣을 수 있게 줄인다.
const oneLine = (value: unknown, limit: number): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : "");

// 다른 컴퓨터가 보낸 대화를 확인한다. 권한 설정을 알 수 없으면 제한 없는 채팅으로 보지 않고 거절한다.
function parseContinuation(value: unknown): ChatContinuation {
  const input = object(value) ?? {}; const { chatId, transcript, restrictions } = input; const git = object(input.git);
  let known = restrictions === null;
  if (typeof restrictions === "string") try { known = object(JSON.parse(restrictions)) !== null; } catch { known = false; }
  if (!known || !Number.isInteger(chatId) || typeof transcript !== "string" || !transcript.trim() || transcript.length > CONTINUATION_MAX_CHARACTERS * 3) {
    throw new TextError("넘겨받은 대화를 읽을 수 없습니다. 두 컴퓨터의 WAM을 같은 버전으로 업데이트해주세요.");
  }
  const label = oneLine(input.label, 40) || "AI";
  return {
    chatId: chatId as number, label, title: oneLine(input.title, 120) || label, transcript, restrictions: restrictions as string | null, project: object(input.project) ?? {},
    git: git ? { branch: oneLine(git.branch, 200), commit: oneLine(git.commit, 64), dirty: git.dirty === true, unpushed: Math.max(0, Math.trunc(Number(git.unpushed)) || 0) } : null,
  };
}

const readGit = async (cwd: string, args: string[]): Promise<string> => (await runGitCommand(cwd, args)).stdout.trim();

// 하던 일의 브랜치와 커밋, 다른 컴퓨터에는 없을 변경을 읽는다. 저장소가 아니거나 읽지 못하면 null이다.
async function continuationGit(cwd: string): Promise<ContinuationGit | null> {
  try {
    const branch = await readGit(cwd, ["branch", "--show-current"]);
    // 첫 커밋을 하기 전에는 HEAD가 없다.
    const commit = await readGit(cwd, ["rev-parse", "--short=12", "HEAD"]).catch(() => "");
    return {
      branch, commit, unpushed: commit ? Number(await readGit(cwd, ["rev-list", "--count", "HEAD", "--not", "--remotes"])) || 0 : 0,
      dirty: Boolean(await readGit(cwd, ["status", "--porcelain", "--", ":/", `:(exclude,top,glob)**/${ATTACHMENTS_DIRNAME}/**`])),
    };
  } catch { return null; }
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
    const { adapter, accountId } = this.continueWith(options);
    const past = this.pastConversation(source);
    // 권한 제한은 그대로 물려준다. 그 제한을 지킬 수 없는 공급자로는 이어가지 않는다.
    const restrictions = this.continuedRestrictions(source.preset_config_json, adapter, source.workspace_path);
    return this.openContinued({ ...source, account_id: accountId, preset_config_json: restrictions }, past, user, options);
  }

  // 이어갈 곳을 고르기 위한 프로젝트·Git 메타 정보만 가볍게 읽는다(#406). 대화 기록은 파싱하지 않는다.
  async exportChatMeta(chatId: number): Promise<ChatContinuationMeta> {
    return this.continuationMeta(this.getChat(chatId));
  }

  // 이 채팅을 다른 컴퓨터에서 이어갈 수 있게 지난 대화와 권한 설정, 하던 곳을 담아 준다(#406). 여기에서는 아무것도 바꾸지 않는다.
  async exportChat(chatId: number): Promise<ChatContinuation> {
    const source = this.getChat(chatId);
    const past = this.pastConversation(source, false);
    const meta = await this.continuationMeta(source);
    return { ...past, restrictions: source.preset_config_json || null, ...meta };
  }

  // '프로젝트 없음'은 상위 디렉터리의 .git(dotfiles 등)에 영향을 받지 않게 Git 조회를 생략한다.
  private async continuationMeta(source: ChatRowWithWorkspace): Promise<ChatContinuationMeta> {
    const project = this.database.prepare("SELECT name, path, projectless FROM projects WHERE id = ?").get(source.project_id) as { name: string; path: string; projectless: number };
    if (project.projectless) return { project: { name: project.name, remoteUrl: null, projectless: true }, git: null };
    const [hint, git] = await Promise.all([projectHint(project, undefined), continuationGit(source.workspace_path)]);
    return { project: hint, git };
  }

  // 다른 컴퓨터의 채팅을 이 컴퓨터의 같은 프로젝트에서 새 채팅으로 이어받는다(#406).
  async receiveChat(input: unknown, user: AuthUser, options: ReceiveChatOptions): Promise<{ chat: ChatRecord; prompt: string }> {
    const past = parseContinuation(input);
    const { adapter, accountId } = this.continueWith(options);
    const project = (await matchingProjects(this.database, past.project)).find((item) => item.id === options.projectId);
    if (!project) throw new TextError("이 컴퓨터에 같은 프로젝트가 없습니다. 같은 저장소를 프로젝트로 등록한 뒤 다시 시도해주세요.");
    // 추가 쓰기 경로는 원래 컴퓨터의 폴더라 넘기지 않는다. 권한이 줄어드는 쪽이다.
    const restrictions = this.continuedRestrictions(past.restrictions, adapter, project.path, false);
    const gitBranch = project.projectless ? null : await readGit(project.path, ["branch", "--show-current"]).catch(() => "");
    return this.openContinued(
      { project_id: project.id, project_path: project.path, workspace_path: project.path, account_id: accountId, git_branch: gitBranch || null, preset_config_json: restrictions },
      past, user, options, { computer: oneLine(options.computer, 80) || "연결된", git: past.git }, Boolean(project.projectless),
    );
  }

  // 이어갈 공급자와 계정을 쓸 수 있는지 확인한다.
  private continueWith(options: ContinueChatOptions): { adapter: ProviderAdapter; accountId: number } {
    const adapter = this.adapters.get(options.provider);
    if (!adapter) throw new TextError("지원하지 않는 공급자입니다.");
    assertProviderEnabled(this.database, options.provider, adapter.displayLabel ?? options.provider);
    return { adapter, accountId: this.accounts.requireForProvider(options.provider, options.accountId ?? null).id };
  }

  // 새 채팅에 넘길 지난 대화를 정리한다. readable은 새 채팅이 이 채팅을 도구로 더 읽을 수 있는지다.
  private pastConversation(source: ChatRowWithWorkspace, readable = true): Pick<ChatContinuation, "chatId" | "label" | "title" | "transcript"> {
    const adapter = this.adapters.get(source.provider);
    if (!adapter) throw new TextError("지원하지 않는 공급자입니다.");
    if (source.busy) throw new TextError("작업 중인 채팅은 응답이 끝나거나 중단한 뒤 이어받을 수 있습니다.");
    const session = source.history_file ? this.historyCache.get(adapter, source.history_file) : null;
    const label = adapter.displayLabel ?? source.provider;
    const transcript = buildContinuationTranscript({ chatId: source.id, label, title: source.title }, session?.messages ?? [], readable);
    if (!transcript) throw new TextError("이어받을 대화가 아직 없습니다. 한 번 이상 주고받은 채팅에서 시도해주세요.");
    return { chatId: source.id, label, title: source.title || label, transcript };
  }

  // 이어받는 채팅을 만들어 켠다. 권한 설정은 채팅과 함께 한 번에 적어, 도중에 실패해도 제한이 풀린 채팅이 남지 않는다.
  // 모델은 공급자마다 달라 새 채팅의 기본값을 쓴다.
  private openContinued(place: Omit<NewChatRow, "provider"> & Pick<ChatRowWithWorkspace, "project_path" | "workspace_path">, past: Pick<ChatContinuation, "chatId" | "label" | "title" | "transcript">,
    user: AuthUser, options: ContinueChatOptions, origin?: ContinuationOrigin, ownFolder = false): { chat: ChatRecord; prompt: string } {
    const createdId = this.insertForkedChatRow({ ...place, provider: options.provider, model: null, preset_version_id: null }, `${past.title} (이어서)`.slice(0, 120), null, null);
    let createdFolder: string | null = null;
    try {
      // '프로젝트 없음'의 채팅은 저마다 전용 폴더에서 일한다(#104).
      const folder = ownFolder ? (createdFolder = createProjectlessWorkspace(place.project_path, createdId)) : place.workspace_path;
      if (ownFolder) this.database.prepare("UPDATE chats SET worktree_path = ? WHERE id = ?").run(folder, createdId);
      const attachment = writeChatAttachment(createdId, place.project_path, folder, `continued-from-${past.chatId}.md`, past.transcript);
      this.sessions.start(createdId, false);
      writeAudit(this.database, user.id, "chat.continue", "chat", createdId, { sourceChatId: past.chatId, ...(origin ? { sourceComputer: origin.computer } : {}), from: past.label, to: options.provider, accountId: place.account_id });
      return {
        chat: this.database.prepare("SELECT * FROM chats WHERE id = ?").get(createdId) as ChatRecord,
        prompt: buildContinuationPrompt(past, attachment, options.instruction ?? "", origin),
      };
    } catch (error) {
      this.database.prepare("DELETE FROM chats WHERE id = ?").run(createdId);
      // 방금 만든 첨부와 전용 폴더도 지운다. 첨부 폴더가 밖을 가리키는 링크면 쓸 때처럼 거절해 따라가지 않는다.
      const attachments = path.join(ATTACHMENTS_DIRNAME, String(createdId));
      for (const made of [() => resolveProjectPath(place.project_path, attachments, false), () => resolveProjectPath(place.workspace_path, attachments, false), () => createdFolder]) {
        try { const folder = made(); if (folder) fs.rmSync(folder, { recursive: true, force: true }); } catch { /* 지우지 못해도 원래 오류를 알린다. */ }
      }
      throw error;
    }
  }

  // 이 채팅을 그 공급자로 이어갈 수 없는 이유. 권한 제한을 지킬 수 있으면 null이다.
  continuationProblem(chatId: number, provider: Provider): Message | null {
    const adapter = this.adapters.get(provider);
    if (!adapter) return phrase("지원하지 않는 공급자입니다.");
    try { const source = this.getChat(chatId); this.continuedRestrictions(source.preset_config_json, adapter, source.workspace_path); return null; } catch (error) { return errorValue(error); }
  }

  // 이어받는 채팅에 넣을 권한 설정을 만들고, 공급자가 그대로 실행할 수 있는지 실행 인자를 만들어 확인한다. sameFolder는 원래 채팅과 같은 폴더에서 이어가는지다.
  private continuedRestrictions(config: string | null | undefined, adapter: ProviderAdapter, workspacePath: string, sameFolder = true): string | null {
    const restrictions = inheritedRestrictions(config, adapter.id, sameFolder ? workspacePath : undefined);
    const profile = projectProfileLaunch(restrictions, workspacePath);
    if (!profile) return null;
    try { adapter.createLaunch(workspacePath, undefined, undefined, profile); } catch (error) {
      throw new TextError("이 채팅의 권한 설정을 {provider}에서 지킬 수 없어 이어갈 수 없습니다: {error}", { provider: adapter.displayLabel ?? adapter.id, error: errorValue(error) });
    }
    return restrictions;
  }

  private insertForkedChatRow(
    source: NewChatRow,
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
