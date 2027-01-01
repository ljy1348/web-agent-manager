import fs from "node:fs";
import path from "node:path";
import { NO_SEAT, SEAT_PROJECT, SEAT_REQUEST_MS, type BrowserAllowance } from "../../shared/browser-seat";
import type { AppDatabase } from "../core/database";
import { KeyedQueue } from "../core/keyed-queue";
import { TextError } from "../core/text-error";
import { writeFileAtomic } from "../routes/helpers";
import { externalOwnUrls } from "./browser-rules";
import type { AgentBrowserResult, ChatBrowserService } from "./chat-browser";

const FOLDER = "browser-seats";
const OWN_URLS_FILE = "own-urls.json";
const NAME = "다른 컴퓨터의 브라우저";
// 부탁한 채팅에게서 마지막으로 들은 자동 허용과, 연결이 살아 있는 부탁들. 살아 있는 부탁이 있을 때만 효력이 있다.
type Lease = BrowserAllowance & { live: Set<unknown> };
type Seats = Pick<ChatBrowserService, "agentOpen" | "agentRead" | "agentAct" | "releaseAuto" | "discard" | "clearApproval">;
interface SeatRow { projectId: number; folder: string; source: number }

// 다른 컴퓨터(메인)의 채팅이 이 컴퓨터에서 브라우저를 쓰는 자리(#396). 자리는 목록과 검색에 나오지 않고 CLI도 켜지 않는 프로젝트와 채팅이다.
// 로그인은 자리의 프로젝트에 남으므로 이 컴퓨터의 프로젝트와도, 다른 컴퓨터의 로그인과도 섞이지 않는다.
export class BrowserSeatService {
  // 원본은 부탁한 채팅에 있으므로 저장하지 않는다.
  private readonly leases = new Map<number, Lease>();
  // 한 번이라도 자리로 확인된 채팅과 그 프로젝트. 행이 예기치 않게 지워져도 이 컴퓨터의 자동 허용이나 localhost 예외로 풀지 않는다.
  private readonly known = new Map<number, number>();
  private readonly ownUrls = new Map<number, string[]>();
  // 지우는 중인 자리를 다시 달라고 하면 다 지운 뒤에 새로 만든다.
  private readonly folders = new KeyedQueue();

  constructor(private readonly dependencies: { database: AppDatabase; dataDir: string; browser: () => Seats }) {}

