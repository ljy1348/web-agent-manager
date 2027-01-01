import type { HistoryPoint, HostServices, HostTarget, OpenPort, ProtectReason, RestartInfo, RestartRecord, TargetKind, TargetLogs, ToolReport } from "../../shared/host-services";
import { writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";
import { TextError } from "../core/text-error";
import { containerLog, listContainers, restartContainer, runTool, serviceManager, type ContainerEntry, type RestartOutcome, type ServiceEntry, type ServiceManager, type ToolRun } from "./host-tools";
import type { MetricHistory } from "./metric-history";
import { protectContainer, protectService, readOwnPlace, type OwnPlace } from "./restart-guard";

// 여러 화면이 함께 봐도 명령은 이 간격으로만 실행한다. 포트는 모든 프로그램을 훑어야 해서 더 드물게 읽는다.
const REUSE_MS = 5_000;
const PORTS_REUSE_MS = 60_000;
const MAX_WATCHED = 50;
const KEPT_RESTARTS = 200;
const log = createLogger("host-services");

export interface HostServicesDependencies {
  database: AppDatabase;
  history: Pick<MetricHistory, "start" | "stop" | "clear" | "list">;
  openPorts: () => Promise<OpenPort[]>;
  container: boolean;
  run?: ToolRun;
  manager?: ServiceManager | null;
  now?: () => number;
  settleMs?: number;
  own?: () => Promise<OwnPlace>;
}

interface Seen { docker: ToolReport<ContainerEntry>; services: ToolReport<ServiceEntry>; checkedAt: string }
interface RestartRow extends RestartRecord { kind: TargetKind; name: string }
const keyOf = (kind: TargetKind, name: string): string => `${kind} ${name}`;
// 재시작 명령이 끝난 뒤 켜진 채로 있는지 보기까지 기다리는 시간.
const SETTLE_MS = 5_000;
const RESTART_COLUMNS = "id, kind, name, state, error, started_at AS startedAt, finished_at AS finishedAt";

// 같은 값을 여럿이 물으면 한 번만 읽고, 잠시 동안은 다시 읽지 않는다.
function reuse<T>(read: () => Promise<T>, ms: number, now: () => number): { get(): Promise<T>; forget(): void } {
  let current: { value: Promise<T>; until: number } | null = null;
  return {
    get: () => {
      if (current && now() < current.until) return current.value;
      const entry = { value: read(), until: Infinity };
      current = entry;
      entry.value.then(() => { entry.until = now() + ms; }, () => { if (current === entry) current = null; });
      return entry.value;
    },
    forget: () => { current = null; },
  };
}

// 이 컴퓨터의 컨테이너와 등록한 서비스, 최근 로그, 24시간 흐름을 보여 준다(#276). 사용자가 이 컴퓨터에서 허용해야 켜진다. 바꾸는 일은 따로 등록한 대상의 재시작뿐이다(#277).
export class HostServicesService {
  private readonly run: ToolRun;
  private readonly manager: ServiceManager | null;
  private readonly now: () => number;
  private readonly seen: ReturnType<typeof reuse<Seen>>;
  private readonly ports: ReturnType<typeof reuse<OpenPort[] | null>>;
  private readonly own: ReturnType<typeof reuse<OwnPlace>>;

  constructor(private readonly dependencies: HostServicesDependencies) {
    this.run = dependencies.run ?? runTool;
    this.manager = dependencies.manager === undefined ? serviceManager(this.run) : dependencies.manager;
    this.now = dependencies.now ?? Date.now;
    this.seen = reuse(() => this.look(), REUSE_MS, this.now);
    this.own = reuse(dependencies.own ?? (() => readOwnPlace(dependencies.container)), PORTS_REUSE_MS, this.now);
    this.ports = reuse(() => dependencies.openPorts().catch(() => null), PORTS_REUSE_MS, this.now);
  }

  start(): void {
    // 재시작하는 사이 WAM이 꺼졌으면 되었는지 알 수 없다.
    this.dependencies.database.prepare("UPDATE service_restarts SET state = 'unknown', finished_at = ? WHERE state = 'running'").run(this.time());
    if (this.enabled()) this.dependencies.history.start();
  }
  stop(): void { this.dependencies.history.stop(); }

  enabled(): boolean {
    return (this.dependencies.database.prepare("SELECT enabled FROM host_service_settings WHERE id = 1").get() as { enabled: number } | undefined)?.enabled === 1;
  }

  // 보기를 허용하거나 막는다. 막으면 모아 둔 24시간 흐름도 지운다.
  setEnabled(enabled: boolean): void {
    this.dependencies.database.prepare(`INSERT INTO host_service_settings(id, enabled) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = CURRENT_TIMESTAMP`).run(enabled ? 1 : 0);
    if (enabled) this.dependencies.history.start(); else this.dependencies.history.clear();
    this.forget();
  }

  // proxied는 이 요청이 프록시를 거쳐 왔는지다. 그때는 프록시도 재시작하지 못하게 한다.
  async overview(proxied = false): Promise<HostServices> {
    const manager = this.manager?.id ?? null;
    const empty = { state: "none" as const, error: "", items: [] };
    if (!this.enabled()) return { enabled: false, container: this.dependencies.container, checkedAt: "", docker: empty, services: { ...empty, manager }, ports: null };
    const [{ docker, services, checkedAt }, ports, own] = await Promise.all([this.seen.get(), this.ports.get(), this.own.get()]);
    const allowed = new Set((this.dependencies.database.prepare("SELECT kind, name FROM restart_targets").all() as Array<{ kind: TargetKind; name: string }>).map((item) => keyOf(item.kind, item.name)));
    const last = new Map((this.dependencies.database.prepare(`SELECT ${RESTART_COLUMNS} FROM service_restarts ORDER BY rowid`).all() as RestartRow[]).map(({ kind, name, ...record }) => [keyOf(kind, name), record]));
    const restart = (item: HostTarget, blocked: ProtectReason | null): RestartInfo => ({ allowed: !blocked && allowed.has(keyOf(item.kind, item.name)), blocked, last: last.get(keyOf(item.kind, item.name)) ?? null });
    return {
      enabled: true, container: this.dependencies.container, checkedAt,
      docker: { ...docker, items: docker.items.map((entry) => { const { id: _id, hostNetwork: _network, ...item } = entry; return { ...item, restart: restart(entry, protectContainer(entry, docker.items, own, proxied)) }; }) },
      services: { ...services, manager, items: services.items.map((entry) => { const { pid: _pid, group: _group, dependents: _dependents, ...item } = entry; return { ...item, restart: restart(entry, protectService(entry, own, proxied)) }; }) },
      ports,
    };
  }

  history(): HistoryPoint[] {
    return this.enabled() ? this.dependencies.history.list() : [];
  }

  // 등록할 수 있는 이 컴퓨터의 서비스 전부
  async available(): Promise<ToolReport<HostTarget>> {
    this.requireEnabled();
    return this.manager ? this.manager.list() : { state: "none", error: "", items: [] };
  }

  // 볼 서비스를 등록하거나 뺀다. 이 컴퓨터에 실제로 있는 이름만 받는다.
  async watch(name: string, watched: boolean): Promise<void> {
    const { database } = this.dependencies;
    // 목록에서 뺀 서비스는 재시작 등록도 함께 뺀다. 다시 넣을 때 모르는 사이 살아나지 않게 한다.
    if (!watched) database.transaction(() => { database.prepare("DELETE FROM watched_services WHERE name = ?").run(name); database.prepare("DELETE FROM restart_targets WHERE kind = 'service' AND name = ?").run(name); })();
    else {
      const found = (await this.available()).items.find((item) => item.name === name);
      if (!found) throw new TextError("이 컴퓨터에서 그 서비스를 찾지 못했습니다.", {}, 404);
      if (this.watched().length >= MAX_WATCHED) throw new TextError("서비스는 {count}개까지 등록할 수 있습니다.", { count: MAX_WATCHED });
      database.prepare("INSERT OR IGNORE INTO watched_services(name, title) VALUES (?, ?)").run(found.name, found.title);
    }
    this.forget();
  }

  // 고른 대상의 최근 로그. 목록에 있는 컨테이너와 등록한 서비스만 읽고, 저장하지 않는다.
  async logs(kind: TargetKind, name: string): Promise<TargetLogs> {
    this.requireEnabled();
    const { docker, services } = await this.seen.get();
    const container = kind === "container" ? docker.items.find((item) => item.name === name) : undefined;
    const service = kind === "service" ? services.items.find((item) => item.name === name && item.state !== "missing") : undefined;
    if (!container && !(service && this.manager)) throw new TextError("지금 볼 수 있는 컨테이너나 서비스가 아닙니다.", {}, 404);
    const found = container ? await containerLog(this.run, container.id) : await this.manager!.log(service!);
    return { ...found, readAt: this.time() };
  }

  // 재시작해도 되는 대상으로 등록하거나 뺀다. WAM 자신과 접속에 쓰는 것은 등록할 수 없다.
  async allowRestart(kind: TargetKind, name: string, allowed: boolean, proxied: boolean): Promise<void> {
    const { database } = this.dependencies;
    if (!allowed) { database.prepare("DELETE FROM restart_targets WHERE kind = ? AND name = ?").run(kind, name); return; }
    await this.restartable(kind, name, proxied);
    database.prepare("INSERT OR IGNORE INTO restart_targets(kind, name) VALUES (?, ?)").run(kind, name);
  }

  // 등록한 대상을 재시작한다. 시작만 하고 바로 돌아오며, 결과는 기록에서 읽는다. 같은 번호이거나 그 대상이 이미 재시작 중이면 새로 실행하지 않는다.
  async restart(id: string, kind: TargetKind, name: string, userId: number, proxied: boolean): Promise<void> {
    const { database } = this.dependencies;
    const repeated = (): boolean => Boolean(database.prepare("SELECT 1 FROM service_restarts WHERE id = ? OR (kind = ? AND name = ? AND state = 'running')").get(id, kind, name));
    if (repeated()) return;
    // 등록한 뒤에 다른 것으로 바뀌었을 수 있어 지금 상태로 다시 확인한다.
    const { run, pid } = await this.restartable(kind, name, proxied);
    if (!database.prepare("SELECT 1 FROM restart_targets WHERE kind = ? AND name = ?").get(kind, name)) throw new TextError("재시작하도록 등록한 대상이 아닙니다.", {}, 403);
    // 확인하는 사이에 같은 요청이 먼저 시작했을 수 있다. 여기부터는 기다리지 않으므로 겹치지 않는다.
    if (repeated()) return;
    database.prepare("INSERT INTO service_restarts(id, kind, name, state, user_id, started_at) VALUES (?, ?, ?, 'running', ?, ?)").run(id, kind, name, userId, this.time());
    writeAudit(database, userId, "host_services.restart", kind, name, { request: id });
    void run().then((outcome) => outcome.state === "done" ? this.settled(kind, name, pid) : outcome).catch((error: unknown): RestartOutcome => { log.warn("재시작 결과를 확인하지 못했습니다", { error }); return { state: "unknown", error: "" }; }).then(({ state, error }) => {
      this.forget();
      // 결과를 기다리는 사이 서버가 닫혔으면 다음에 켤 때 확인하지 못한 것으로 바꾼다.
      if (!database.open) return;
      database.prepare("UPDATE service_restarts SET state = ?, error = ?, finished_at = ? WHERE id = ?").run(state, error, this.time(), id);
      database.prepare("DELETE FROM service_restarts WHERE state <> 'running' AND rowid <= (SELECT MAX(rowid) FROM service_restarts) - ?").run(KEPT_RESTARTS);
      writeAudit(database, userId, "host_services.restart_result", kind, name, { request: id, state, ...(error ? { error } : {}) });
    });
  }

  // 도커와 systemd는 프로그램을 띄우기만 해도 성공이라고 답한다. 잠시 뒤에도 같은 프로세스가 돌고 있을 때만 재시작했다고 적는다.
  private async settled(kind: TargetKind, name: string, before: number): Promise<RestartOutcome> {
    const find = async (): Promise<ContainerEntry | ServiceEntry | undefined> => { const { docker, services } = await this.look(); return [...docker.items, ...services.items].find((entry) => entry.kind === kind && entry.name === name); };
    const pidOf = (entry?: ContainerEntry | ServiceEntry): number => entry && "pid" in entry ? entry.pid : 0;
    // launchd는 옛 프로세스가 끝나기 전에 돌아올 수 있다. 재시작 전의 번호는 새로 뜬 것으로 치지 않는다.
    const started = kind === "service" ? pidOf(await find()) : 0; const first = started === before ? 0 : started;
    await new Promise((resolve) => { setTimeout(resolve, this.dependencies.settleMs ?? SETTLE_MS).unref(); });
    const item = await find();
    // 그사이 프로세스가 바뀌었으면 죽고 다시 뜨기를 되풀이하는 중일 수 있다.
    const last = pidOf(item);
    if (item?.state === "running" && (!last || last !== before && (!first || first === last))) return { state: "done", error: "" };
    return { state: item?.state === "failed" ? "failed" : "unknown", error: item?.detail ?? "" };
  }

  // 지금 있는 대상이고 재시작해도 되는지 새로 읽어 확인하고, 실행할 함수와 지금의 프로세스 번호를 준다.
  private async restartable(kind: TargetKind, name: string, proxied: boolean): Promise<{ run: () => Promise<RestartOutcome>; pid: number }> {
    this.requireEnabled();
    this.seen.forget();
    const [{ docker, services }, own] = await Promise.all([this.seen.get(), this.own.get()]);
    const container = kind === "container" ? docker.items.find((item) => item.name === name) : undefined;
    const service = kind === "service" ? services.items.find((item) => item.name === name && item.state !== "missing" && item.state !== "unknown") : undefined;
    if (!container && !(service && this.manager)) throw new TextError("지금 볼 수 있는 컨테이너나 서비스가 아닙니다.", {}, 404);
    const blocked = container ? protectContainer(container, docker.items, own, proxied) : protectService(service!, own, proxied);
    if (blocked === "wam") throw new TextError("WAM 자신이라 재시작할 수 없습니다.", {}, 403);
    if (blocked === "connection") throw new TextError("WAM에 접속하는 데 쓰는 것이라 재시작할 수 없습니다.", {}, 403);
    if (blocked === "system") throw new TextError("컴퓨터가 도는 데 필요한 것이라 재시작할 수 없습니다.", {}, 403);
    if (blocked) throw new TextError("WAM이 이 안에서 도는지 확인하지 못해 재시작할 수 없습니다.", {}, 403);
    return container ? { run: () => restartContainer(this.run, container.id), pid: 0 } : { run: () => this.manager!.restart(service!), pid: service!.pid };
  }

  private watched(): Array<{ name: string; title: string }> {
    return this.dependencies.database.prepare("SELECT name, title FROM watched_services ORDER BY title, name").all() as Array<{ name: string; title: string }>;
  }

  private async look(): Promise<Seen> {
    const watched = this.watched();
    const none = { state: "none" as const, error: "", items: [] };
    const [docker, services] = await Promise.all([listContainers(this.run), this.manager ? this.manager.status(watched.map((item) => item.name)) : none]);
    // 이제 없거나 지금 읽지 못한 서비스도 등록할 때의 이름으로 자리를 지킨다.
    const items = watched.map(({ name, title }): ServiceEntry => {
      const item = services.items.find((entry) => entry.name === name);
      return !item ? { kind: "service", name, title, state: "unknown", detail: "", pid: 0, group: "", dependents: [] } : item.title === name ? { ...item, title } : item;
    });
    return { docker, services: { ...services, items }, checkedAt: this.time() };
  }

  private time(): string { return new Date(this.now()).toISOString(); }

  private forget(): void { this.seen.forget(); this.ports.forget(); }

  private requireEnabled(): void {
    if (!this.enabled()) throw new TextError("이 컴퓨터에서 도커·서비스 보기를 먼저 켜 주세요.", {}, 409);
  }
}
