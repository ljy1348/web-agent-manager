import WebSocket from "ws";
import { reconnectDelay, splitText, type IncomingMessage, type MessengerButton, type MessengerConnection, type MessengerHandlers, type MessengerTarget, type SecretReader } from "./messenger-connection";
import { TextError } from "../core/text-error";

// GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES. 봇을 부른 글과 DM은 내용 읽기 권한(MESSAGE_CONTENT) 없이도 온다.
const INTENTS = 1 | 512 | 4096;
const TEXT_LIMIT = 1_900;
const THREAD_TYPES = new Set([10, 11, 12]);
const FATAL_CLOSE: Record<number, string> = {
  4004: "Discord 봇 토큰이 올바르지 않습니다. 토큰을 다시 입력해주세요.",
  4010: "Discord가 연결을 거절했습니다(4010).",
  4011: "봇이 너무 많은 서버에 들어가 있어 연결할 수 없습니다.",
  4012: "Discord 연결 규격이 바뀌었습니다. WAM을 업데이트해주세요.",
  4013: "Discord가 연결을 거절했습니다(4013).",
  4014: "Discord가 필요한 권한을 허용하지 않았습니다(4014).",
};

interface DiscordMessage { id: string; channel_id: string; guild_id?: string; content?: string; timestamp?: string; type?: number; author?: { id: string; bot?: boolean }; mentions?: Array<{ id: string }>; attachments?: unknown[] }

// Discord 메시지 ID에 들어 있는 보낸 시각을 꺼낸다.
function snowflakeTime(id: string): number { return Number(BigInt(id) >> 22n) + 1_420_070_400_000; }

// Gateway로 WAM이 먼저 접속해 글과 버튼을 받는다. 받을 포트를 열지 않는다.
export class DiscordConnection implements MessengerConnection {
  private socket: WebSocket | null = null;
  private timer?: NodeJS.Timeout;
  private stopped = true;
  private failures = 0;
  private botId = "";
  private sequence: number | null = null;
  private session: { id: string; url: string } | null = null;
  // 스레드가 속한 채널. 허용한 채널인지 확인할 때 쓴다.
  private readonly parents = new Map<string, string | null>();

  constructor(
    private readonly secrets: SecretReader,
    private readonly handlers: MessengerHandlers,
    private readonly apiBase = "https://discord.com/api/v10",
    private readonly gatewayUrl = "wss://gateway.discord.gg",
  ) {}

