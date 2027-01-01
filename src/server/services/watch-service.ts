import crypto from "node:crypto";
import type { AlertLevel } from "../../shared/computer-status";
import type { LocalizedText } from "../../shared/i18n";
import { fillText } from "../../shared/i18n";
import { WATCH_LINK } from "../../shared/remote-chat-link";
import { BACKUP_MAX_DAYS, certificateLevel, daysLeft, WATCH_KINDS, type WatchAlert, type WatchAlertKind, type WatchItem, type WatchKind, type WatchOverview, type WatchResult, type WatchSource } from "../../shared/watch";
import type { AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";
import { createToken, hashToken } from "../core/security";
import { TextError } from "../core/text-error";
import { durationLabel } from "./computer-alerts";
import { ASSIST_RULES, dataBlock, plain } from "./computer-assist";
import type { CredentialVault } from "./credential-vault";
import type { Notifier } from "./notifier";
import { formatResetMoment } from "./usage-reset-notifier";
import type { ReceivedEvent } from "./watch-inbox";
import { normalizeTarget, probeBackup, probeDevice, probeWeb, type ProbeOptions } from "./watch-probe";

const log = createLogger("watch");
const ROUND_MS = 60_000;
// 파일 날짜는 자주 볼 필요가 없고, 폴더를 훑는 일은 디스크에 부담이 된다.
const BACKUP_EVERY_MS = 10 * 60_000;
const NETWORK_AT_ONCE = 8;
// 연속으로 이만큼 실패하거나 성공해야 문제와 회복으로 본다.
const NETWORK_STREAK = { after: 3, clear: 2 };
const BACKUP_STREAK = { after: 2, clear: 1 };
const MAX_ITEMS = 100;
const MAX_SOURCES = 20;
const MAX_NAME = 100;
// 보내지 못한 채널이 있을 수 있어 몇 번 더 부른다. 이미 보낸 채널은 같은 번호를 다시 보내지 않는다.
const MAX_SENDS = 10;
const HISTORY_MS = 30 * 86_400_000;
// 받는 주소마다 남기는 끝난 알림의 수.
const HISTORY_PER_SOURCE = 500;
const HISTORY_SHOWN = 30;
const NOTE_MS = 86_400_000;
// 소식이 이만큼 끊겼다가 다시 오면 새 일로 본다. 이어지는 문제를 몇 시간마다 되풀이해 알리는 도구가 있어 문제는 더 길게 잡는다. 실패만 알리는 하루 한 번의 작업은 날마다 알린다.
const SAME_NOTE_MS = 3_600_000;
const SAME_PROBLEM_MS = 18 * 3_600_000;
// 받는 주소가 새어 나가도 휴대폰과 DB가 넘치지 않게 한다.
const REQUESTS_PER_MINUTE = 120;
const MAX_OPEN_PER_SOURCE = 200;
const NOTICES_PER_SOURCE = 20;
const NOTICE_WINDOW_MS = 10 * 60_000;

interface ItemRow { id: number; kind: WatchKind; name: string; target: string; url_vault_id: string | null; max_age_days: number; enabled: number; restore_checked_on: string | null; revision: number }
interface AlertRow { id: number; item_id: number | null; source_id: number | null; kind: WatchAlertKind; key: string; title: string; body: string; level: AlertLevel; note: number; count: number; opened_at: string; last_at: string; closed_at: string | null; notice_title: string; notice_body: string; notice_at: string; sends: number }
interface Problem { level: AlertLevel; title: string; body: string }
type Probe = (row: Pick<ItemRow, "kind" | "max_age_days">, target: string, options: ProbeOptions) => Promise<Omit<WatchResult, "checkedAt">>;

const korean = (reason: LocalizedText | null): string => (reason ? fillText(reason.text, reason.values) : "");
const probeOf: Probe = (row, target, options) => (row.kind === "web" ? probeWeb(target, options) : row.kind === "device" ? probeDevice(target, options) : probeBackup(target, row.max_age_days, options));

// 등록한 웹사이트·장비·백업을 주기적으로 확인하고, 다른 감시 도구의 알림을 받아 한곳에 모은다(#278).
export class WatchService {
  private timer?: NodeJS.Timeout;
  private running = false;
  private lastBackupAt = 0;
  private readonly results = new Map<number, WatchResult>();
  // 연속 횟수는 다시 시작하면 0부터 센다. 이미 알린 일은 DB에 있어 다시 알리지 않는다.
  private readonly streaks = new Map<string, { count: number; since: string }>();
  // 보관함에서 매분 꺼내면 사용 기록이 쌓이므로 전체 주소를 메모리에 둔다.
  private readonly addresses = new Map<string, string>();
  private readonly received = new Map<number, number[]>();
  private sending: Promise<void> = Promise.resolve();

  constructor(
    private readonly database: AppDatabase,
    private readonly vault: Pick<CredentialVault, "put" | "remove" | "withSecret">,
    private readonly notifications: Notifier,
    private readonly options: ProbeOptions & { channelReady: () => boolean; probe?: Probe },
  ) {}

  start(): void {
    if (this.timer) return;
    void this.round();
    this.timer = setInterval(() => void this.round(), ROUND_MS);
    this.timer.unref();
  }

  stop(): void { clearInterval(this.timer); this.timer = undefined; }

  overview(): WatchOverview {
    const sources = this.database.prepare("SELECT id, name, created_at AS createdAt, last_received_at AS lastReceivedAt FROM watch_sources ORDER BY id").all() as WatchSource[];
    const alerts = this.database.prepare(`SELECT a.id, a.kind, COALESCE(i.name, s.name, '') AS origin, a.title, a.body, a.level, a.note, a.count, a.opened_at AS openedAt, a.last_at AS lastAt, a.closed_at AS closedAt
      FROM watch_alerts a LEFT JOIN watch_items i ON i.id = a.item_id LEFT JOIN watch_sources s ON s.id = a.source_id
      WHERE a.closed_at IS NULL OR a.id IN (SELECT id FROM watch_alerts WHERE closed_at IS NOT NULL ORDER BY closed_at DESC, id DESC LIMIT ?)
      ORDER BY a.closed_at IS NOT NULL, COALESCE(a.closed_at, a.opened_at) DESC, a.id DESC`).all(HISTORY_SHOWN) as Array<Omit<WatchAlert, "note"> & { note: number }>;
    return { items: this.items().map((row) => this.view(row)), sources, alerts: alerts.map((alert) => ({ ...alert, note: alert.note === 1 })), channelReady: this.options.channelReady() };
  }

  // 등록하고 바로 한 번 확인해, 잘못 적은 주소를 그 자리에서 알 수 있게 한다.
  async add(input: Record<string, unknown>): Promise<number> {
    const kind = WATCH_KINDS.find((item) => item === input.kind);
    if (!kind) throw new TextError("확인할 종류를 골라 주세요.");
    const { target, shown } = await normalizeTarget(kind, input.target, this.options);
    if (this.items().length >= MAX_ITEMS) throw new TextError("{count}개까지 등록할 수 있습니다.", { count: MAX_ITEMS });
    const name = this.name(input.name) || (kind === "web" ? new URL(target).host : shown).slice(-MAX_NAME);
    const id = this.database.transaction(() => {
      const { lastInsertRowid } = this.database.prepare("INSERT INTO watch_items(kind, name, target, max_age_days) VALUES (?, ?, ?, ?)").run(kind, name, shown, this.maxAge(input.maxAgeDays));
      this.saveAddress(Number(lastInsertRowid), target, shown);
      return Number(lastInsertRowid);
    })();
    await this.check(id);
    return id;
  }

  // 바꾼 것만 저장한다. 주소나 기준이 바뀌면 지금까지의 문제는 끝난 일로 보고 다시 확인한다.
  async update(id: number, input: Record<string, unknown>): Promise<void> {
    const row = this.item(id);
    const change = input.target === undefined ? null : await normalizeTarget(row.kind, input.target, this.options);
    const name = input.name === undefined ? row.name : this.name(input.name) || row.name;
    const maxAge = input.maxAgeDays === undefined ? row.max_age_days : this.maxAge(input.maxAgeDays);
    if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw new TextError("바꿀 내용을 확인해 주세요.");
    const enabled = input.enabled === undefined ? row.enabled : Number(input.enabled);
    const reset = Boolean(change) || maxAge !== row.max_age_days || enabled !== row.enabled;
    this.database.transaction(() => {
      const { changes } = this.database.prepare("UPDATE watch_items SET name = ?, max_age_days = ?, enabled = ?, revision = revision + ? WHERE id = ? AND revision = ?").run(name, maxAge, enabled, reset ? 1 : 0, id, row.revision);
      if (!changes) throw new TextError("그사이 설정이 바뀌었습니다. 다시 열어 확인해 주세요.", {}, 409);
      if (change) this.saveAddress(id, change.target, change.shown);
      if (reset) this.forget(id);
    })();
    if (reset && enabled) await this.check(id);
  }

  remove(id: number): void {
    const row = this.item(id);
    this.database.transaction(() => {
      this.database.prepare("DELETE FROM watch_alerts WHERE item_id = ?").run(id);
      this.database.prepare("DELETE FROM watch_items WHERE id = ?").run(id);
      if (row.url_vault_id) this.vault.remove(row.url_vault_id);
    })();
    if (row.url_vault_id) this.addresses.delete(row.url_vault_id);
    this.forget(id);
  }

  // 지금 한 번 확인해 화면에 보인다. 여러 번 눌러도 알림을 앞당기지 않게 횟수로 세지 않는다.
  async check(id: number): Promise<void> {
    const row = this.item(id);
    const result = await this.probe(row);
    if (this.current(row)) this.results.set(id, result);
  }

  // 백업을 실제로 되돌려 본 날짜를 사용자가 남긴다. null이면 지운다.
  recordRestore(id: number, date: unknown): void {
    if (this.item(id).kind !== "backup") throw new TextError("백업에만 적을 수 있습니다.");
    if (date !== null) {
      // 시간대가 달라 하루 앞설 수 있는 만큼만 봐준다.
      const at = typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(`${date}T00:00:00Z`) : Number.NaN;
      if (Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== date || at > this.now() + 86_400_000) throw new TextError("복구를 확인한 날짜를 다시 골라 주세요.");
    }
    this.database.prepare("UPDATE watch_items SET restore_checked_on = ? WHERE id = ?").run(date, id);
  }

  // 받는 주소에 넣을 값은 지금만 돌려준다.
  addSource(input: unknown): { id: number; token: string } {
    const name = this.name(input);
    if (!name) throw new TextError("알림을 보낼 도구의 이름을 넣어 주세요.");
    if ((this.database.prepare("SELECT COUNT(*) AS count FROM watch_sources").get() as { count: number }).count >= MAX_SOURCES) throw new TextError("{count}개까지 등록할 수 있습니다.", { count: MAX_SOURCES });
    const token = createToken();
    const { lastInsertRowid } = this.database.prepare("INSERT INTO watch_sources(name, token_hash, created_at) VALUES (?, ?, ?)").run(name, hashToken(token), this.stamp());
    return { id: Number(lastInsertRowid), token };
  }

  removeSource(id: number): void {
    this.database.transaction(() => {
      if (!this.database.prepare("DELETE FROM watch_sources WHERE id = ?").run(id).changes) throw new TextError("알림을 보내는 도구를 찾을 수 없습니다.", {}, 404);
      this.database.prepare("DELETE FROM watch_alerts WHERE source_id = ?").run(id);
    })();
    this.received.delete(id);
  }

  // 받는 주소의 주인을 찾는다. 너무 자주 오면 "busy"다. 본문을 읽기 전에 부른다.
  admit(token: string): { id: number; name: string } | "busy" | null {
    const source = this.database.prepare("SELECT id, name FROM watch_sources WHERE token_hash = ?").get(hashToken(token)) as { id: number; name: string } | undefined;
    if (!source) return null;
    const now = this.now();
    const recent = (this.received.get(source.id) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= REQUESTS_PER_MINUTE) return "busy";
    this.received.set(source.id, [...recent, now]);
    return source;
  }

  // 받은 알림을 남긴다. 같은 일이 다시 오면 횟수만 세고, 끝났다고 오면 한 번 알린다. AI는 부르지 않는다. 남기기까지 바로 끝나고, 돌려주는 약속은 휴대폰 등에 다 보낸 때다.
  receive(source: { id: number; name: string }, events: ReceivedEvent[]): Promise<void> {
    this.database.transaction(() => {
      // 읽는 사이에 받는 주소를 지웠으면 남기지 않는다.
      if (!this.database.prepare("UPDATE watch_sources SET last_received_at = ? WHERE id = ?").run(this.stamp(), source.id).changes) return;
      for (const event of events) this.take(source, event);
    })();
    return this.deliver(false);
  }

  private take(source: { id: number; name: string }, event: ReceivedEvent): void {
    const key = crypto.createHash("sha256").update(event.key).digest("hex");
    const open = this.openAlerts({ source: source.id }).find((row) => row.key === key);
    // 제목으로만 견준 소식은 문제였는지 알 수 없다. 성공을 매번 알리는 작업의 앞선 성공을 끝난 문제로 알리지 않는다.
    const byTitle = event.key.startsWith("title:");
    if (event.state === "closed" && open && !(open.note && byTitle)) { this.close(open, { title: `${source.name}: ${open.title} 끝남`, body: event.body && event.body !== open.body ? event.body : "보낸 도구에서 끝난 것으로 알려 왔습니다." }); return; }
    // 짝이 없는 끝남은 알림을 등록하기 전에 생긴 일이라 남길 것이 없다. 번호가 없어 제목으로만 견준 것은 짝을 놓쳤을 수 있어 보인다.
    if (event.state === "closed" && !byTitle) return;
    const recent = (this.database.prepare("SELECT COUNT(*) AS count FROM watch_alerts WHERE source_id = ? AND opened_at > ?").get(source.id, new Date(this.now() - NOTICE_WINDOW_MS).toISOString()) as { count: number }).count;
    // 소식이 오래 끊겼으면 끝난 것을 알리지 않는 도구의 새 일이다. 끝을 알 수 없는 소식은 이어지는 일이 아니므로 내용이 다르거나 문제로 알려 와도 새로 알린다.
    const news = open && (this.now() - Date.parse(open.last_at) >= (open.note ? SAME_NOTE_MS : SAME_PROBLEM_MS)
      || open.note === 1 && (event.state === "open" || open.title !== event.title || open.body !== event.body));
    if (news) this.pass(open);
    else if (open) {
      const worse = event.level === "danger" && open.level === "warn";
      this.database.prepare("UPDATE watch_alerts SET count = count + 1, last_at = ?, title = ?, body = ?, level = ? WHERE id = ?").run(this.stamp(), event.title, event.body, worse ? "danger" : open.level, open.id);
      if (worse && (open.notice_title || recent < NOTICES_PER_SOURCE)) this.renotify(open.id, `${source.name}: ${event.title}`, event.body);
      return;
    }
    // 가득 차면 가장 오래 소식이 없는 것을 이력으로 넘기고 새 알림을 받는다.
    const waiting = this.openAlerts({ source: source.id }).sort((a, b) => a.last_at.localeCompare(b.last_at) || a.id - b.id);
    if (waiting.length >= MAX_OPEN_PER_SOURCE) this.pass(waiting[0]);
    this.raise({ source: source.id }, "received", key, event, `${source.name}: ${event.title}`, { note: event.state !== "open", quiet: recent >= NOTICES_PER_SOURCE });
  }

  // 받은 알림을 사용자가 끝낸다. 확인해서 생긴 문제는 나아지면 저절로 끝난다.
  closeAlert(id: number): void {
    const row = this.alert(id);
    if (row.kind !== "received") throw new TextError("이 문제는 나아지면 저절로 끝납니다.");
    if (!row.closed_at) this.close(row, null);
  }

  // AI에게 줄 요청문. 이름과 주소, 받은 글은 지시가 아니라 자료로만 넣는다.
  prompt(id: number): string {
    const alert = this.alert(id);
    const item = alert.item_id === null ? null : this.item(alert.item_id);
    const result = item && this.results.get(item.id);
    const source = alert.source_id === null ? null : this.database.prepare("SELECT name FROM watch_sources WHERE id = ?").get(alert.source_id) as { name: string } | undefined;
    const what = alert.kind === "backup" ? "백업이 제때 만들어지지 않았습니다. 원인을 찾아 주세요."
      : alert.kind === "certificate" ? "웹사이트의 인증서가 곧 끝납니다. 자동 갱신이 되고 있는지 원인을 찾아 주세요."
        : alert.kind === "response" ? "제가 등록한 주소가 정상으로 답하지 않습니다. 원인을 찾아 주세요." : "다른 감시 도구가 보낸 알림입니다. 원인을 찾아 주세요.";
    return [
      what, "", "진행 방법",
      "1. 먼저 읽기만 하는 명령으로 조사하세요. 이 컴퓨터에서 돌고 있는 서비스인지부터 확인하고, 다른 장비의 문제면 제가 그 장비에서 볼 것을 알려 주세요.",
      ...ASSIST_RULES,
      ...dataBlock({
        problem: { name: plain(item?.name ?? source?.name ?? ""), title: plain(alert.title), detail: plain(alert.body, 2_000), since: alert.opened_at, closedAt: alert.closed_at ?? undefined },
        ...(item ? { checked: { kind: item.kind, target: plain(item.target, 500), ...(item.kind === "backup" ? { maxAgeDays: item.max_age_days } : {}) } } : { receivedCount: alert.count, lastReceivedAt: alert.last_at }),
        latest: result ? { checkedAt: result.checkedAt, ok: result.ok, reason: korean(result.reason) || undefined, certificateExpiresAt: result.certificate?.expiresAt, newestBackup: result.newest ? { name: plain(result.newest.name), at: result.newest.at } : undefined } : undefined,
      }),
    ].join("\n");
  }

  // 1분마다의 확인. 앞선 확인이 끝나지 않았으면 건너뛴다.
  async round(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const rows = this.items().filter((row) => row.enabled);
      const backups = this.now() - this.lastBackupAt >= BACKUP_EVERY_MS;
      if (backups) this.lastBackupAt = this.now();
      const network = rows.filter((row) => row.kind !== "backup");
      const work = async (waiting: ItemRow[]): Promise<void> => {
        for (let row = waiting.shift(); row; row = waiting.shift()) {
          const result = await this.probe(row);
          if (!this.current(row)) continue;
          this.results.set(row.id, result);
          this.database.transaction(() => this.judge(row, result))();
        }
      };
      // 폴더는 한 번에 하나씩 훑는다.
      await Promise.all([...Array.from({ length: NETWORK_AT_ONCE }, () => work(network)), work(backups ? rows.filter((row) => row.kind === "backup") : [])]);
      this.tidy();
    } catch (error) { log.warn("등록한 곳을 확인하지 못했습니다", { error }); } finally { this.running = false; }
    // 느린 알림 채널이 다음 확인을 막지 않게 확인을 끝낸 뒤에 보낸다.
    await this.deliver(true);
  }

  // 결과 하나로 응답·인증서·백업의 문제와 회복을 정한다.
  private judge(row: ItemRow, result: WatchResult): void {
    const reason = korean(result.reason);
    if (row.kind === "backup") {
      const last = result.newest ? ` 가장 최근 파일은 ${formatResetMoment(result.newest.at)}에 바뀌었습니다.` : "";
      this.track(row, "backup", result.ok ? null : { level: "danger", title: `${row.name} 백업 확인 필요`, body: `${reason}${last}` }, BACKUP_STREAK, () => ({ title: `${row.name} 백업 다시 생김`, body: result.newest ? `${formatResetMoment(result.newest.at)}에 새 파일이 생겼습니다.` : "" }));
      return;
    }
    this.track(row, "response", result.ok ? null : { level: "danger", title: `${row.name} 응답 이상`, body: `${row.target}\n${reason}` }, NETWORK_STREAK,
      (open) => ({ title: `${row.name} 다시 정상`, body: `문제가 있던 시간은 약 ${durationLabel(this.now() - Date.parse(open.opened_at))}입니다.` }));
    // 인증서가 끝나 연결하지 못하면 응답 이상으로 이미 알리므로 따로 세지 않는다.
    const { certificate } = result;
    if (!certificate || Date.parse(certificate.expiresAt) <= this.now()) return;
    const level = certificateLevel(certificate, this.now());
    const days = daysLeft(certificate.expiresAt, this.now());
    this.track(row, "certificate", level && { level, title: `${row.name} 인증서 ${days ? `${days}일 남음` : "하루도 안 남음"}`, body: `${row.target}\n${formatResetMoment(certificate.expiresAt)}에 끝납니다. 자동 갱신이 되는지 확인해 주세요.` }, NETWORK_STREAK,
      () => ({ title: `${row.name} 인증서 갱신됨`, body: `${days}일 남았습니다.` }));
  }

  // 같은 결과가 정한 횟수만큼 이어졌을 때만 열고 닫는다. 주의가 위험이 되면 한 번 더 알린다.
  private track(row: ItemRow, kind: WatchAlertKind, problem: Problem | null, streak: { after: number; clear: number }, recovered: (open: AlertRow) => { title: string; body: string }): void {
    const bad = `${row.id}\n${kind}\nbad`; const good = `${row.id}\n${kind}\ngood`;
    const [open] = this.openAlerts({ item: row.id, kind });
    if (!problem) {
      this.streaks.delete(bad);
      if (!open) { this.streaks.delete(good); return; }
      if (this.count(good).count >= streak.clear) { this.streaks.delete(good); this.close(open, recovered(open)); }
      return;
    }
    this.streaks.delete(good);
    const { count, since } = this.count(bad);
    if (open) {
      this.database.prepare("UPDATE watch_alerts SET last_at = ?, title = ?, body = ?, level = ? WHERE id = ?").run(this.stamp(), problem.title, problem.body, problem.level, open.id);
      if (problem.level === "danger" && open.level === "warn") this.renotify(open.id, problem.title, problem.body);
    } else if (count >= streak.after) this.raise({ item: row.id }, kind, "", problem, problem.title, { openedAt: since });
  }

  private async probe(row: ItemRow): Promise<WatchResult> {
    const checkedAt = this.stamp();
    try { return { checkedAt, ...await (this.options.probe ?? probeOf)(row, await this.address(row), this.options) }; } catch (error) {
      log.warn("확인하지 못했습니다", { id: row.id, error: error instanceof TextError ? error.message : "probe_failed" });
      return { checkedAt, ok: false, reason: (error instanceof TextError ? error : new TextError("확인하지 못했습니다.")).localized, responseMs: null, certificate: null, newest: null };
    }
  }

  private async address(row: ItemRow): Promise<string> {
    if (!row.url_vault_id) return row.target;
    const known = this.addresses.get(row.url_vault_id);
    if (known) return known;
    let found = "";
    try { await this.vault.withSecret(row.url_vault_id, "watch", async (url) => { found = url; }); } catch { throw new TextError("저장한 주소를 읽지 못했습니다. 주소를 다시 넣어 주세요."); }
    this.addresses.set(row.url_vault_id, found);
    return found;
  }

  // 물음표 뒤가 있는 주소는 비밀값이 들었을 수 있어 전체를 보관함에 넣는다.
  private saveAddress(id: number, target: string, shown: string): void {
    const old = (this.database.prepare("SELECT url_vault_id AS vault FROM watch_items WHERE id = ?").get(id) as { vault: string | null }).vault;
    const vault = target === shown ? null : this.vault.put("system", `watch:${id}`, "monitoring", "url", target);
    this.database.prepare("UPDATE watch_items SET target = ?, url_vault_id = ? WHERE id = ?").run(shown, vault, id);
    if (old) { this.addresses.delete(old); if (!vault) this.vault.remove(old); }
  }

  private view(row: ItemRow): WatchItem {
    return { id: row.id, kind: row.kind, name: row.name, target: row.target, hidden: row.url_vault_id !== null, maxAgeDays: row.max_age_days, enabled: row.enabled === 1, restoreCheckedOn: row.restore_checked_on, result: this.results.get(row.id) ?? null };
  }

  private name(value: unknown): string { return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim().slice(0, MAX_NAME) : ""; }
  private maxAge(value: unknown): number { return BACKUP_MAX_DAYS.find((days) => days === value) ?? BACKUP_MAX_DAYS[0]; }
  private now(): number { return (this.options.now ?? Date.now)(); }
  private stamp(): string { return new Date(this.now()).toISOString(); }
  private items(): ItemRow[] { return this.database.prepare("SELECT * FROM watch_items ORDER BY id").all() as ItemRow[]; }

  private item(id: number): ItemRow {
    const row = this.database.prepare("SELECT * FROM watch_items WHERE id = ?").get(id) as ItemRow | undefined;
    if (!row) throw new TextError("확인할 곳을 찾을 수 없습니다.", {}, 404);
    return row;
  }

  private alert(id: number): AlertRow {
    const row = this.database.prepare("SELECT * FROM watch_alerts WHERE id = ?").get(id) as AlertRow | undefined;
    if (!row) throw new TextError("알림을 찾을 수 없습니다.", {}, 404);
    return row;
  }

  // 확인하는 사이에 지우거나 바꿨으면 옛 결과를 쓰지 않는다.
  private current(row: ItemRow): boolean {
    return Boolean(this.database.prepare("SELECT 1 FROM watch_items WHERE id = ? AND revision = ?").get(row.id, row.revision));
  }

  // 설정을 바꾸거나 지운 항목의 결과와 횟수를 지우고, 이어지던 문제는 알리지 않고 끝낸다.
  private forget(id: number): void {
    this.results.delete(id);
    for (const key of this.streaks.keys()) if (key.startsWith(`${id}\n`)) this.streaks.delete(key);
    for (const row of this.openAlerts({ item: id })) this.close(row, null);
  }

  private count(key: string): { count: number; since: string } {
    const streak = this.streaks.get(key) ?? { count: 0, since: this.stamp() };
    streak.count += 1;
    this.streaks.set(key, streak);
    return streak;
  }

  private openAlerts(of: { item?: number; source?: number; kind?: WatchAlertKind }): AlertRow[] {
    return this.database.prepare("SELECT * FROM watch_alerts WHERE closed_at IS NULL AND item_id IS ? AND source_id IS ? AND kind = COALESCE(?, kind)").all(of.item ?? null, of.source ?? null, of.kind ?? null) as AlertRow[];
  }

  private raise(of: { item?: number; source?: number }, kind: WatchAlertKind, key: string, problem: Problem, notice: string, extra: { note?: boolean; quiet?: boolean; openedAt?: string } = {}): void {
    const now = this.stamp();
    this.database.prepare(`INSERT INTO watch_alerts(item_id, source_id, kind, key, title, body, level, note, opened_at, last_at, notice_title, notice_body, notice_at, sends) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(of.item ?? null, of.source ?? null, kind, key, problem.title, problem.body, problem.level, extra.note ? 1 : 0, extra.openedAt ?? now, now, extra.quiet ? "" : notice, problem.body, now, extra.quiet ? MAX_SENDS : 0);
  }

  private renotify(id: number, title: string, body: string): void {
    this.database.prepare("UPDATE watch_alerts SET notice_title = ?, notice_body = ?, notice_at = ?, sends = 0 WHERE id = ?").run(title, body, this.stamp(), id);
  }

  // 알릴 말이 없으면(설정을 바꿈, 사용자가 끝냄) 이력에만 남기고 조용히 끝낸다. 생겼을 때 너무 많아 알리지 않은 일은 끝도 알리지 않는다. 끝났다고 알리면 더는 소식(note)이 아니다.
  private close(row: AlertRow, message: { title: string; body: string } | null): void {
    const notice = row.notice_title ? message : null;
    this.database.prepare("UPDATE watch_alerts SET closed_at = ?, notice_title = ?, notice_body = ?, notice_at = ?, sends = ?, note = ? WHERE id = ?").run(this.stamp(), notice?.title ?? row.notice_title, notice?.body ?? row.notice_body, this.stamp(), notice ? 0 : MAX_SENDS, notice ? 0 : row.note, row.id);
  }

  // 끝났는지 모른 채 이력으로 넘긴다. 아직 보내지 못한 알림은 이어서 보낸다.
  private pass(row: AlertRow): void {
    this.database.prepare("UPDATE watch_alerts SET closed_at = ?, note = 1 WHERE id = ?").run(this.stamp(), row.id);
  }

  // 끝을 알 수 없는 알림은 하루 뒤에 끝내고, 오래된 이력은 지운다.
  private tidy(): void {
    this.database.prepare("UPDATE watch_alerts SET closed_at = ?, sends = ? WHERE closed_at IS NULL AND note = 1 AND last_at < ?").run(this.stamp(), MAX_SENDS, new Date(this.now() - NOTE_MS).toISOString());
    this.database.prepare("DELETE FROM watch_alerts WHERE closed_at < ?").run(new Date(this.now() - HISTORY_MS).toISOString());
    for (const { id } of this.database.prepare("SELECT id FROM watch_sources").all() as Array<{ id: number }>) {
      this.database.prepare("DELETE FROM watch_alerts WHERE id IN (SELECT id FROM watch_alerts WHERE source_id = ? AND closed_at IS NOT NULL ORDER BY closed_at DESC, id DESC LIMIT -1 OFFSET ?)").run(id, HISTORY_PER_SOURCE);
    }
  }

  // 앞선 전송이 끝난 뒤에 이어서 보낸다. 겹치면 보내는 중인 것을 또 보낸다. retry가 아니면 아직 한 번도 보내지 않은 것만 보낸다.
  private deliver(retry: boolean): Promise<void> {
    this.sending = this.sending.then(() => this.send(retry)).catch((error: unknown) => { log.warn("알림을 보내지 못했습니다", { error }); });
    return this.sending;
  }

  // 보낸 채널은 같은 번호를 거르므로, 보내지 못한 채널에만 다시 간다. 다시 보내는 간격은 1분부터 두 배씩 늘린다.
  private async send(retry: boolean): Promise<void> {
    if (!this.database.open) return;
    const due = (row: AlertRow): boolean => row.sends === 0 || (retry && row.sends < MAX_SENDS && this.now() - Date.parse(row.notice_at) >= (2 ** row.sends - 1) * 60_000);
    for (const { id } of this.database.prepare("SELECT id FROM watch_alerts WHERE sends < ? ORDER BY id").all(MAX_SENDS) as Array<{ id: number }>) {
      // 앞의 것을 보내는 사이에 지웠거나 내용이 바뀌었을 수 있다.
      const row = this.database.open ? this.database.prepare("SELECT * FROM watch_alerts WHERE id = ?").get(id) as AlertRow | undefined : undefined;
      if (!row || !due(row)) continue;
      this.database.prepare("UPDATE watch_alerts SET sends = sends + 1 WHERE id = ?").run(row.id);
      const over = row.closed_at !== null && row.note === 0;
      const push = { title: row.notice_title.slice(0, 200), body: row.notice_body.slice(0, 500), chatId: WATCH_LINK };
      await this.notifications.notify(`watch-alert:${row.id}:${over ? "closed" : row.level}`, over ? "watch_recovered" : "watch_alert", row.notice_body || row.notice_title, { title: push.title, push });
    }
  }
}
