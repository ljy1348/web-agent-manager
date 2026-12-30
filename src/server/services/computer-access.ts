import crypto from "node:crypto";
import type { WebSocket } from "ws";
import type { ShellApproval } from "../../shared/shells";
import { writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import type { FederationService } from "./federation";
import type { Notifier } from "./notifier";
import { isReadOnlyChat } from "./project-profile-launch";
import { maskSecrets } from "./shared-memory";
import { TerminalScreen } from "./terminal-screen";
import { TextError } from "../core/text-error";

const REQUEST_TIMEOUT_MS = 20_000;
const APPROVAL_WAIT_MS = 25_000;
const APPROVAL_LIFE_MS = 10 * 60_000;
// 도구 호출 하나가 결과를 기다리는 시간. 더 걸리는 명령은 같은 요청을 다시 불러 받는다.
const RESULT_WAIT_MS = 45_000;
const DEFAULT_SECONDS = 60;
const MAX_SECONDS = 600;
const MAX_COMMAND = 4_000;
const MAX_CONTENT = 60_000;
const SCREEN = { cols: 400, rows: 200 };
const SCROLLBACK = 10_000;
// 새 터미널의 첫 출력이 이만큼 멈추면 명령을 받을 준비가 된 것으로 본다.
const QUIET_MS = 700;
const READY_MS = 15_000;

export const COMPUTER_VIEWS = ["status", "chats", "screen", "messages", "log", "activity"] as const;
type Result = Record<string, unknown>;
interface Computer { id: string; name: string }
interface Job { approval: ShellApproval; computer: Computer; command: string; chat: number; folder: string; seconds: number; signature: string; state: "waiting" | "running" | "done"; expiresAt: number; output: () => string; result: Result | null; finished: Promise<void>; finish: (result: Result) => void }

export interface ComputerAccessDependencies {
  database: AppDatabase;
  federation: Pick<FederationService, "request" | "openSocket">;
  findComputer: (value: unknown) => Computer;
  // 승인 카드가 바뀌면 그 채팅의 화면에 알린다.
  changed: (chatId: number) => void;
  notifications?: Notifier;
}

// 메인의 에이전트가 연결된 다른 컴퓨터를 직접 보고 명령한다(#338). 그쪽 AI를 거치지 않아 그쪽 CLI가 고장 나도 된다.
// 그 컴퓨터에 이미 있는 API만 써서, 그쪽 WAM을 업데이트하지 않아도 된다.
export class ComputerAccessService {
  private readonly jobs = new Map<number, Job>();
  private readonly allowed = new Set<string>();

  constructor(private readonly dependencies: ComputerAccessDependencies) {}

  // 바꾸는 것 없이 읽기만 한다.
  async read(params: Record<string, unknown>): Promise<Result> {
    const computer = this.dependencies.findComputer(params.computer);
    const view = COMPUTER_VIEWS.find((item) => item === params.view);
    if (!view) throw new Error(`view는 ${COMPUTER_VIEWS.join(", ")} 중 하나입니다.`);
    const chat = Number(params.chatId);
    if ((view === "screen" || view === "messages") && !(Number.isInteger(chat) && chat > 0)) throw new Error("그 컴퓨터의 채팅 번호(chatId)를 넣어 주세요.");
    const query = new URLSearchParams();
    const pass = (from: string, to: string): void => { if (params[from] !== undefined) query.set(to, String(params[from])); };
    if (view === "log") { pass("search", "q"); pass("date", "date"); pass("level", "level"); query.set("limit", String(params.lines ?? 200)); }
    if (view === "activity") pass("search", "q");
    const path = { status: "/system/summary", chats: "/chats?scope=active", screen: `/chats/${chat}/terminal-screen`, messages: `/chats/${chat}/messages`, log: `/logs/server?${query}`, activity: `/admin/audit-logs?${query}` }[view];
    const body = await this.call(computer, path);
    let text = "";
    if (view === "screen") text = String(body.screen ?? "");
    else if (view === "chats") text = (body.chats as Result[] ?? []).map((item) => JSON.stringify({ id: item.id, title: item.title, project: item.project_name, provider: item.provider, model: item.model, status: item.status, busy: Boolean(item.busy), error: item.last_error })).join("\n");
    else if (view === "messages") text = (body.messages as Result[] ?? []).slice(-Math.min(50, Number(params.lines) || 10)).map((item) => `[${item.createdAt}] ${item.role}/${item.kind}: ${String(item.content ?? "").slice(0, 4_000)}`).join("\n\n");
    else text = JSON.stringify(body, null, 1);
    return { computer: computer.name, view, content: maskSecrets(text).slice(-MAX_CONTENT) };
  }

  // 그 컴퓨터에서 명령을 실행하고 결과를 받는다. 처음에는 사용자가 허용해야 한다. 채팅마다 한 번에 하나만 하고, 결과를 전하지 못한 명령은 다시 실행하지 않는다.
  async command(chatId: number, params: Record<string, unknown>, signal?: AbortSignal): Promise<Result> {
    const { database } = this.dependencies;
    if (!Number.isInteger(chatId) || chatId < 1) throw new Error("요청한 채팅을 확인할 수 없습니다.");
    if (isReadOnlyChat(database, chatId)) throw new Error("읽기 전용 채팅은 다른 컴퓨터에 명령할 수 없습니다.");
    const command = typeof params.command === "string" ? params.command.replace(/\r\n?/g, "\n").trim() : "";
    // 보이지 않는 글자가 섞이면 사용자가 허용한 글과 실행되는 글이 달라진다.
    if (!command || command.length > MAX_COMMAND || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(command.replace(/[\n\t]/g, ""))) throw new Error(`명령은 보이지 않는 글자가 없는 ${MAX_COMMAND}자 이하여야 합니다.`);
    const computer = this.dependencies.findComputer(params.computer);
    const chat = Number(params.chatId) || null;
    const seconds = Math.min(MAX_SECONDS, Math.max(1, Number(params.timeoutSeconds) || DEFAULT_SECONDS));
    const signature = JSON.stringify([computer.id, chat, command]);
    if (signal?.aborted) throw new Error("도구의 연결이 끊겨 실행하지 않았습니다.");
    let job = this.jobs.get(chatId);
    if (job?.state === "waiting" && (job.expiresAt < Date.now() || job.signature !== signature)) { this.end(chatId, job, { status: "stopped", message: "다른 요청으로 바뀌었습니다." }); this.jobs.delete(chatId); job = undefined; }
    if (job && job.signature !== signature) {
      if (job.state === "running") return { status: "busy", message: `${job.computer.name}에서 앞선 명령이 아직 실행 중입니다. 앞선 요청을 다시 불러 결과를 받은 뒤 보내세요.`, command: job.command };
      return { ...await this.deliver(chatId, job, signal), message: "앞서 실행한 명령의 결과입니다. 이번 명령은 실행하지 않았으니 필요하면 다시 부르세요.", command: job.command };
    }
    if (!job) {
      // 어디에서 실행할지 먼저 정해 카드에 보이고, 허용한 그 자리에서만 실행한다.
      const target = await this.target(computer, chat);
      if (signal?.aborted) throw new Error("도구의 연결이 끊겨 실행하지 않았습니다.");
      // 확인하는 사이 같은 채팅의 다른 요청이 먼저 들어왔으면 처음부터 다시 본다.
      if (this.jobs.has(chatId)) return this.command(chatId, params, signal);
      job = this.enqueue(chatId, { computer, command, chat: target.chat, folder: target.folder, seconds, signature }, target.place);
      if (this.allowed.has(`${chatId} ${computer.id}`)) this.run(chatId, job);
      else {
        this.dependencies.changed(chatId);
        void this.dependencies.notifications?.notify(`computer-command:${job.approval.id}`, "approval_requested", `${computer.name}에서 명령 실행 승인 필요`, { push: { title: "다른 컴퓨터 명령 승인 필요", body: `${computer.name}: ${command.slice(0, 100)}`, chatId } }).catch(() => undefined);
      }
    }
    return this.deliver(chatId, job, signal);
  }

  // 채팅에 띄울 승인 요청
  approval(chatId: number): ShellApproval | null {
    const job = this.jobs.get(chatId);
    return job?.state === "waiting" && job.expiresAt >= Date.now() ? job.approval : null;
  }

  // 이 요청이 여기의 것이면 답을 처리하고 true를 준다. 허용하면 바로 실행한다.
  decide(chatId: number, requestId: unknown, decision: "deny" | "once" | "always", userId: number): boolean {
    const job = this.jobs.get(chatId);
    if (!job || job.approval.id !== requestId) return false;
    if (job.state !== "waiting" || job.expiresAt < Date.now()) throw new TextError("이미 끝난 승인 요청입니다.");
    writeAudit(this.dependencies.database, userId, "computer.command_approval", "chat", String(chatId), { computer: job.computer.name, decision });
    if (decision === "deny") { this.end(chatId, job, { status: "denied", message: "사용자가 거절했습니다. 다른 방법으로 우회하지 말고 사용자에게 물어보세요." }); return true; }
    if (decision === "always") this.allowed.add(`${chatId} ${job.computer.id}`);
    this.run(chatId, job);
    return true;
  }

  private enqueue(chatId: number, request: Pick<Job, "computer" | "command" | "chat" | "folder" | "seconds" | "signature">, place: string): Job {
    let settle!: () => void; const finished = new Promise<void>((resolve) => { settle = resolve; });
    const job: Job = {
      ...request, state: "waiting", expiresAt: Date.now() + APPROVAL_LIFE_MS, output: () => "", result: null, finished,
      approval: { id: crypto.randomUUID(), chatId, number: 0, command: null, kind: "run", input: request.command, computer: request.computer.name, place },
      finish: (result) => { if (job.state === "done") return; job.state = "done"; job.result = result; settle(); },
    };
    this.jobs.set(chatId, job);
    return job;
  }

  private end(chatId: number, job: Job, result: Result): void { job.finish(result); this.dependencies.changed(chatId); }

  private run(chatId: number, job: Job): void {
    job.state = "running";
    writeAudit(this.dependencies.database, null, "computer.command", "chat", String(chatId), { computer: job.computer.name, command: maskSecrets(job.command).slice(0, 1_000) });
    void this.execute(job).then((result) => this.end(chatId, job, result), (error: unknown) => this.end(chatId, job, { status: "failed", message: error instanceof Error ? error.message : String(error) }));
    this.dependencies.changed(chatId);
  }

  // 끝나기를 기다렸다가 결과를 준다. 도구의 연결이 끊겼으면 결과를 남겨 같은 요청이 다시 올 때 준다.
  private async deliver(chatId: number, job: Job, signal?: AbortSignal): Promise<Result> {
    const wait = (ms: number): Promise<void> => new Promise((resolve) => {
      const done = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, ms); signal?.addEventListener("abort", done, { once: true }); void job.finished.then(done);
    });
    const until = Date.now() + APPROVAL_WAIT_MS;
    while (job.state === "waiting" && Date.now() < until && !signal?.aborted) await wait(250);
    if (job.state === "waiting") return { status: "waiting_for_user", message: `${job.computer.name}에서 명령을 실행하려면 사용자의 허용이 필요합니다. 사용자에게 채팅의 승인 카드를 확인해 달라고 알리고, 허용하면 같은 요청을 다시 부르세요.` };
    if (job.state === "running") await wait(RESULT_WAIT_MS);
    if (!job.result) return { status: "running", computer: job.computer.name, output: clean(job.output()), message: "아직 실행 중입니다. 같은 요청을 다시 부르면 이어서 기다리며, 다시 실행하지 않습니다." };
    if (!signal?.aborted && this.jobs.get(chatId) === job) this.jobs.delete(chatId);
    return job.result;
  }

  private async call(computer: Computer, path: string, method = "GET"): Promise<Result> {
    const reply = await this.dependencies.federation.request(computer.id, path, method, method === "GET" ? undefined : {}, REQUEST_TIMEOUT_MS);
    let body: Result = {};
    try { body = JSON.parse(Buffer.from(reply.body).toString("utf8")) as Result; } catch { /* 옛 버전이나 중간 서버의 답 */ }
    if (reply.status >= 300 || !reply.contentType.includes("json")) throw new Error(`${computer.name}: ${String(body.error ?? `요청이 실패했습니다(${reply.status}). 그 컴퓨터의 WAM이 이 기능을 모르는 옛 버전일 수 있습니다.`)}`);
    return body;
  }

  // 터미널은 채팅에 딸려 있어, 명령을 실행할 폴더의 채팅을 고른다. 사용자가 알아볼 수 있게 프로젝트와 채팅의 이름도 준다.
  private async target(computer: Computer, wanted: number | null): Promise<{ chat: number; folder: string; place: string }> {
    const chat = wanted ?? await this.chatOf(computer);
    const [found, list] = await Promise.all([this.call(computer, `/chats/${chat}`), this.call(computer, "/projects")]);
    const info = found.chat as { project_id?: number; worktree_path?: string | null; title?: string } | undefined;
    const project = (list.projects as Array<{ id: number; name?: string; path?: string }> | undefined)?.find((item) => item.id === info?.project_id);
    const folder = info?.worktree_path || project?.path || "";
    return { chat, folder, place: [project?.name, folder, `#${chat} ${info?.title ?? ""}`.trim()].filter(Boolean).join(" · ").slice(0, 300) };
  }

  private async chatOf(computer: Computer): Promise<number> {
    const active = (await this.call(computer, "/chats?scope=active")).chats as Array<{ id: number }> | undefined;
    if (active?.length) return active[0].id;
    for (const project of (await this.call(computer, "/projects")).projects as Array<{ id: number }> ?? []) {
      const chats = (await this.call(computer, `/chats?projectId=${project.id}&limit=1`)).chats as Array<{ id: number }> | undefined;
      if (chats?.length) return chats[0].id;
    }
    throw new Error(`${computer.name}에 채팅이 하나도 없어 터미널을 열 수 없습니다.`);
  }

  // 새 터미널을 열어 명령 하나를 실행하고 닫는다. 사용자가 쓰는 터미널은 건드리지 않는다.
  private async execute(job: Job): Promise<Result> {
    const { computer, chat } = job;
    type Shells = { shells: { shells: Array<{ id: string; cwd: string }> } };
    const known = new Set((await this.call(computer, `/chats/${chat}/shells`) as Shells).shells.shells.map((item) => item.id));
    const opened = (await this.call(computer, `/chats/${chat}/shells`, "POST") as Shells).shells.shells.filter((item) => !known.has(item.id));
    if (opened.length !== 1) throw new Error("그 컴퓨터에서 동시에 다른 터미널이 열려 어느 것인지 알 수 없습니다. 실행하지 않았습니다.");
    const [shell] = opened; const screen = new TerminalScreen({ ...SCREEN, scrollback: SCROLLBACK });
    let socket: WebSocket | null = null; let result: Result | null = null;
    try {
      // 승인을 기다리는 사이 채팅의 작업 폴더가 바뀌었으면 카드에 보인 곳이 아니다.
      if ((await this.target(computer, chat)).folder !== job.folder) throw new Error("승인한 뒤 그 채팅의 작업 폴더가 바뀌어 실행하지 않았습니다. 다시 요청해 주세요.");
      socket = await this.dependencies.federation.openSocket(computer.id);
      const marker = crypto.randomBytes(6).toString("hex"); const windows = /^[a-z]:[\\/]|^\\\\/i.test(shell.cwd);
      let last = 0; let closed = "";
      job.output = () => between(screen.logicalText(), marker).text;
      socket.on("message", (raw) => {
        let type = ""; let payload: { shellId?: string; data?: unknown; cols?: unknown; rows?: unknown; message?: string } = {};
        // 옛 버전이나 고장 난 컴퓨터가 보낸 글 때문에 메인이 꺼지지 않게 한다.
        try { const message = JSON.parse(String(raw)) as { type?: unknown; payload?: typeof payload } | null; type = String(message?.type ?? ""); payload = message?.payload ?? {}; } catch { return; }
        if (type === "error") closed ||= payload.message ?? "그 컴퓨터가 거절했습니다.";
        if (type !== "shell_output" || payload.shellId !== shell.id) return;
        if (typeof payload.data !== "string") return;
        if (Number.isInteger(payload.cols) && Number.isInteger(payload.rows)) screen.resize(Number(payload.cols), Number(payload.rows));
        screen.write(payload.data); last = Date.now();
      });
      socket.on("close", () => { closed ||= "연결이 끊겼습니다."; }); socket.on("error", () => { closed ||= "연결이 끊겼습니다."; });
      const send = (message: object): void => socket!.send(JSON.stringify({ shellId: shell.id, ...message }));
      const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
      send({ type: "shell_view", ...SCREEN });
      const ready = async (): Promise<void> => { for (const until = Date.now() + READY_MS; !closed && Date.now() < until && !(last && Date.now() - last > QUIET_MS);) await pause(100); };
      await ready();
      // 명령이 사용자의 셸 기록에 남지 않게 이 터미널에서만 기록을 끈다. 켜자마자 적는 셸도 있어 명령보다 먼저 따로 보낸다(#350).
      if (!closed) { last = 0; send({ type: "shell_input", data: windows ? "Set-PSReadLineOption -HistorySaveStyle SaveNothing\r" : " export HISTFILE=/dev/null\r" }); await ready(); }
      if (closed) throw new Error(`${computer.name}: ${closed} 명령은 실행하지 않았습니다.`);
      send({ type: "shell_input", data: `${windows ? "" : " "}${wrap(job.command, marker, windows)}\r` });
      const until = Date.now() + job.seconds * 1_000;
      while (!closed && Date.now() < until) {
        await pause(200);
        const { ended, code, text } = between(screen.logicalText(), marker);
        if (ended) return result = { status: "done", computer: computer.name, exitCode: code, output: clean(text) };
      }
      const output = clean(job.output());
      if (closed) return result = { status: "unknown", computer: computer.name, output, message: `${closed} 명령이 끝났는지는 확인하지 못했습니다.` };
      return result = { status: "timeout", computer: computer.name, output, message: `${job.seconds}초 안에 끝나지 않아 멈췄습니다. 더 걸리는 명령이면 timeoutSeconds를 늘리세요.` };
    } finally {
      socket?.close(); screen.dispose(); job.output = () => "";
      // 터미널을 닫지 못했으면 명령이 아직 돌고 있을 수 있다. 멈췄다고 답하지 않는다.
      const shut = await this.call(computer, `/chats/${chat}/shells/${shell.id}`, "DELETE").then(() => true, () => false);
      if (!shut && result && result.status !== "done") Object.assign(result, { status: "unknown", message: "터미널을 닫지 못해 명령이 아직 돌고 있을 수 있습니다. 상태를 다시 확인해 주세요." });
    }
  }
}

