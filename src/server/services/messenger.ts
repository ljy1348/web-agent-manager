import { promptCommandKind } from "../../shared/prompt-input";
import { LONG_PROMPT_CHARACTER_THRESHOLD, promptCharacterCount } from "../../shared/chat-prompt";
import type { AuthUser, Provider } from "../../shared/types";
import { writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";
import { PROVIDER_LABELS } from "../core/provider-labels";
import type { HistoryMessage, HistorySession, ProviderAdapter } from "../providers/provider";
import type { AgentAccountService } from "./agent-accounts";
import { approvalNotificationDetail, isExecutionPermission, type ApprovalService } from "./approval";
import { messageText } from "./chat-continuation";
import { createUserChat } from "./chat-creation";
import type { ChatPromptQueueService } from "./chat-prompt-queue";
import type { CredentialVault } from "./credential-vault";
import type { HistoryCache } from "./history-cache";
import { listOpenSourceDelegations } from "./history-sync";
import { splitText, type IncomingAction, type IncomingMessage, type MessengerConnection, type MessengerHandlers, type MessengerName, type MessengerState, type MessengerTarget, type SecretReader } from "./messenger-connection";
import type { NotificationPresentation, Notifier } from "./notifier";
import { assertProviderEnabled } from "./provider-preferences";
import { RESUME_AUDIT, RESUME_PROMPT } from "./rate-limit-resume";
import type { SessionManager } from "./session-manager";
import { isUserTurn, requestResult } from "./turn-results";
import { TextError } from "../core/text-error";
import { phrase } from "../../shared/i18n";

const log = createLogger("messenger");
// 이보다 오래된 글은 뒤늦게 실행하면 사용자가 예상하지 못한 작업이 되므로 실행하지 않는다.
const STALE_MESSAGE_MS = 60 * 60_000;
const TICK_MS = 15_000;
const ANSWER_FALLBACK_MS = 60_000;
const PROVIDER_ALIASES: Record<string, Provider> = { claude: "claude", 클로드: "claude", codex: "codex", 코덱스: "codex", gpt: "codex", grok: "grok", 그록: "grok", agy: "antigravity", antigravity: "antigravity", gemini: "antigravity" };
// 허용·거부 두 가지로 답할 수 있는 요청. 질문·계획·한도 선택과 구분해 안내한다.
const DECISION_REQUESTS = new Set(["command_execution", "file_change", "terminal_approval", "tool_permission_prompt", "generic_permission_prompt", "browser_permission_prompt", "confirm_yn"]);
const HELP = [
  "하고 싶은 일을 그대로 적으면 새 채팅에서 시작하고, 답은 이 스레드에 올립니다.",
  "• `codex: 할 일` 공급자를 골라 시작합니다(claude, codex, grok, agy).",
  "• `프로젝트이름: 할 일` 다른 프로젝트에서 시작합니다. `프로젝트이름 codex: 할 일`도 됩니다.",
  "• `#123 할 일` WAM 채팅 123번에서 이어갑니다.",
  "• `새 채팅 할 일` 이 자리에서 새 채팅을 시작합니다.",
  "• `상태`, `중단`, `도움말`",
].join("\n");

export interface MessengerSettings {
  service: MessengerName;
  enabled: boolean;
  botTokenConfigured: boolean;
  appTokenConfigured: boolean;
  allowedUsers: string[];
  approvers: string[];
  allowedChannels: string[];
  projectId: number | null;
  provider: Provider;
}

interface SettingsRow { service: MessengerName; enabled: number; bot_token_vault_id: string | null; app_token_vault_id: string | null; allowed_users: string; approvers: string; allowed_channels: string; project_id: number | null; provider: Provider; owner_user_id: number | null }
interface ThreadRow { id: number; service: MessengerName; channel_id: string; thread_id: string; chat_id: number }
interface ChatRow { id: number; provider: Provider; status: string; busy: number; title: string | null; history_file: string | null }

export interface MessengerDependencies {
  database: AppDatabase;
  vault: CredentialVault;
  adapters: ProviderAdapter[];
  accounts: Pick<AgentAccountService, "requireForProvider">;
  sessions: Pick<SessionManager, "start" | "interrupt">;
  queue: Pick<ChatPromptQueueService, "enqueueIdempotent" | "deliverFirst">;
  onInterrupted?: (chatId: number, user: AuthUser) => void;
  approvals: Pick<ApprovalService, "decide">;
  history: Pick<HistoryCache, "get">;
  publicUrl: string;
  connect(service: MessengerName, secrets: SecretReader, handlers: MessengerHandlers): MessengerConnection;
}

export interface ParsedRequest { command?: "help" | "stop" | "status"; newChat: boolean; chatId: number | null; provider: Provider | null; projectId: number | null; text: string }

// 메시지 앞머리에서 명령, 채팅 번호, 공급자, 프로젝트를 읽는다. 아는 이름이 아니면 모두 요청 본문으로 본다.
export function parseMessengerRequest(raw: string, projects: Array<{ id: number; name: string }>): ParsedRequest {
  let text = raw.trim();
  const parsed: ParsedRequest = { newChat: false, chatId: null, provider: null, projectId: null, text };
  if (/^(도움말|help|\?)$/i.test(text) || !text) return { ...parsed, command: "help" };
  if (/^(중단|멈춰|stop)$/i.test(text)) return { ...parsed, command: "stop" };
  if (/^(상태|status)$/i.test(text)) return { ...parsed, command: "status" };
  const fresh = /^(?:새\s?채팅|new chat)(?:\s*:\s*|\s+|$)/i.exec(text);
  if (fresh) { parsed.newChat = true; text = text.slice(fresh[0].length); }
  const chat = /^#(\d{1,9})(?:\s*:\s*|\s+|$)/.exec(text);
  if (chat && !fresh) return { ...parsed, chatId: Number(chat[1]), text: text.slice(chat[0].length).trim() };
  const prefix = /^([^:\n]{1,120}):\s+/.exec(text);
  if (prefix) {
    const words = prefix[1].trim().split(/\s+/);
    const providers = words.filter((word) => Object.hasOwn(PROVIDER_ALIASES, word.toLowerCase()));
    const name = words.filter((word) => !Object.hasOwn(PROVIDER_ALIASES, word.toLowerCase())).join(" ").toLowerCase();
    // 프로젝트 이름이 공급자 이름과 같을 수 있어 전체 이름을 먼저 맞춰 본다.
    const whole = projects.find((project) => project.name.toLowerCase() === prefix[1].trim().toLowerCase());
    const project = whole ?? (name ? projects.find((candidate) => candidate.name.toLowerCase() === name) : undefined);
    if (project || (providers.length === 1 && !name)) {
      if (!whole && providers.length === 1) parsed.provider = PROVIDER_ALIASES[providers[0].toLowerCase()];
      parsed.projectId = project?.id ?? null;
      text = text.slice(prefix[0].length);
    }
  }
  return { ...parsed, text: text.trim() };
}

// SQLite의 CURRENT_TIMESTAMP(UTC)를 밀리초로 바꾼다.
function utc(value: string): number { return Date.parse(`${value.replace(" ", "T")}Z`); }

function list(value: string): string[] { try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.map(String) : []; } catch { return []; } }

