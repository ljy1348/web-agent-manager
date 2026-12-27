import WebSocket from "ws";
import { reconnectDelay, splitText, type IncomingMessage, type MessengerButton, type MessengerConnection, type MessengerHandlers, type MessengerTarget, type SecretReader } from "./messenger-connection";

const PING_INTERVAL_MS = 30_000;
const TEXT_LIMIT = 3_500;
const SECTION_LIMIT = 3_000;

interface SlackMessage { type?: string; subtype?: string; channel_type?: string; user?: string; bot_id?: string; text?: string; ts?: string; thread_ts?: string; channel?: string; files?: unknown[] }
interface SlackResult { ok?: boolean; error?: string; [key: string]: unknown }

// Slack 표기를 일반 글로 바꾼다. 봇을 부른 부분은 지우고 링크는 주소만 남긴다.
export function fromSlackText(text: string, botId: string): string {
  return text.replaceAll(`<@${botId}>`, "").replace(/<((?:https?|mailto):[^|>]+)(?:\|[^>]*)?>/g, "$1").replace(/<#\w+\|([^>]*)>/g, "#$1")
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&").trim();
}

// 답변의 마크다운을 Slack 표기로 바꾼다. <, >를 먼저 막아 답변 속 글이 전체 호출(@channel)이 되지 않게 한다.
export function toSlackText(text: string): string {
  const escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return escaped.split(/(```[\s\S]*?```|`[^`\n]+`)/).map((part, index) => index % 2 ? part.replace(/^```\w+\n/, "```\n") : part
    .replace(/^&gt; /gm, "> ")
    .replace(/^#{1,6}\s+(.+)$/gm, (_all, title: string) => `*${title.replaceAll("**", "")}*`)
    .replace(/\*\*(.+?)\*\*/g, "*$1*")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, "<$2|$1>")).join("");
}

// Slack 오류 이름을 사용자가 고칠 수 있는 말로 바꾼다.
function explain(error: string): string {
  if (/invalid_auth|not_authed|account_inactive|token_revoked|token_expired|not_allowed_token_type/.test(error)) return "Slack 토큰이 올바르지 않습니다. 토큰을 다시 입력해주세요.";
  if (/missing_scope/.test(error)) return "Slack 앱 권한이 부족합니다. 앱 설정을 다시 붙여 넣고 워크스페이스에 재설치해주세요.";
  if (/not_in_channel|channel_not_found/.test(error)) return "Slack 채널에 앱을 초대해주세요.";
  return `Slack 오류: ${error}`;
}

// Socket Mode로 WAM이 먼저 접속해 글과 버튼을 받는다. 받을 포트를 열지 않는다.
export class SlackConnection implements MessengerConnection {
  private socket: WebSocket | null = null;
  private timer?: NodeJS.Timeout;
  private stopped = true;
  private failures = 0;
  private botId = "";

  constructor(private readonly secrets: SecretReader, private readonly handlers: MessengerHandlers, private readonly apiBase = "https://slack.com/api") {}