// 비밀값을 가리고 뒤쪽만 남긴다.
function clean(text: string): string { return maskSecrets(text).slice(-MAX_CONTENT); }

// 명령을 한 줄로 감싼다. 표시를 둘로 나눠 적어, 입력한 줄이 화면에 보여도 결과로 읽지 않는다.
// tmux는 대체 화면 높이(200줄)를 넘는 앞 출력을 밀어내므로, POSIX 셸은 실행 중 화면 출력과 함께 끝난 뒤 뒤쪽 48KB를 base64(165줄 이내)로 한 번 더 찍는다.
export function wrap(command: string, marker: string, windows: boolean): string {
  const encoded = Buffer.from(command, "utf8").toString("base64");
  if (windows) return `[Console]::OutputEncoding=[Text.Encoding]::UTF8;('WAM-'+'BEGIN ${marker}');$global:LASTEXITCODE=0;try{& ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')))) 2>&1|Out-String -Width 390 -Stream}catch{$global:LASTEXITCODE=1;$_|Out-String -Stream};('WAM-'+'END ${marker} '+$LASTEXITCODE)`;
  return `/bin/sh -c 'export PAGER=cat GIT_PAGER=cat; f=$(mktemp "\${TMPDIR:-/tmp}/wam-cmd-XXXXXX") || exit 1; trap "rm -f \\"$f\\" \\"$f.rc\\"" EXIT HUP INT TERM; printf "WAM-%s\\n" "BEGIN ${marker}"; { "$(command -v bash || echo sh)" -c "$(printf %s ${encoded} | base64 -d)" </dev/null 2>&1; printf %s "$?" >"$f.rc"; } | tee "$f"; rc=$(cat "$f.rc" 2>/dev/null); printf "\\nWAM-%s\\n" "DATA ${marker}"; tail -c 48000 "$f" | base64 | tr -d "\\r\\n" | fold -w 390; printf "\\nWAM-%s %s\\n" "END ${marker}" "$rc"'`;
}