const ID_PATTERN: Record<MessengerName, { user: RegExp; channel: RegExp }> = {
  slack: { user: /^[UW][A-Z0-9]{4,20}$/, channel: /^[CG][A-Z0-9]{4,20}$/ },
  discord: { user: /^\d{15,22}$/, channel: /^\d{15,22}$/ },
};

// Slack·Discord에서 온 글을 채팅으로 넘기고, 답변과 권한 요청을 같은 스레드에 돌려준다(#166).
const REMOVED_CHANNEL = "허용에서 뺀 채널의 요청입니다. WAM에서 답해주세요.";

type WaitingPrompt = ThreadRow & { entry_id: string; text: string; asked_at: string; sent_at: string };
// 요청에 올릴 글. endedAt이 같으면 한 턴에서 함께 답한 것이다. later는 그 뒤에 다른 질문이 이어졌는지, held는 완료 알림을 미루고 있는 턴인지다.
// text가 null이면 답을 받기 전에 같은 스레드에서 이어서 물은 것이라, 글을 올리지 않고 끝낸다.
interface Reply { text: string | null; stopped: boolean; endedAt: string; later: boolean; held: boolean }

const compact = (text: string): string => text.replace(/\s+/g, "");

// 진행 글을 뺀 마지막 답
function finalText(messages: HistoryMessage[]): HistoryMessage | undefined {
  return [...messages].reverse().find((message) => message.role === "assistant" && message.kind !== "progress_update" && messageText(message));
}

// 기록의 글이 이 요청인지 본다. CLI가 줄바꿈과 빈칸을 바꿔 적을 수 있어 빼고 비교한다.
function isPrompt(message: HistoryMessage, prompt: string): boolean {
  return message.role === "user" && (compact(message.content).endsWith(compact(prompt)) || (promptCharacterCount(prompt) > LONG_PROMPT_CHARACTER_THRESHOLD && message.content.includes("긴 메시지 원문을 다음 첨부 파일에 저장했습니다.")));
}

// 요청이 기록에 들어간 자리. 같은 글을 나중에 WAM에서 또 보냈을 수 있어, 요청한 뒤의 것 가운데 보낸 시각에 가장 가까운 것을 고른다.
function promptIndex(messages: HistoryMessage[], prompt: string, askedAt: string, sentAt: string): number {
  let found = -1; let nearest = Infinity;
  messages.forEach((message, index) => {
    if (!isPrompt(message, prompt) || Date.parse(message.createdAt) < utc(askedAt)) return;
    const distance = Math.abs(Date.parse(message.createdAt) - utc(sentAt));
    if (found < 0 || distance < nearest) { found = index; nearest = distance; }
  });
  return found;
}

const APPROVAL_RETRY_SECONDS = 20;

export class MessengerService implements Notifier {
  private readonly connections = new Map<MessengerName, MessengerConnection>();
  private readonly states = new Map<MessengerName, { state: MessengerState; error: string | null }>();
  // 허용하지 않은 사용자가 말을 걸면 설정 화면에서 바로 추가할 수 있게 ID만 잠깐 기억한다.
  private readonly rejected = new Map<string, { service: MessengerName; userId: string; channelId: string | null; at: string }>();
  private readonly chains = new Map<string, Promise<void>>();
  // 지금 보내고 있는 권한 요청. 보내는 동안 다시 확인해도 두 번 올리지 않게 한다.
  private readonly askingApprovals = new Set<string>();
  private readonly adapterById: Map<Provider, ProviderAdapter>;
  private timer?: NodeJS.Timeout;

  constructor(private readonly dependencies: MessengerDependencies) {
    this.adapterById = new Map(dependencies.adapters.map((adapter) => [adapter.id, adapter]));
  }