  start(): void { this.stopped = false; void this.connect(); }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.socket?.terminate();
    this.socket = null;
  }

  private async call(method: string, body: Record<string, unknown>, token: "bot" | "app" = "bot"): Promise<SlackResult> {
    let result: SlackResult = {};
    await this.secrets(token, async (secret) => {
      for (let attempt = 0; ; attempt += 1) {
        const response = await fetch(`${this.apiBase}/${method}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams(Object.entries(body).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)])),
          signal: AbortSignal.timeout(15_000),
        });
        if (response.status === 429 && attempt < 2) {
          await response.body?.cancel();
          await new Promise((resolve) => setTimeout(resolve, Math.min(30, Number(response.headers.get("retry-after")) || 1) * 1_000));
          continue;
        }
        result = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` })) as SlackResult;
        return;
      }
    });
    if (!result.ok) throw new Error(explain(String(result.error ?? "알 수 없음")));
    return result;
  }

  private async connect(): Promise<void> {
    clearTimeout(this.timer);
    if (this.stopped) return;
    if (!this.socket) this.handlers.state("connecting");
    try {
      if (!this.botId) this.botId = String((await this.call("auth.test", {})).user_id ?? "");
      const { url } = await this.call("apps.connections.open", {}, "app");
      if (this.stopped) return;
      this.open(String(url));
    } catch (error) {
      this.retry(error instanceof Error ? error.message : String(error));
    }
  }

  private retry(message?: string): void {
    if (this.stopped) return;
    this.handlers.state(message ? "error" : "connecting", message);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.connect(), reconnectDelay(this.failures++));
    this.timer.unref();
  }

  private open(url: string): void {
    const socket = new WebSocket(url, { handshakeTimeout: 15_000 });
    // 새 연결이 열리기 전까지 이전 연결도 받아 갱신하는 동안 글을 놓치지 않는다.
    this.socket = socket;
    let alive = true;
    const ping = setInterval(() => { if (!alive) return socket.terminate(); alive = false; socket.ping(); }, PING_INTERVAL_MS);
    ping.unref();
    socket.on("pong", () => { alive = true; });
    socket.on("message", (data) => { alive = true; this.receive(socket, data.toString()); });
    socket.on("error", () => undefined);
    socket.on("close", () => { clearInterval(ping); if (this.socket === socket) { this.socket = null; this.retry(); } });
  }

  private receive(socket: WebSocket, raw: string): void {
    let envelope: { type?: string; reason?: string; envelope_id?: string; payload?: Record<string, any> };
    try { envelope = JSON.parse(raw); } catch { return; }
    // Slack이 다시 보내지 않도록 처리하기 전에 받았다고 알린다. 처리는 저장된 메시지 ID로 한 번만 한다.
    if (envelope.envelope_id) socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
    if (this.stopped) return;
    if (envelope.type === "hello") {
      if (this.socket !== socket) return;
      this.failures = 0;
      this.handlers.state("connected");
      this.handlers.ready();
    } else if (envelope.type === "disconnect") {
      if (envelope.reason === "link_disabled") {
        this.socket = null;
        socket.close();
        this.retry("Slack 앱에서 Socket Mode가 꺼져 있습니다.");
      } else if (this.socket === socket) void this.connect();
    } else if (envelope.type === "events_api") {
      const event = envelope.payload?.event as SlackMessage | undefined;
      if (event?.type === "app_mention" || (event?.type === "message" && event.channel_type === "im")) {
        const message = this.toMessage(event, event.channel ?? "", event.type === "message");
        if (message) this.handlers.message(message);
      }
    } else if (envelope.type === "interactive" && envelope.payload?.type === "block_actions") this.receiveAction(envelope.payload);
  }

  // 봇이 쓴 글, 수정·삭제 알림은 요청이 아니다.
  private toMessage(event: SlackMessage, channelId: string, direct: boolean): IncomingMessage | null {
    if (!event.user || !event.ts || !channelId || event.bot_id || event.user === this.botId) return null;
    if (event.subtype && event.subtype !== "file_share" && event.subtype !== "thread_broadcast") return null;
    const inThread = Boolean(event.thread_ts && event.thread_ts !== event.ts);
    return {
      id: event.ts, channelId, threadId: inThread ? event.thread_ts! : "", inThread, direct, userId: event.user,
      text: fromSlackText(event.text ?? "", this.botId), sentAt: Number(event.ts) * 1_000, hasFiles: Boolean(event.files?.length),
    };
  }

  private receiveAction(payload: Record<string, any>): void {
    const channel = String(payload.channel?.id ?? payload.container?.channel_id ?? "");
    const messageTs = String(payload.message?.ts ?? payload.container?.message_ts ?? "");
    const threadId = String(payload.message?.thread_ts ?? "");
    const value = String(payload.actions?.[0]?.value ?? "");
    const userId = String(payload.user?.id ?? "");
    if (!channel || !messageTs || !value || !userId) return;
    this.handlers.action({
      userId, value, placeId: channel, messageId: messageTs,
      whisper: async (text) => { await this.call("chat.postEphemeral", { channel, user: userId, text: toSlackText(text), ...(threadId ? { thread_ts: threadId } : {}) }); },
      close: (text) => this.replace({ channelId: channel, threadId }, messageTs, text),
    });
  }

  async openThread(message: IncomingMessage): Promise<MessengerTarget> {
    return { channelId: message.channelId, threadId: message.threadId || message.id };
  }

  async send(target: MessengerTarget, text: string, buttons?: MessengerButton[]): Promise<string> {
    const { parts } = splitText(text, TEXT_LIMIT);
    let id = "";
    // 버튼이 있는 메시지는 3,000자까지만 보인다. 넘으면 내용을 먼저 따로 올리고 버튼을 이어 붙인다.
    if (buttons && toSlackText(parts.at(-1) ?? "").length > SECTION_LIMIT) parts.push("위 요청에 답해주세요.");
    for (const [index, part] of parts.entries()) {
      const body = toSlackText(part);
      const blocks = buttons && index === parts.length - 1 ? [
        { type: "section", text: { type: "mrkdwn", text: body } },
        { type: "actions", elements: buttons.map((button, order) => ({ type: "button", action_id: `wam_${order}`, text: { type: "plain_text", text: button.label }, value: button.value, style: button.danger ? "danger" : "primary" })) },
      ] : undefined;
      const sent = await this.call("chat.postMessage", { channel: target.channelId, thread_ts: target.threadId, text: body, unfurl_links: "false", unfurl_media: "false", ...(blocks ? { blocks } : {}) });
      id = String(sent.ts ?? "");
    }
    return id;
  }

  async replace(target: MessengerTarget, messageId: string, text: string): Promise<void> {
    const body = toSlackText(splitText(text, 2_800, 1).parts[0] ?? "");
    await this.call("chat.update", { channel: target.channelId, ts: messageId, text: body, blocks: [{ type: "section", text: { type: "mrkdwn", text: body } }] });
  }

  async missed(target: MessengerTarget, afterId: string, direct: boolean): Promise<IncomingMessage[]> {
    const method = target.threadId ? "conversations.replies" : "conversations.history";
    const result = await this.call(method, { channel: target.channelId, oldest: afterId, limit: 100, ...(target.threadId ? { ts: target.threadId } : {}) });
    return ((result.messages as SlackMessage[] | undefined) ?? [])
      .filter((event) => event.ts && Number(event.ts) > Number(afterId) && (direct || event.text?.includes(`<@${this.botId}>`)))
      .map((event) => this.toMessage(event, target.channelId, direct))
      .filter((message): message is IncomingMessage => Boolean(message))
      .sort((left, right) => left.sentAt - right.sentAt);
  }
}