  // 그 메인의 프로젝트와 채팅이 쓸 자리를 준다. 없으면 만든다. 이름은 승인 카드와 기록에서 알아볼 수 있게 부를 때마다 맞춘다.
  async open(body: unknown): Promise<{ projectId: number; chatId: number }> {
    const { owner, project, chat, ownUrls } = (body ?? {}) as { owner?: unknown; project?: { id?: unknown; name?: unknown }; chat?: { id?: unknown; title?: unknown }; ownUrls?: unknown };
    const folder = this.folder(owner, project?.id); const key = `wam-browser-seat-${path.basename(folder)}-${numberOf(chat?.id)}`;
    const { database } = this.dependencies; const name = labelOf(project?.name); const title = labelOf(chat?.title);
    return this.folders.run(folder, () => {
      const seat = database.transaction(() => {
        fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
        database.prepare("INSERT INTO projects(name, path, source, active) VALUES (?, ?, 'manual', ?) ON CONFLICT(path) DO UPDATE SET name = excluded.name").run(name, folder, SEAT_PROJECT);
        const { id: projectId } = database.prepare("SELECT id FROM projects WHERE path = ? AND active = ?").get(folder, SEAT_PROJECT) as { id: number };
        database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title, origin) VALUES (?, 'claude', ?, 'stopped', ?, 'delegation') ON CONFLICT(tmux_name) DO UPDATE SET title = excluded.title").run(projectId, key, title);
        return { projectId, chatId: (database.prepare("SELECT id FROM chats WHERE tmux_name = ?").get(key) as { id: number }).id };
      })();
      this.known.set(seat.chatId, seat.projectId);
      this.saveOwnUrls(seat.projectId, folder, ownUrls);
      return seat;
    });
  }

  // 메인에서 프로젝트를 지웠으면 이 컴퓨터에 남은 로그인과 자리도 지운다. 도중에 실패하면 자리가 남아 다시 부탁받을 수 있다.
  async release(body: unknown): Promise<void> {
    const { owner, project } = (body ?? {}) as { owner?: unknown; project?: unknown }; const folder = this.folder(owner, project); const { database } = this.dependencies;
    await this.folders.run(folder, async () => {
      const seat = database.prepare("SELECT id FROM projects WHERE path = ? AND active = ?").get(folder, SEAT_PROJECT) as { id: number } | undefined;
      if (!seat) return;
      await this.dependencies.browser().discard(seat.id);
      fs.rmSync(folder, { recursive: true, force: true });
      database.transaction(() => { database.prepare("DELETE FROM chats WHERE project_id = ?").run(seat.id); database.prepare("DELETE FROM projects WHERE id = ?").run(seat.id); })();
      this.ownUrls.delete(seat.id);
      for (const [chatId, projectId] of this.known) if (projectId === seat.id) { this.leases.delete(chatId); this.known.delete(chatId); }
    });
  }

  // 메인의 채팅이 다른 컴퓨터로 옮겼거나 지워졌다. 자리는 남기되, 기다리던 승인 카드만 거둔다(#396).
  leave(body: unknown): void {
    const { owner, project, chat } = (body ?? {}) as { owner?: unknown; project?: unknown; chat?: unknown };
    const key = `wam-browser-seat-${path.basename(this.folder(owner, project))}-${numberOf(chat)}`;
    const row = this.dependencies.database.prepare("SELECT c.id FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.tmux_name = ? AND p.active = ?").get(key, SEAT_PROJECT) as { id: number } | undefined;
    if (!row) return;
    this.dependencies.browser().clearApproval(row.id);
  }

  // 그 자리에 빌려준 자동 허용. 자리가 아니면 undefined다. 연결이 살아 있는 부탁이 없거나 조회에 실패하면 아무것도 허용하지 않는다.
  allowanceOf(chatId: number): { auto: boolean; sites: boolean } | undefined {
    let row: SeatRow | undefined;
    try { row = this.seatRow(chatId); } catch { return { auto: false, sites: false }; }
    if (!row) return this.known.has(chatId) ? { auto: false, sites: false } : undefined;
    const lease = this.leases.get(chatId); const live = Boolean(lease?.live.size);
    return { auto: live && lease!.auto, sites: live && lease!.sites };
  }

  // 이 채팅이 다른 컴퓨터의 자리인지. 한 번 자리였던 채팅은 행이 사라지거나 DB 조회에 실패해도 로컬 예외로 풀지 않는다(#396).
  isSeat(chatId: number): boolean {
    try { return this.known.has(chatId) || this.seatRow(chatId) !== undefined; } catch { return true; }
  }

  // 부탁한 채팅의 번호. 자리가 아니면 undefined다.
  sourceOf(chatId: number): number | undefined { return this.seatRow(chatId)?.source; }

  // 자리 프로젝트에서 막아야 할 메인의 비-로컬 WAM 주소(#396).
  ownUrlsOf(projectId: number): readonly string[] {
    const cached = this.ownUrls.get(projectId);
    if (cached) return cached;
    const row = this.dependencies.database.prepare("SELECT path FROM projects WHERE id = ? AND active = ?").get(projectId, SEAT_PROJECT) as { path: string } | undefined;
    if (!row) return [];
    let loaded: string[] = [];
    try { loaded = externalOwnUrls(JSON.parse(fs.readFileSync(path.join(row.path, OWN_URLS_FILE), "utf8"))); } catch { /* 저장된 주소가 아직 없다. */ }
    this.ownUrls.set(projectId, loaded);
    return loaded;
  }

  // 메인에서 자동 허용을 바꿨다. 하고 있는 조작에 바로 쓰고, 하고 있는 조작이 없어도 남은 승인 카드를 그에 맞춘다.
  allow(chatId: number, body: unknown): void {
    const { lease } = this.hear(chatId, body); const now = {};
    lease.live.add(now); try { this.dependencies.browser().releaseAuto(); } finally { lease.live.delete(now); }
  }

  // 메인의 AI가 부탁한 조작을 한다. 부탁한 연결이 끊기면 아직 하지 않은 조작은 하지 않고, 이 부탁으로 빌린 자동 허용도 바로 효력을 잃는다.
  async run(chatId: number, body: unknown, gone: AbortSignal): Promise<AgentBrowserResult> {
    const { method, params, allowance, ownUrls } = (body ?? {}) as { method?: unknown; params?: Record<string, unknown>; allowance?: unknown; ownUrls?: unknown };
    const browser = this.dependencies.browser(); const { row, lease: { live } } = this.hear(chatId, allowance);
    this.saveOwnUrls(row.projectId, row.folder, ownUrls);
    // 상대가 갑자기 꺼지면 끊긴 줄 한참 모를 수 있어, 부탁 하나의 한도가 지나면 끊긴 것으로 본다.
    const signal = AbortSignal.any([gone, AbortSignal.timeout(SEAT_REQUEST_MS)]); const drop = (): void => { live.delete(signal); };
    if (!signal.aborted) { live.add(signal); signal.addEventListener("abort", drop); }
    // 앞의 부탁이 끝난 뒤 자동 허용을 켰으면, 남은 카드가 이 부탁이나 같은 프로젝트의 다른 채팅을 막지 않게 한다.
    browser.releaseAuto();
    try {
      if (method === "open") return await browser.agentOpen(chatId, params?.url, signal);
      if (method === "read") return await browser.agentRead(chatId, params?.screenshot, signal);
      if (method === "act") return await browser.agentAct(chatId, params ?? {}, signal);
      throw new TextError("알 수 없는 브라우저 동작입니다.");
    } finally { signal.removeEventListener("abort", drop); drop(); }
  }

  // 부탁한 채팅의 자동 허용을 새로 듣는다. 앞서 읽은 값이 늦게 왔으면 지금 것을 그대로 쓴다.
  private hear(chatId: number, value: unknown): { row: SeatRow; lease: Lease } {
    const row = this.seatRow(chatId);
    if (!row) throw new TextError("다른 컴퓨터가 쓰는 브라우저가 아닙니다.", {}, NO_SEAT);
    const { turn, auto, sites } = (value ?? {}) as Partial<BrowserAllowance>; if (!Number.isSafeInteger(turn)) throw new TextError("허용 여부를 확인해 주세요.");
    const lease = this.leases.get(chatId) ?? { turn: 0, auto: false, sites: false, live: new Set() }; this.leases.set(chatId, lease);
    if (turn! > lease.turn) Object.assign(lease, { turn, auto: auto === true, sites: sites === true });
    return { row, lease };
  }

  // 자리 채팅의 프로젝트 번호, 폴더, 부탁한 채팅의 번호를 찾고, 자리였음을 기억한다.
  private seatRow(chatId: number): SeatRow | undefined {
    const row = this.dependencies.database.prepare("SELECT p.id AS projectId, p.path AS folder, c.tmux_name AS key FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ? AND p.active = ?").get(chatId, SEAT_PROJECT) as { projectId: number; folder: string; key: string } | undefined;
    if (!row) return undefined;
    this.known.set(chatId, row.projectId);
    return { projectId: row.projectId, folder: row.folder, source: Number(row.key.split("-").at(-1)) };
  }

  // 메인이 전한 비-로컬 WAM 주소를 메모리와 자리 폴더에 저장해 재시작 뒤에도 차단한다.
  private saveOwnUrls(projectId: number, folder: string, value: unknown): void {
    if (!Array.isArray(value)) return;
    const next = externalOwnUrls(value);
    const prev = this.ownUrls.get(projectId);
    const file = path.join(folder, OWN_URLS_FILE);
    const changed = !prev || prev.length !== next.length || prev.some((item, index) => item !== next[index]);
    this.ownUrls.set(projectId, next);
    if (changed || !fs.existsSync(file)) try { writeFileAtomic(file, JSON.stringify(next)); } catch { /* 메모리 캐시는 이미 갱신했다. */ }
  }

  private folder(owner: unknown, project: unknown): string {
    if (typeof owner !== "string" || !/^[0-9a-f]{32}$/.test(owner)) throw new TextError("브라우저를 부탁한 컴퓨터를 확인할 수 없습니다.");
    return path.join(this.dependencies.dataDir, FOLDER, `${owner}-${numberOf(project)}`);
  }
}

function numberOf(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new TextError("채팅 번호가 올바르지 않습니다.");
  return Number(value);
}

function labelOf(value: unknown): string { return typeof value === "string" && value.trim() ? value.trim().slice(0, 120) : NAME; }