  start(): void {
    for (const service of ["slack", "discord"] as const) this.restart(service);
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  close(): void {
    clearInterval(this.timer);
    for (const connection of this.connections.values()) connection.stop();
    this.connections.clear();
  }

  private row(service: MessengerName): SettingsRow | undefined {
    return this.dependencies.database.prepare("SELECT * FROM messenger_settings WHERE service = ?").get(service) as SettingsRow | undefined;
  }

  settings(service: MessengerName): MessengerSettings {
    const row = this.row(service);
    return {
      service, enabled: Boolean(row?.enabled), botTokenConfigured: this.dependencies.vault.has(row?.bot_token_vault_id), appTokenConfigured: this.dependencies.vault.has(row?.app_token_vault_id),
      allowedUsers: list(row?.allowed_users ?? "[]"), approvers: list(row?.approvers ?? "[]"), allowedChannels: list(row?.allowed_channels ?? "[]"),
      projectId: row?.project_id ?? null, provider: row?.provider ?? "claude",
    };
  }

  // 관리자 화면에 보여줄 상태. 토큰은 있는지만 알려준다.
  overview(): unknown[] {
    return (["slack", "discord"] as const).map((service) => ({
      ...this.settings(service), ...(this.states.get(service) ?? { state: "off", error: null }),
      rejected: [...this.rejected.values()].filter((item) => item.service === service).map(({ userId, channelId, at }) => ({ userId, channelId, at })),
    }));
  }

  save(service: MessengerName, input: Record<string, unknown>, user: AuthUser): void {
    const current = this.row(service);
    const ids = (value: unknown, pattern: RegExp, label: string): string[] => {
      const values = [...new Set((Array.isArray(value) ? value : []).map((item) => String(item).trim()).filter(Boolean))];
      if (values.length > 50) throw new TextError("{label}는 50개까지 등록할 수 있습니다.", { label: { text: label } });
      const wrong = values.find((item) => !pattern.test(item));
      if (wrong) throw new TextError("{label} 형식이 올바르지 않습니다: {value}", { label: { text: label }, value: wrong.slice(0, 40) });
      return values;
    };
    const allowedUsers = ids(input.allowedUsers, ID_PATTERN[service].user, phrase("사용자 ID"));
    const approvers = ids(input.approvers, ID_PATTERN[service].user, phrase("승인할 사용자 ID"));
    const allowedChannels = ids(input.allowedChannels, ID_PATTERN[service].channel, phrase("채널 ID"));
    const outsider = approvers.find((id) => !allowedUsers.includes(id));
    if (outsider) throw new TextError("승인할 사용자는 허용한 사용자여야 합니다: {value}", { value: outsider });
    const provider = input.provider as Provider;
    if (!this.adapterById.has(provider)) throw new TextError("공급자가 올바르지 않습니다.");
    const projectId = Number(input.projectId);
    if (!this.dependencies.database.prepare("SELECT 1 FROM projects WHERE id = ? AND active = 1").get(projectId)) throw new TextError("새 채팅을 시작할 프로젝트를 골라주세요.");
    const botToken = typeof input.botToken === "string" ? input.botToken.trim() : "";
    const appToken = typeof input.appToken === "string" ? input.appToken.trim() : "";
    if (service === "slack" && botToken && !botToken.startsWith("xoxb-")) throw new TextError("Slack 봇 토큰은 xoxb-로 시작합니다.");
    if (service === "slack" && appToken && !appToken.startsWith("xapp-")) throw new TextError("Slack 앱 토큰은 xapp-로 시작합니다.");
    const enabled = input.enabled === true;
    const { database, vault } = this.dependencies;
    if (enabled && (!(botToken || vault.has(current?.bot_token_vault_id)) || (service === "slack" && !(appToken || vault.has(current?.app_token_vault_id))))) throw new TextError("토큰을 먼저 입력해주세요.");
    if (enabled && !allowedUsers.length) throw new TextError("일을 시킬 수 있는 사용자를 한 명 이상 등록해주세요.");
    database.transaction(() => {
      const bot = botToken ? vault.put("system", "messenger", service, "bot_token", botToken) : current?.bot_token_vault_id ?? null;
      const app = appToken ? vault.put("system", "messenger", service, "app_token", appToken) : current?.app_token_vault_id ?? null;
      database.prepare(`
        INSERT INTO messenger_settings(service, enabled, bot_token_vault_id, app_token_vault_id, allowed_users, approvers, allowed_channels, project_id, provider, owner_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(service) DO UPDATE SET enabled = excluded.enabled, bot_token_vault_id = excluded.bot_token_vault_id, app_token_vault_id = excluded.app_token_vault_id,
          allowed_users = excluded.allowed_users, approvers = excluded.approvers, allowed_channels = excluded.allowed_channels, project_id = excluded.project_id,
          provider = excluded.provider, owner_user_id = excluded.owner_user_id, updated_at = CURRENT_TIMESTAMP
      `).run(service, enabled ? 1 : 0, bot, app, JSON.stringify(allowedUsers), JSON.stringify(approvers), JSON.stringify(allowedChannels), projectId, provider, user.id);
    })();
    for (const [key, item] of this.rejected) if (item.service === service && allowedUsers.includes(item.userId)) this.rejected.delete(key);
    this.restart(service);
  }

  // 저장한 토큰까지 지우고 연결을 끊는다.
  remove(service: MessengerName): void {
    const row = this.row(service);
    this.dependencies.database.prepare("DELETE FROM messenger_settings WHERE service = ?").run(service);
    for (const id of [row?.bot_token_vault_id, row?.app_token_vault_id]) if (id) this.dependencies.vault.remove(id);
    this.restart(service);
  }

  private restart(service: MessengerName): void {
    this.connections.get(service)?.stop();
    this.connections.delete(service);
    const row = this.row(service);
    this.states.set(service, { state: "off", error: null });
    if (!row?.enabled || !row.bot_token_vault_id) return;
    const connection: MessengerConnection = this.dependencies.connect(service, async (name, use) => {
      const id = name === "bot" ? row.bot_token_vault_id : row.app_token_vault_id;
      if (!id) throw new Error("토큰이 없습니다.");
      await this.dependencies.vault.withSecret(id, `messenger:${service}`, use);
    }, {
      message: (message) => this.receive(service, message),
      action: (action) => { void this.act(service, action).catch((error) => log.warn("action_failed", { service, error: String(error) })); },
      state: (state, error) => {
        if (this.connections.get(service) !== connection) return;
        if (this.states.get(service)?.error !== (error ?? null) && error) log.warn("connection_error", { service, error });
        this.states.set(service, { state, error: error ?? null });
      },
      ready: () => { void this.catchUp(service).catch((error) => log.warn("catch_up_failed", { service, error: String(error) })); },
    });
    this.connections.set(service, connection);
    connection.start();
  }

  // 요청을 실행할 WAM 관리자. 설정한 사람이 관리자에서 빠지면 더는 받지 않는다.
  private owner(row: SettingsRow): AuthUser | null {
    const user = row.owner_user_id ? this.dependencies.database.prepare("SELECT id, username, role FROM users WHERE id = ?").get(row.owner_user_id) as AuthUser | undefined : undefined;
    return user?.role === "admin" ? user : null;
  }

  private receive(service: MessengerName, message: IncomingMessage): void {
    const row = this.row(service);
    if (!row?.enabled) return;
    const channelAllowed = message.direct || list(row.allowed_channels).includes(message.channelId);
    if (!list(row.allowed_users).includes(message.userId) || !channelAllowed) {
      // 답을 보내지 않는다. 모르는 사람이 WAM에 닿는지 알 수 없게 한다.
      this.rejected.delete(`${service}:${message.userId}`);
      this.rejected.set(`${service}:${message.userId}`, { service, userId: message.userId, channelId: message.direct ? null : message.channelId, at: new Date().toISOString() });
      if (this.rejected.size > 20) this.rejected.delete(this.rejected.keys().next().value!);
      return;
    }
    const inserted = this.dependencies.database.prepare("INSERT OR IGNORE INTO messenger_events(service, message_key, channel_id, thread_id, message_id, direct) VALUES (?, ?, ?, ?, ?, ?)")
      .run(service, `${message.channelId}:${message.id}`, message.channelId, message.threadId, message.id, message.direct ? 1 : 0);
    if (!inserted.changes) return;
    // 같은 자리에서 온 글은 온 순서대로 처리한다.
    const key = `${service}:${message.channelId}:${message.threadId}`;
    const next = (this.chains.get(key) ?? Promise.resolve()).then(() => this.handle(service, row, message)).catch(async (error) => {
      const reason = error instanceof Error ? error.message : String(error);
      log.warn("message_failed", { service, error: reason });
      const target = { channelId: message.channelId, threadId: message.threadId || (service === "slack" ? message.id : "") };
      await this.connections.get(service)?.send(target, `요청을 처리하지 못했습니다. ${reason}`).catch(() => undefined);
    }).finally(() => { if (this.chains.get(key) === next) this.chains.delete(key); });
    this.chains.set(key, next);
  }

  private async handle(service: MessengerName, row: SettingsRow, message: IncomingMessage): Promise<void> {
    const connection = this.connections.get(service);
    const user = this.owner(row);
    if (!connection) return;
    if (!user) throw new Error("설정한 관리자 계정을 확인할 수 없습니다. WAM에서 설정을 다시 저장해주세요.");
    const { database, queue, sessions } = this.dependencies;
    const projects = database.prepare("SELECT id, name FROM projects WHERE active = 1").all() as Array<{ id: number; name: string }>;
    const request = parseMessengerRequest(message.text, projects);
    const known = message.inThread ? this.thread(service, message.channelId, message.threadId) : undefined;
    const here = { channelId: message.channelId, threadId: message.threadId || (service === "slack" ? message.id : "") };
    if (request.command === "help") return void await connection.send(here, message.hasFiles ? `첨부 파일은 아직 받지 못합니다.\n${HELP}` : HELP);
    if (request.command) {
      const chat = known && this.chat(known.chat_id);
      if (!chat) return void await connection.send(here, "이 자리에 연결된 채팅이 없습니다. 하고 싶은 일을 적으면 새로 시작합니다.");
      if (request.command === "stop") {
        // 승인자가 아니면 이 자리에서 시킨 일만 멈출 수 있다.
        if (!list(row.approvers).includes(message.userId) && !this.running(chat).some((item) => item.id === known!.id)) throw new Error("지금 하는 일은 이 자리에서 시킨 것이 아니라 중단할 수 없습니다.");
        this.dependencies.onInterrupted?.(chat.id, user);
        await sessions.interrupt(chat.id, user);
        this.turnInterrupted(chat.id);
        writeAudit(database, user.id, "messenger.interrupt", "chat", chat.id, { service, externalUserId: message.userId });
        return void await connection.send(here, `채팅 #${chat.id}의 작업을 중단했습니다.`);
      }
      return void await connection.send(here, `채팅 #${chat.id} · ${PROVIDER_LABELS[chat.provider] ?? chat.provider} · ${chat.busy ? "작업 중" : ["stopped", "error"].includes(chat.status) ? "종료됨" : "대기 중"}\n${this.link(chat.id)}`);
    }
    if (Date.now() - message.sentAt > STALE_MESSAGE_MS) return void await connection.send(here, "WAM이 꺼져 있던 동안 온 요청이라 실행하지 않았습니다. 지금도 필요하면 다시 보내주세요.");
    if (!request.text) throw new Error("할 일을 함께 적어주세요.");
    // CLI 명령은 화면을 바꾸거나 대화를 지울 수 있어 WAM에서만 쓰게 한다.
    const command = promptCommandKind(request.text);
    if (command === "slash") throw new Error("슬래시 명령은 WAM 화면에서 써주세요.");
    // '!'로 시작하면 CLI가 승인을 묻지 않고 셸 명령으로 실행한다.
    if (command === "shell") throw new Error("!로 시작하는 셸 명령은 WAM 화면에서 써주세요.");

    let chatId = request.chatId ?? (request.newChat || request.provider || request.projectId ? null : known?.chat_id ?? null);
    const created = chatId === null;
    if (chatId !== null && !this.chat(chatId)) throw new Error(`채팅 #${chatId}을 찾을 수 없습니다.`);
    // 번호로는 다른 사람이 WAM에서 하던 채팅까지 열 수 있다. 승인자가 아니면 이 채널에서 이미 이어 쓰는 채팅만 부를 수 있다.
    if (request.chatId !== null && !list(row.approvers).includes(message.userId)
      && !database.prepare("SELECT 1 FROM messenger_threads WHERE service = ? AND channel_id = ? AND chat_id = ?").get(service, message.channelId, request.chatId)) {
      throw new Error("이 채널에서 시작한 채팅만 번호로 이어갈 수 있습니다. 다른 채팅은 WAM 설정의 승인할 사용자만 부를 수 있습니다.");
    }
    // 답할 자리를 먼저 만든다. 못 만들면 결과를 볼 수 없는 채팅이 실행되므로 시작하지 않는다.
    const target = await connection.openThread(message, request.text.split("\n")[0]);
    if (chatId !== null) {
      if (["stopped", "error"].includes(this.chat(chatId)!.status)) sessions.start(chatId, true);
    } else {
      const provider = request.provider ?? row.provider;
      const adapter = this.adapterById.get(provider);
      const project = database.prepare("SELECT id, path, projectless FROM projects WHERE id = ? AND active = 1").get(request.projectId ?? row.project_id) as { id: number; path: string; projectless: number } | undefined;
      if (!adapter || !project) throw new Error("새 채팅을 시작할 프로젝트를 찾을 수 없습니다. WAM 설정을 확인해주세요.");
      assertProviderEnabled(database, provider, adapter.displayLabel);
      chatId = createUserChat(database, sessions, { project, provider, label: adapter.displayLabel, accountId: this.dependencies.accounts.requireForProvider(provider, null).id });
      writeAudit(database, user.id, "chat.create", "chat", chatId, { provider, projectId: project.id, service, externalUserId: message.userId });
    }
    const thread = this.bind(service, target, chatId);
    const { item } = queue.enqueueIdempotent(chatId, request.text, user, `${service}:${message.channelId}:${message.id}`, false, list(row.approvers).includes(message.userId) ? message.sentAt : 0);
    database.prepare("INSERT OR IGNORE INTO messenger_prompts(entry_id, thread_ref, chat_id) VALUES (?, ?, ?)").run(item.id, thread.id, chatId);
    writeAudit(database, user.id, "messenger.prompt", "chat", chatId, { service, externalUserId: message.userId, length: request.text.length });
    void queue.deliverFirst(chatId, item.id).catch((error) => log.warn("deliver_failed", { service, chatId, error: String(error) }));
    const waiting = !created && this.chat(chatId)?.busy ? " 지금 하는 작업이 끝나면 시작합니다." : "";
    await connection.send(target, `${created ? "새 채팅" : "채팅"} #${chatId}에 전달했습니다.${waiting}${message.hasFiles ? " 첨부 파일은 전달하지 못했습니다." : ""}\n${this.link(chatId)}`);
  }

  private link(chatId: number): string { return `${this.dependencies.publicUrl}/?chat=${chatId}`; }

  // 메신저에서 다룰 수 있는 채팅. 꺼 둔 프로젝트와 에이전트끼리 맡긴 작업은 뺀다.
  private chat(chatId: number): ChatRow | undefined {
    return this.dependencies.database.prepare("SELECT c.id, c.provider, c.status, c.busy, c.title, c.history_file FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ? AND c.delete_requested_at IS NULL AND c.origin = 'user' AND p.active = 1").get(chatId) as ChatRow | undefined;
  }

  private thread(service: MessengerName, channelId: string, threadId: string): ThreadRow | undefined {
    return this.dependencies.database.prepare("SELECT * FROM messenger_threads WHERE service = ? AND channel_id = ? AND thread_id = ?").get(service, channelId, threadId) as ThreadRow | undefined;
  }

  private bind(service: MessengerName, target: MessengerTarget, chatId: number): ThreadRow {
    this.dependencies.database.prepare(`INSERT INTO messenger_threads(service, channel_id, thread_id, chat_id) VALUES (?, ?, ?, ?)
      ON CONFLICT(service, channel_id, thread_id) DO UPDATE SET chat_id = excluded.chat_id, updated_at = CURRENT_TIMESTAMP`).run(service, target.channelId, target.threadId, chatId);
    return this.thread(service, target.channelId, target.threadId)!;
  }

  // 아직 답을 올리지 않은 요청이 있는 스레드. 큐에서 실제로 나간 요청만 보고, sending이면 보내는 중인 것도 넣는다.
  private waiting(chatId: number, sending = false): WaitingPrompt[] {
    return this.dependencies.database.prepare(`
      SELECT t.*, p.entry_id, q.text, q.created_at AS asked_at, q.updated_at AS sent_at FROM messenger_prompts p
      JOIN messenger_threads t ON t.id = p.thread_ref JOIN chat_prompt_queue q ON q.id = p.entry_id
      WHERE p.chat_id = ? AND p.state = 'waiting' AND q.status IN ('sent'${sending ? ", 'sending'" : ""}) ORDER BY q.updated_at
    `).all(chatId) as WaitingPrompt[];
  }

  // 지금 하고 있는 일을 시킨 스레드. 제 턴이 이미 끝났거나(#400), 그 뒤에 다른 곳에서 새 일을 시킨 요청은 뺀다.
  private running(chat: ChatRow): WaitingPrompt[] {
    return this.unanswered(chat.id, this.waiting(chat.id, true)).filter((item) => !this.superseded(chat, item));
  }

  // 요청 뒤에 메신저를 거치지 않은 글이 들어갔는지 본다. 보낸 기록과 대화 기록을 모두 확인해 하나라도 있으면 끝난 것으로 본다.
  private superseded(chat: ChatRow, item: WaitingPrompt): boolean {
    const sent = this.dependencies.database.prepare(`SELECT 1 FROM prompt_commands c JOIN chat_prompt_queue q ON q.id = ?
      WHERE c.chat_id = ? AND c.received_at > q.updated_at AND c.state NOT IN ('rejected', 'cancelled', 'reconciled_failed')
        AND NOT EXISTS (SELECT 1 FROM messenger_prompts p WHERE c.idempotency_key LIKE 'queue-dispatch:' || p.entry_id || ':%') LIMIT 1`).get(item.entry_id, chat.id);
    return Boolean(sent) || this.overtaken(chat, item);
  }

  // 기록에 이 요청 뒤로 메신저를 거치지 않은 글이 이미 들어갔는지 본다.
  private overtaken(chat: ChatRow, item: WaitingPrompt): boolean {
    const messages = this.messages(chat)?.messages ?? [];
    const start = promptIndex(messages, item.text, item.asked_at, item.sent_at);
    return start >= 0 ? this.laterTurns(chat.id, messages, start, item.sent_at).some((index) => !this.fromMessenger(chat.id, messages[index])) : messages.some((message) => isUserTurn(message) && Date.parse(message.createdAt) > utc(item.sent_at) && !this.fromMessenger(chat.id, message));
  }

  // 요청 뒤에 들어온 사용자 글의 자리. 한도가 풀려 WAM이 보낸 "계속"은 같은 일의 이어하기라, 요청 뒤에 보낸 횟수만큼 뺀다(#400).
  private laterTurns(chatId: number, messages: HistoryMessage[], start: number, sentAt: string): number[] {
    let { resumes } = this.dependencies.database.prepare("SELECT COUNT(*) AS resumes FROM audit_logs WHERE action = ? AND target_type = 'chat' AND target_id = ? AND created_at >= ?").get(RESUME_AUDIT, String(chatId), sentAt) as { resumes: number };
    const found: number[] = [];
    for (let index = start + 1; index < messages.length; index += 1) {
      const message = messages[index];
      if (!isUserTurn(message)) continue;
      if (resumes > 0 && message.content.trim() === RESUME_PROMPT && !this.fromMessenger(chatId, message)) resumes -= 1;
      else found.push(index);
    }
    return found;
  }

  // 기록의 글로 실제로 나간 메신저 요청. 같은 글을 여러 번 보냈으면 여럿이다.
  private sentAs(chatId: number, message: HistoryMessage): Array<{ entry_id: string; thread_ref: number; sent_at: string }> {
    return (this.dependencies.database.prepare(`SELECT p.entry_id, p.thread_ref, q.text, q.created_at AS asked_at, q.updated_at AS sent_at FROM messenger_prompts p JOIN chat_prompt_queue q ON q.id = p.entry_id
      WHERE p.chat_id = ? AND q.status IN ('sending', 'sent')`).all(chatId) as Array<{ entry_id: string; thread_ref: number; text: string; asked_at: string; sent_at: string }>)
      .filter((prompt) => Date.parse(message.createdAt) >= utc(prompt.asked_at) && isPrompt(message, prompt.text));
  }

  private fromMessenger(chatId: number, message: HistoryMessage): boolean { return this.sentAs(chatId, message).length > 0; }

  private messages(chat: ChatRow): HistorySession | null {
    const adapter = this.adapterById.get(chat.provider);
    return adapter && chat.history_file ? this.dependencies.history.get(adapter, chat.history_file) : null;
  }

  // 하던 일을 멈췄으면 이미 나간 요청을 끝낸다. 남겨 두면 다음 일의 권한 요청과 답이 그 스레드에 올라간다.
  turnInterrupted(chatId: number): void {
    this.finish(this.unanswered(chatId, this.waiting(chatId)).map((item) => item.entry_id));
  }

  // 이미 답을 마쳐 올리기만 하면 되는 요청을 뺀다. 그 뒤의 일을 멈추거나 넘겨도 앞선 답은 올려야 한다(#400).
  private unanswered(chatId: number, items: WaitingPrompt[]): WaitingPrompt[] {
    const chat = this.chat(chatId);
    return items.filter((item) => { const reply = chat && this.answer(chat, item); return !reply || (reply !== "checking" && reply.stopped); });
  }

  // 한도에 걸린 일이 다른 채팅에서 이어지면 그 답과 권한 요청도 처음 시킨 스레드로 가게 한다. entryId는 새 채팅에 넣은 이어하기 글이다.
  handOver(fromChatId: number, toChatId: number, entryId: string): void {
    const chat = this.chat(fromChatId); const latest = chat && this.running(chat).at(-1);
    const moving = this.unanswered(fromChatId, this.waiting(fromChatId, true)); const others = moving.filter((item) => item.id !== latest?.id);
    this.finish(moving.map((item) => item.entry_id));
    if (latest) this.dependencies.database.prepare("INSERT OR IGNORE INTO messenger_prompts(entry_id, thread_ref, chat_id) VALUES (?, ?, ?)").run(entryId, latest.id, toChatId);
    // 답은 한 스레드에만 올리므로, 같은 채팅에 일을 시킨 다른 스레드에는 이어지는 곳을 알린다.
    for (const item of new Map(others.map((other) => [other.id, other])).values()) {
      if (this.reachable(item.service, item.channel_id)) void this.connections.get(item.service)?.send({ channelId: item.channel_id, threadId: item.thread_id }, `한도에 걸려 다른 채팅에서 이어갑니다.\n${this.link(toChatId)}`).catch(() => undefined);
    }
  }

  // 답과 권한 요청을 올려도 되는 자리인지 본다. 허용에서 뺀 채널에는 진행 중이던 일의 내용도 올리지 않는다.
  private reachable(service: MessengerName, channelId: string): boolean {
    return list(this.row(service)?.allowed_channels ?? "[]").includes(channelId) || this.isDirect(service, channelId);
  }

  // 글을 받을 때 적어 둔 값으로 개인 대화인지 본다.
  private isDirect(service: MessengerName, channelId: string): boolean {
    return Boolean(this.dependencies.database.prepare("SELECT 1 FROM messenger_events WHERE service = ? AND channel_id = ? AND direct = 1 LIMIT 1").get(service, channelId));
  }

  private finish(entryIds: string[]): void {
    const update = this.dependencies.database.prepare("UPDATE messenger_prompts SET state = 'done' WHERE entry_id = ?");
    for (const id of entryIds) update.run(id);
  }

  // 요청이 무엇으로 끝났는지 정한다. 아직 하는 중이거나 한도가 풀리기를 기다리면 null, 확인 중이면 checking이다.
  // 제 턴이 끝난 요청에는 그 뒤에 시킨 일의 답을 올리지 않는다. 일하는 중에 들어온 메신저 요청은 한 턴에서 함께 답하므로 그 턴까지 본다.
  private answer(chat: ChatRow, item: WaitingPrompt): Reply | "checking" | null {
    const session = this.messages(chat);
    if (!session) return null;
    const { messages } = session;
    const start = promptIndex(messages, item.text, item.asked_at, item.sent_at);
    if (start < 0) return null;
    for (const until of [...this.laterTurns(chat.id, messages, start, item.sent_at), messages.length]) {
      const next = messages[until];
      const { end, running, turn } = requestResult(this.dependencies.database, chat, session, start, { until });
      if (end?.state === "checking") return "checking";
      if (end && !running && end.state !== "limit") {
        const reply = end.state === "answer" ? finalText(turn) : undefined;
        const text = end.state === "stopped" ? "WAM에서 작업을 멈췄습니다." : end.state === "error" ? `오류로 끝났습니다. ${end.detail}` : reply?.content;
        if (text) return { text, stopped: end.state === "stopped", endedAt: end.ended_at, later: Boolean(next), held: end.notice === "wanted" };
      }
      if (!next) break;
      if (running) {
        // 턴이 끝나지 않은 채 다음 글이 들어왔으면 그 앞의 글은 진행 중에 한 말이지 답이 아니다.
        if (this.fromMessenger(chat.id, next)) continue;
      }
      const followed = this.sentAs(chat.id, next).some((prompt) => prompt.thread_ref === item.id && prompt.entry_id !== item.entry_id && prompt.sent_at >= item.sent_at);
      // 자동으로 보낸 "계속"은 전송을 확인한 뒤에야 감사 기록에 남으므로, 다음 글이 들어온 때부터 기다렸다가 닫는다.
      return { text: followed ? null : this.overtakenNotice(chat.id), stopped: false, endedAt: next.createdAt, later: true, held: false };
    }
    return null;
  }

  // 답을 받기 전에 다른 일로 넘어간 스레드에는 안내만 남긴다.
  private overtakenNotice(chatId: number): string {
    return `답을 받기 전에 다른 일이 시작됐습니다.\n${this.link(chatId)}`;
  }

  // 작업 완료와 권한 요청은 다른 알림과 같은 길로 온다. 메신저에서 시작한 일만 그 스레드로 돌려준다.
  async notify(eventId: string, eventType: string, _text: string, presentation?: NotificationPresentation): Promise<void> {
    const chatId = presentation?.push?.chatId;
    if (!chatId) return;
    if (eventType === "task_completed" || eventType === "task_failed") await this.deliverAnswer(chatId);
    else if (eventType === "approval_requested") await this.requestApproval(chatId, eventId.replace(/^approval:/, ""));
  }

  // 기다리는 요청마다 제 턴의 답을 올린다. 한 턴에서 함께 답한 요청은 스레드마다 한 번만 올린다. 답(없으면 null)을 지금 올려도 되는지는 ready가 정한다.
  private async deliverAnswer(chatId: number, ready?: (reply: Reply | null) => boolean): Promise<void> {
    const chat = this.chat(chatId);
    if (!chat) return;
    const posts = new Map<string, { items: WaitingPrompt[]; text: string }>();
    for (const item of this.waiting(chatId)) {
      if (!this.reachable(item.service, item.channel_id)) { this.finish([item.entry_id]); continue; }
      if (!this.connections.get(item.service)) continue;
      const reply = this.answer(chat, item);
      if (reply !== "checking" && reply?.text === null) { this.finish([item.entry_id]); continue; }
      if (reply === "checking" || !(ready ? ready(reply) : reply ? !reply.held : this.overtaken(chat, item))) continue;
      const key = `${item.id}:${reply?.endedAt ?? ""}`;
      posts.set(key, { items: [...posts.get(key)?.items ?? [], item], text: reply?.text ?? this.overtakenNotice(chatId) });
    }
    // 보내는 동안 다시 불려도 두 번 올리지 않게 먼저 끝난 것으로 표시하고, 실패하면 되돌린다.
    for (const { items } of posts.values()) this.finish(items.map((item) => item.entry_id));
    for (const { items, text } of posts.values()) {
      const { service, channel_id: channelId, thread_id: threadId } = items[0]; const target = { channelId, threadId };
      try {
        const connection = this.connections.get(service);
        if (!connection) throw new Error("메신저 연결이 끊겼습니다.");
        const { truncated } = splitText(text, service === "slack" ? 3_500 : 1_900);
        await connection.send(target, text);
        // 답은 이미 올렸으므로, 덧붙이는 안내가 실패해도 답을 다시 올리지 않는다.
        if (truncated) await connection.send(target, `답이 길어 앞부분만 올렸습니다. 전체 답: ${this.link(chatId)}`).catch((error) => log.warn("answer_note_failed", { service, chatId, error: String(error) }));
      } catch (error) {
        const restore = this.dependencies.database.prepare("UPDATE messenger_prompts SET state = 'waiting' WHERE entry_id = ?");
        for (const item of items) restore.run(item.entry_id);
        log.warn("answer_failed", { service, chatId, error: String(error) });
      }
    }
  }

  // 메신저에서 시킨 일을 하는 동안의 권한 요청만 올린다. 대기 중이면 지금 요청은 다른 사람이 하던 일의 것이다.
  // 이미 올린 스레드는 건너뛰고, 보내지 못한 것은 tick에서 다시 부른다.
  private async requestApproval(chatId: number, approvalId: string): Promise<void> {
    const { database } = this.dependencies;
    const approval = database.prepare("SELECT request_type, request_payload, provider FROM approvals WHERE id = ? AND status = 'pending'").get(approvalId) as { request_type: string; request_payload: string; provider: Provider } | undefined;
    if (!approval) return;
    const payload = JSON.parse(approval.request_payload) as Record<string, unknown>;
    const simple = approval.request_type === "permission" ? isExecutionPermission(payload) : DECISION_REQUESTS.has(approval.request_type);
    const detail = approvalDetail(approval.request_type, payload);
    const chat = this.chat(chatId);
    const threads = new Map((chat ? this.running(chat) : []).map((item) => [item.id, item]));
    for (const thread of threads.values()) {
      const connection = this.connections.get(thread.service); const key = `${approvalId}:${thread.id}`;
      if (!connection || !this.reachable(thread.service, thread.channel_id) || this.askingApprovals.has(key)) continue;
      if (database.prepare("SELECT 1 FROM messenger_approvals WHERE approval_id = ? AND thread_ref = ?").get(approvalId, thread.id)) continue;
      const target = { channelId: thread.channel_id, threadId: thread.thread_id };
      const canApprove = simple && detail.complete && list(this.row(thread.service)?.approvers ?? "[]").length > 0;
      const text = `${simple ? "권한을 요청했습니다." : "답이 필요합니다."}\n${detail.text}${canApprove ? "" : `\nWAM에서 답해주세요: ${this.link(chatId)}`}`;
      this.askingApprovals.add(key);
      try {
        const id = await connection.send(target, text, canApprove ? [{ label: "허용", value: `wam:accept:${approvalId}` }, { label: "거부", value: `wam:decline:${approvalId}`, danger: true }] : undefined);
        database.prepare("INSERT OR REPLACE INTO messenger_approvals(approval_id, thread_ref, message_id) VALUES (?, ?, ?)").run(approvalId, thread.id, id);
      } catch (error) {
        log.warn("approval_failed", { service: thread.service, chatId, error: String(error) });
      } finally { this.askingApprovals.delete(key); }
    }
  }

  private async act(service: MessengerName, action: IncomingAction): Promise<void> {
    const match = /^wam:(accept|decline):([\w-]{8,64})$/.exec(action.value);
    const row = this.row(service);
    const user = row?.enabled ? this.owner(row) : null;
    if (!match || !row || !user) return;
    const { database, approvals } = this.dependencies;
    if (!list(row.approvers).includes(action.userId) || !list(row.allowed_users).includes(action.userId)) return action.whisper("이 요청을 승인할 권한이 없습니다. WAM 설정에서 승인할 사용자로 등록해야 합니다.");
    const [, decision, approvalId] = match as unknown as [string, "accept" | "decline", string];
    // 우리가 그 자리에 올린 버튼만 받는다. 다른 요청 ID를 넣거나 다른 메시지에서 승인할 수 없다.
    const sent = database.prepare("SELECT t.channel_id FROM messenger_approvals a JOIN messenger_threads t ON t.id = a.thread_ref WHERE a.approval_id = ? AND t.service = ? AND a.message_id = ? AND ? IN (t.channel_id, t.thread_id)")
      .get(approvalId, service, action.messageId, action.placeId) as { channel_id: string } | undefined;
    const approval = database.prepare("SELECT chat_id, request_type, request_payload, status, decision FROM approvals WHERE id = ?").get(approvalId) as { chat_id: number; request_type: string; request_payload: string; status: string; decision: string | null } | undefined;
    if (!sent || !approval) return action.close("이미 끝난 요청입니다.");
    if (!this.reachable(service, sent.channel_id)) return action.close(REMOVED_CHANNEL);
    const detail = approvalDetail(approval.request_type, JSON.parse(approval.request_payload) as Record<string, unknown>);
    database.prepare("DELETE FROM messenger_approvals WHERE approval_id = ?").run(approvalId);
    try {
      approvals.decide(approvalId, decision, user);
    } catch (error) {
      // 누르기 전에 끝난 요청이면 무엇으로 끝났는지, 아니면 받지 못한 이유를 알린다.
      const why = approval.status !== "pending" ? this.approvalEnded(approval.chat_id, approval.decision) : error instanceof TextError ? error.message : "다른 곳에서 이미 처리한 요청입니다.";
      return action.close(`${why}\n${detail.text}`);
    }
    writeAudit(database, user.id, "approval.decide", "approval", approvalId, { decision, service, externalUserId: action.userId, chatId: approval.chat_id });
    await action.close(`${decision === "accept" ? "허용했습니다." : "거부했습니다."}\n${detail.text}`);
  }

  // 이미 끝난 권한 요청이 무엇으로 끝났는지 적는다. 제때 답하지 않은 것을 거부한 것으로 적지 않는다(#432).
  private approvalEnded(chatId: number, decision: string | null): string {
    if (decision === "expired") return `제때 답이 없어 실행하지 않았습니다. 이어서 하려면 WAM에서 다시 묻기를 눌러 주세요.\n${this.link(chatId)}`;
    const result = decision === null ? "" : decision.startsWith("accept") ? "(허용)" : decision === "dismiss" ? "(닫힘)" : "(거부)";
    return `권한 요청이 처리됐습니다${result}.`;
  }

  // 알림을 놓친 답, 보내지 못한 요청, 다른 곳에서 처리한 승인 버튼을 정리한다.
  async tick(): Promise<void> {
    const { database } = this.dependencies;
    try {
      const chats = database.prepare("SELECT DISTINCT chat_id FROM messenger_prompts WHERE state = 'waiting'").all() as Array<{ chat_id: number }>;
      for (const { chat_id: chatId } of chats) {
        const chat = this.chat(chatId);
        const failed = database.prepare(`SELECT t.*, p.entry_id, q.status, q.error, q.text, q.created_at AS asked_at, q.updated_at AS sent_at FROM messenger_prompts p JOIN messenger_threads t ON t.id = p.thread_ref
          JOIN chat_prompt_queue q ON q.id = p.entry_id WHERE p.chat_id = ? AND p.state = 'waiting'`).all(chatId) as Array<ThreadRow & { entry_id: string; status: string; error: string | null; text: string; asked_at: string; sent_at: string }>;
        for (const item of failed) {
          const stopped = item.status === "sent" && (!chat || (!chat.busy && ["stopped", "error"].includes(chat.status)));
          if (item.status !== "failed" && item.status !== "cancelled" && !stopped) continue;
          const reply = stopped && chat ? this.answer(chat, item) : null;
          if (reply) { if (reply !== "checking") await this.deliverAnswer(chatId, (ended) => ended !== null); continue; }
          this.finish([item.entry_id]);
          if (!this.reachable(item.service, item.channel_id)) continue;
          const reason = item.status === "cancelled" ? "요청이 WAM에서 취소됐습니다." : item.status === "failed" ? `요청을 전달하지 못했습니다. ${item.error ?? ""}` : "답을 받기 전에 채팅이 종료됐습니다.";
          await this.connections.get(item.service)?.send({ channelId: item.channel_id, threadId: item.thread_id }, `${reason.trim()}\n${this.link(chatId)}`).catch(() => undefined);
        }
        // 연결이 끊겨 올리지 못한 권한 요청을 다시 올린다. 방금 생긴 것은 알림이 올리는 중이다.
        const pending = database.prepare("SELECT id FROM approvals WHERE chat_id = ? AND status = 'pending' AND created_at <= datetime('now', ?)").all(chatId, `-${APPROVAL_RETRY_SECONDS} seconds`) as Array<{ id: string }>;
        for (const { id } of pending) await this.requestApproval(chatId, id);
        // 서버가 다시 켜지는 사이 끝난 작업은 완료 알림이 오지 않으므로 기록을 보고 올린다.
        // 채팅이 아직 일하고 있어도, 그 뒤에 다른 질문이 이어진 턴은 이미 끝난 것이다.
        const idle = Boolean(chat && !chat.busy && !listOpenSourceDelegations(database, chatId).length);
        await this.deliverAnswer(chatId, (reply) => reply !== null && (idle || reply.later) && Date.now() - Date.parse(reply.endedAt) > ANSWER_FALLBACK_MS);
      }
      const closed = database.prepare(`SELECT t.*, m.approval_id, m.message_id, a.decision, a.chat_id AS asked_by FROM messenger_approvals m JOIN messenger_threads t ON t.id = m.thread_ref
        LEFT JOIN approvals a ON a.id = m.approval_id WHERE a.id IS NULL OR a.status != 'pending'`).all() as Array<ThreadRow & { approval_id: string; message_id: string; decision: string | null; asked_by: number | null }>;
      for (const item of closed) {
        database.prepare("DELETE FROM messenger_approvals WHERE approval_id = ? AND thread_ref = ?").run(item.approval_id, item.id);
        await this.connections.get(item.service)?.replace({ channelId: item.channel_id, threadId: item.thread_id }, item.message_id, this.approvalEnded(item.asked_by ?? item.chat_id, item.decision)).catch(() => undefined);
      }
      // 허용에서 뺀 채널에 남은 버튼을 지운다.
      const open = database.prepare("SELECT t.*, m.approval_id, m.message_id FROM messenger_approvals m JOIN messenger_threads t ON t.id = m.thread_ref").all() as Array<ThreadRow & { approval_id: string; message_id: string }>;
      for (const item of open) {
        const connection = this.connections.get(item.service);
        if (!connection || this.reachable(item.service, item.channel_id)) continue;
        database.prepare("DELETE FROM messenger_approvals WHERE approval_id = ? AND thread_ref = ?").run(item.approval_id, item.id);
        await connection.replace({ channelId: item.channel_id, threadId: item.thread_id }, item.message_id, REMOVED_CHANNEL).catch(() => undefined);
      }
      // 끊긴 동안 온 글을 찾는 기준만 남기면 되므로 오래된 기록은 지운다.
      database.prepare("DELETE FROM messenger_events WHERE received_at < datetime('now', '-30 days')").run();
      database.prepare("DELETE FROM messenger_prompts WHERE state = 'done' AND created_at < datetime('now', '-30 days')").run();
    } catch (error) {
      log.warn("tick_failed", { error: String(error) });
    }
  }

  // 끊긴 동안 온 글을 찾는다. 말을 주고받은 적이 있는 자리만, 마지막으로 받은 글 다음부터 본다.
  private async catchUp(service: MessengerName): Promise<void> {
    const connection = this.connections.get(service);
    const row = this.row(service);
    if (!connection || !row) return;
    const channels = new Set(list(row.allowed_channels));
    const places = this.dependencies.database.prepare(`
      SELECT channel_id, thread_id, message_id FROM messenger_events WHERE rowid IN (
        SELECT MAX(rowid) FROM messenger_events WHERE service = ? AND received_at > datetime('now', '-7 days') GROUP BY channel_id, thread_id
      ) ORDER BY rowid DESC LIMIT 30
    `).all(service) as Array<{ channel_id: string; thread_id: string; message_id: string }>;
    // 첫 요청 뒤로 답글이 없던 스레드는 받은 글이 없다. 두 서비스 모두 스레드 ID가 첫 글의 ID라 그다음부터 본다.
    const threads = this.dependencies.database.prepare(`SELECT channel_id, thread_id, thread_id AS message_id FROM messenger_threads t WHERE service = ? AND thread_id != ''
      AND updated_at > datetime('now', '-7 days') AND NOT EXISTS (SELECT 1 FROM messenger_events e WHERE e.service = t.service AND e.channel_id = t.channel_id AND e.thread_id = t.thread_id)
      ORDER BY updated_at DESC LIMIT 20`).all(service) as typeof places;
    for (const place of [...places, ...threads]) {
      // 허용 목록에 없다고 개인 대화로 보면, 목록에서 뺀 채널의 글이 멘션 없이도 실행된다.
      const direct = this.isDirect(service, place.channel_id);
      if (!direct && !channels.has(place.channel_id)) continue;
      try {
        for (const message of await connection.missed({ channelId: place.channel_id, threadId: place.thread_id }, place.message_id, direct)) this.receive(service, message);
      } catch (error) {
        log.warn("catch_up_place_failed", { service, error: String(error) });
      }
    }
  }
}

// 승인 메시지에 넣을 설명. 다 보여줄 수 없는 요청은 complete가 false이고, 버튼 대신 WAM에서 확인하게 한다.
// 터미널 화면에서 읽은 요청은 앞부분이 화면 밖으로 밀렸는지 알 수 없어 언제나 false다.
function approvalDetail(requestType: string, payload: Record<string, unknown>): { text: string; complete: boolean } {
  const input = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input as Record<string, unknown> : null;
  const fence = (value: string): string => `\`\`\`\n${value.slice(0, 1_200).replaceAll("```", "'''")}\n\`\`\``;
  if (input && typeof payload.tool_name === "string") {
    // 설명이 길면 잘라 숨기지 않고 다른 값과 함께 보여준다.
    const { description, ...others } = input; const brief = typeof description === "string" && description.length <= 200 && !/[\r\n]/.test(description);
    const rest = brief || description == null ? others : input;
    const only = Object.keys(rest).length === 1 ? Object.values(rest)[0] : null;
    const shown = typeof only === "string" ? only : JSON.stringify(rest, null, 1);
    return { text: `${payload.tool_name}${brief ? ` · ${description}` : ""}\n${fence(shown)}`, complete: shown.length <= 1_200 };
  }
  const summary = typeof payload.summary === "string" && payload.summary.trim() ? payload.summary.trim() : approvalNotificationDetail(requestType, payload) ?? "";
  return { text: fence(summary), complete: false };
}