  start(): void { this.stopped = false; this.connect(); }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.socket?.close(1000);
    this.socket = null;
  }

  private async call(method: string, route: string, body?: unknown): Promise<any> {
    let result: any;
    await this.secrets("bot", async (secret) => {
      for (let attempt = 0; ; attempt += 1) {
        const response = await fetch(`${this.apiBase}${route}`, {
          method,
          headers: { Authorization: `Bot ${secret}`, "User-Agent": "DiscordBot (web-agent-manager, 1)", ...(body ? { "Content-Type": "application/json" } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(15_000),
        });
        const data = await response.json().catch(() => null) as { message?: string; retry_after?: number } | null;
        if (response.status === 429 && attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(30, data?.retry_after ?? 1) * 1_000));
          continue;
        }
        if (response.status === 403) throw new TextError("Discord 봇 권한이 부족합니다. 채널 보기, 메시지 보내기, 공개 스레드 만들기, 스레드에서 메시지 보내기를 허용해주세요.");
        if (!response.ok) throw new TextError("Discord 오류: {error}", { error: data?.message ?? `HTTP ${response.status}` });
        result = data;
        return;
      }
    });
    return result;
  }

  private connect(): void {
    clearTimeout(this.timer);
    if (this.stopped) return;
    this.handlers.state("connecting");
    const socket = new WebSocket(`${this.session?.url ?? this.gatewayUrl}/?v=10&encoding=json`, { handshakeTimeout: 15_000 });
    this.socket = socket;
    let heartbeat: NodeJS.Timeout | undefined;
    let acknowledged = true;
    const beat = (): void => {
      // 답이 없으면 끊긴 연결이다. 1000·1001이 아닌 방식으로 끊어야 이어받을 수 있다.
      if (!acknowledged) return socket.terminate();
      acknowledged = false;
      socket.send(JSON.stringify({ op: 1, d: this.sequence }));
    };
    socket.on("message", (data) => {
      let packet: { op: number; d: any; s: number | null; t: string | null };
      try { packet = JSON.parse(data.toString()); } catch { return; }
      if (packet.s != null) this.sequence = packet.s;
      if (packet.op === 10) {
        const interval = Number(packet.d.heartbeat_interval);
        heartbeat = setTimeout(() => { beat(); heartbeat = setInterval(beat, interval); heartbeat.unref(); }, interval * Math.random());
        heartbeat.unref();
        void this.identify(socket);
      } else if (packet.op === 11) acknowledged = true;
      else if (packet.op === 1) { acknowledged = true; beat(); }
      else if (packet.op === 7) socket.terminate();
      else if (packet.op === 9) {
        if (!packet.d) { this.session = null; this.sequence = null; }
        // 바로 다시 로그인하면 거절되므로 잠깐 기다린다.
        setTimeout(() => socket.terminate(), 1_000 + Math.random() * 4_000).unref();
      } else if (packet.op === 0) this.dispatch(packet.t ?? "", packet.d);
    });
    socket.on("error", () => undefined);
    socket.on("close", (code) => {
      clearTimeout(heartbeat);
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.stopped) return;
      if (FATAL_CLOSE[code]) return this.handlers.state("error", FATAL_CLOSE[code]);
      if (code === 4007 || code === 4009) { this.session = null; this.sequence = null; }
      this.handlers.state("connecting");
      this.timer = setTimeout(() => this.connect(), reconnectDelay(this.failures++));
      this.timer.unref();
    });
  }

  private async identify(socket: WebSocket): Promise<void> {
    await this.secrets("bot", async (secret) => {
      socket.send(JSON.stringify(this.session
        ? { op: 6, d: { token: secret, session_id: this.session.id, seq: this.sequence } }
        : { op: 2, d: { token: secret, intents: INTENTS, properties: { os: process.platform, browser: "web-agent-manager", device: "web-agent-manager" } } }));
    }).catch(() => socket.terminate());
  }

  private dispatch(type: string, data: any): void {
    if (this.stopped) return;
    if (type === "READY") {
      this.session = { id: data.session_id, url: data.resume_gateway_url };
      this.botId = data.user.id;
    }
    if (type === "READY" || type === "RESUMED") {
      this.failures = 0;
      this.handlers.state("connected");
      this.handlers.ready();
    } else if (type === "MESSAGE_CREATE") {
      const direct = !data.guild_id;
      if (direct || this.mentionsBot(data)) void this.toMessage(data, direct).then((message) => { if (message) this.handlers.message(message); }).catch(() => undefined);
    } else if (type === "INTERACTION_CREATE" && data.type === 3) this.receiveAction(data);
  }

  private mentionsBot(message: DiscordMessage): boolean { return Boolean(message.mentions?.some((user) => user.id === this.botId)); }

  // 스레드면 부모 채널 ID, 아니면 null.
  private async parentOf(channelId: string): Promise<string | null> {
    if (!this.parents.has(channelId)) {
      const channel = await this.call("GET", `/channels/${channelId}`) as { type: number; parent_id?: string };
      if (this.parents.size > 1_000) this.parents.clear();
      this.parents.set(channelId, THREAD_TYPES.has(channel.type) ? channel.parent_id ?? null : null);
    }
    return this.parents.get(channelId) ?? null;
  }

  // 일반 글(0)과 답장(19)만 요청으로 본다. 입장·고정 같은 안내 글은 뺀다.
  private async toMessage(message: DiscordMessage, direct: boolean): Promise<IncomingMessage | null> {
    if (!message.author || message.author.bot || message.author.id === this.botId || (message.type !== undefined && message.type !== 0 && message.type !== 19)) return null;
    const parent = direct ? null : await this.parentOf(message.channel_id);
    return {
      id: message.id, channelId: parent ?? message.channel_id, threadId: parent ? message.channel_id : "", inThread: direct || Boolean(parent), direct,
      userId: message.author.id, text: (message.content ?? "").replace(new RegExp(`<@!?${this.botId}>`, "g"), "").trim(),
      sentAt: snowflakeTime(message.id), hasFiles: Boolean(message.attachments?.length),
    };
  }

  private receiveAction(data: any): void {
    const userId = String(data.member?.user?.id ?? data.user?.id ?? "");
    const value = String(data.data?.custom_id ?? "");
    if (!userId || !value) return;
    // 응답 주소에 일회용 토큰이 들어 있어 봇 토큰이 필요 없다. 3초 안에 답해야 한다.
    const respond = async (body: unknown): Promise<void> => {
      const response = await fetch(`${this.apiBase}/interactions/${data.id}/${data.token}/callback`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(3_000) });
      await response.body?.cancel();
    };
    this.handlers.action({
      userId, value, placeId: String(data.channel_id ?? data.message?.channel_id ?? ""), messageId: String(data.message?.id ?? ""),
      whisper: (text) => respond({ type: 4, data: { content: text.slice(0, TEXT_LIMIT), flags: 64, allowed_mentions: { parse: [] } } }),
      close: (text) => respond({ type: 7, data: { content: splitText(text, TEXT_LIMIT, 1).parts[0], components: [], allowed_mentions: { parse: [] } } }),
    });
  }

  async openThread(message: IncomingMessage, title: string): Promise<MessengerTarget> {
    if (message.direct || message.threadId) return { channelId: message.channelId, threadId: message.threadId };
    const thread = await this.call("POST", `/channels/${message.channelId}/messages/${message.id}/threads`, { name: title.slice(0, 90) || "WAM", auto_archive_duration: 1440 }) as { id: string };
    this.parents.set(thread.id, message.channelId);
    return { channelId: message.channelId, threadId: thread.id };
  }

  async send(target: MessengerTarget, text: string, buttons?: MessengerButton[]): Promise<string> {
    const { parts } = splitText(text, TEXT_LIMIT);
    let id = "";
    for (const [index, part] of parts.entries()) {
      const components = buttons && index === parts.length - 1
        ? [{ type: 1, components: buttons.map((button) => ({ type: 2, style: button.danger ? 4 : 3, label: button.label, custom_id: button.value })) }] : undefined;
      const sent = await this.call("POST", `/channels/${target.threadId || target.channelId}/messages`, { content: part, components, flags: 4, allowed_mentions: { parse: [] } }) as { id: string };
      id = sent.id;
    }
    return id;
  }

  async replace(target: MessengerTarget, messageId: string, text: string): Promise<void> {
    await this.call("PATCH", `/channels/${target.threadId || target.channelId}/messages/${messageId}`, { content: splitText(text, TEXT_LIMIT, 1).parts[0], components: [], allowed_mentions: { parse: [] } });
  }

  async missed(target: MessengerTarget, afterId: string, direct: boolean): Promise<IncomingMessage[]> {
    const messages = await this.call("GET", `/channels/${target.threadId || target.channelId}/messages?after=${afterId}&limit=100`) as DiscordMessage[];
    const found = await Promise.all(messages.filter((message) => direct || this.mentionsBot(message)).map((message) => this.toMessage(message, direct)));
    return found.filter((message): message is IncomingMessage => Boolean(message)).sort((left, right) => left.sentAt - right.sentAt);
  }
}