// 화면 글에서 명령의 결과만 꺼낸다.
export function between(text: string, marker: string): { text: string; ended: boolean; code: number | null } {
  const end = new RegExp(`^WAM-END ${marker} ?(-?\\d*)`, "m").exec(text);
  const code = end?.[1] ? Number(end[1]) : null;
  if (end) {
    const beforeEnd = text.slice(0, end.index);
    const dataAt = beforeEnd.lastIndexOf(`WAM-DATA ${marker}`);
    if (dataAt >= 0) {
      const nl = beforeEnd.indexOf("\n", dataAt);
      const b64 = (nl >= 0 ? beforeEnd.slice(nl + 1) : "").replace(/\s+/g, "");
      return { text: Buffer.from(b64, "base64").toString("utf8").trim(), ended: true, code };
    }
    const start = beforeEnd.lastIndexOf(`WAM-BEGIN ${marker}`);
    const rest = start < 0 ? beforeEnd : beforeEnd.slice(beforeEnd.indexOf("\n", start) + 1 || beforeEnd.length);
    return { text: rest.trim(), ended: true, code };
  }
  const start = text.lastIndexOf(`WAM-BEGIN ${marker}`);
  if (start < 0) return { text: "", ended: false, code: null };
  const nl = text.indexOf("\n", start);
  const rest = nl < 0 ? "" : text.slice(nl + 1);
  const dataAt = rest.indexOf(`WAM-DATA ${marker}`);
  return { text: (dataAt >= 0 ? rest.slice(0, dataAt) : rest).trim(), ended: false, code: null };
}
