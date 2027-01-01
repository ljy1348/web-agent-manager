import { canManage } from "../../shared/computer-status";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promisify } from "node:util";
import type { AppDatabase } from "../core/database";
import { writeAudit } from "../core/audit";
import { afterAnswerGuidance } from "./delegation-questions";
import type { FederationService } from "./federation";
import type { SessionManager } from "./session-manager";
import type { WorkRouteResult } from "./work-router";
import { TextError, replyError } from "../core/text-error";
import { phrase } from "../../shared/i18n";

const run = promisify(execFile);
// 새 채팅의 CLI가 뜰 때까지 기다리므로 넉넉히 둔다. 시간이 지나도 같은 요청 키로 다시 보내 중복 없이 확인한다.
export const REMOTE_SEND_TIMEOUT_MS = 150_000;
const STATUS_TIMEOUT_MS = 15_000;
// 저장소를 받는 시간. 받는 쪽의 제한(120초)보다 조금 길게 둔다.
const CLONE_TIMEOUT_MS = 130_000;
const WAIT_POLL_MS = 2_000;
const SEEN_REMINDER_MS = 10 * 60_000;

// 접속 단계에서 난 오류의 코드. 이때는 요청이 상대에게 닿지 않은 것이 확실하다.
const NOT_CONNECTED = /^(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT|CERT_.*|.*_CERT|.*SELF_SIGNED.*|UNABLE_TO_.*|ERR_TLS_CERT.*)$/;

// 요청이 상대에게 닿았는지 알 수 없는 오류인지 본다. 보낸 뒤에 끊기거나 답이 늦으면 저쪽에서는 이미 시작했을 수 있다.
function maybeDelivered(error: unknown): boolean {
  const { name, cause } = error as { name?: string; cause?: { code?: string } };
  return name === "TimeoutError" || name === "AbortError" || (error instanceof TypeError && !NOT_CONNECTED.test(cause?.code ?? ""));
}

interface RemoteRow {
  id: string; idempotency_key: string; source_chat_id: number | null; project_id: number | null; node_id: string; node_name: string;
  remote_delegation_id: string | null; remote_chat_id: number | null; provider: string | null; title: string | null;
  prompt: string; request_json: string; status: "pending" | "sent" | "completed" | "failed"; error: string | null; result_json: string | null;
  question_id: string | null; question: string | null; question_seen_at: string | null; question_notified_at: string | null;
  offline_since: string | null; attention: string | null; stop_requested_at: string | null; limited_until: string | null; route_json: string | null; created_at: string; updated_at: string; completed_at: string | null;
}
const NO_QUESTIONS_ANSWER = "이 작업에서는 부모 채팅에 물을 수 없습니다. 받은 자료만으로 답하고, 확인하지 못한 것은 못 했다고 적으세요.";

interface RemoteReply { delegation?: Record<string, unknown>; result?: unknown; question?: { id: string; question: string }; error?: string; missing?: boolean; cancelled?: boolean }
export interface ProjectHint { name?: unknown; remoteUrl?: unknown; path?: unknown; optional?: unknown }

interface RemoteDependencies {
  database: AppDatabase;
  federation: Pick<FederationService, "list" | "request">;
  sessions: Partial<Pick<SessionManager, "sendPromptIfRunning">>;
  now?: () => number;
}

// 응답 JSON을 읽는다. 옛 버전은 화면 HTML을 돌려줄 수 있어 읽지 못하면 빈 값으로 본다.
function parseReply(body: Uint8Array): RemoteReply {
  try {
    const parsed = JSON.parse(Buffer.from(body).toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" ? parsed as RemoteReply : {};
  } catch { return {}; }
}

// 같은 저장소면 SSH·HTTPS 주소와 로그인 정보가 달라도 같은 값이 되게 줄인다.
export function normalizeGitRemote(url: string): string | null {
  const match = url.trim().match(/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^:/]+)(?::\d+(?=\/))?[:/]+(.+?)(?:\.git)?\/*$/i);
  return match && match[1].includes(".") ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}

// 프로젝트 폴더의 Git 원격 저장소를 읽는다. 원격이 없으면 null이고, 읽지 못했거나 SSH 별칭처럼 견줄 수 없는 주소면 undefined다.
async function gitRemote(directory: string): Promise<string | null | undefined> {
  try {
    const { stdout } = await run("git", ["-C", directory, "config", "--get", "remote.origin.url"], { timeout: 5_000 });
    return normalizeGitRemote(stdout) ?? undefined;
  } catch (error) {
    if ((error as { code?: unknown }).code !== 1) return undefined;
    // 폴더 주인이 달라 Git이 설정을 읽지 않은 때도 원격이 없을 때와 똑같이 끝나므로, 저장소를 읽을 수 있는지 따로 본다.
    return run("git", ["-C", directory, "rev-parse", "--git-dir"], { timeout: 5_000, env: { ...process.env, LC_ALL: "C" } })
      .then(() => null, (reason: { stderr?: string }) => /not a git repository/i.test(reason.stderr ?? "") ? null : undefined);
  }
}

// 다른 컴퓨터에서 같은 프로젝트를 찾을 때 쓸 정보를 만든다. remoteUrl은 원격이 정말 없을 때만 null이고, 견줄 수 없으면 비워 이름으로 찾게 한다. optional이면 같은 프로젝트가 없어도 새 폴더에서 시작한다(#325).
export async function projectHint(project: { name: string; path: string }, remoteProjectPath: unknown, optional = false): Promise<ProjectHint> {
  return { name: project.name, remoteUrl: await gitRemote(project.path), ...(optional ? { optional } : {}), ...(typeof remoteProjectPath === "string" && remoteProjectPath ? { path: remoteProjectPath } : {}) };
}

// 이 컴퓨터에 같은 프로젝트가 없다는 오류. 프로젝트와 상관없는 일이면 새 폴더에서 시작할 수 있다(#325).
export class NoMatchingProjectError extends TextError {}

// 같은 프로젝트가 없어도 되는 요청인지 본다.
export const allowsNoProject = (hint: unknown, error: unknown): boolean => error instanceof NoMatchingProjectError && (hint as ProjectHint | null)?.optional === true;

interface MatchedProject { id: number; name: string; path: string; projectless: number }

// 다른 컴퓨터의 프로젝트와 같은 프로젝트를 이 컴퓨터에서 모두 찾는다. 이름까지 같은 것이 앞에 온다(#168, #406).
export async function matchingProjects(database: AppDatabase, hint: unknown): Promise<MatchedProject[]> {
  const { name, remoteUrl, projectless } = (hint ?? {}) as ProjectHint & { projectless?: unknown };
  const projects = database.prepare("SELECT id, name, path, projectless FROM projects WHERE active = 1").all() as MatchedProject[];
  if (projectless === true) return projects.filter((project) => Boolean(project.projectless));
  const wanted = typeof remoteUrl === "string" ? remoteUrl : null;
  const sameName = projects.filter((project) => project.name === name);
  if (!wanted) {
    // 원격 저장소가 없는 로컬 폴더(remoteUrl === null)는 이름만 같은 다른 Git 저장소와 섞지 않는다.
    if (remoteUrl !== null) return sameName;
    const remotes = await Promise.all(sameName.map((project) => project.projectless ? null : gitRemote(project.path)));
    return sameName.filter((_project, index) => !remotes[index]);
  }
  const regular = projects.filter((project) => !project.projectless);
  const remotes = await Promise.all(regular.map((project) => gitRemote(project.path)));
  const sameRepository = regular.filter((_project, index) => remotes[index] === wanted);
  if (sameRepository.length) return sameRepository.sort((left, right) => Number(right.name === name) - Number(left.name === name));
  // 이름만 같고 다른 저장소인 폴더에는 맡기지 않는다. 원격 주소가 없거나 견줄 수 없는 폴더는 이름으로 인정한다.
  return regular.filter((project, index) => project.name === name && !remotes[index]);
}

// 메인의 프로젝트와 같은 프로젝트를 이 컴퓨터에서 찾는다. 엉뚱한 폴더에서 작업하지 않도록 확실할 때만 고른다(#168).
export async function resolveMatchingProject(database: AppDatabase, hint: unknown): Promise<number> {
  const { name, path } = (hint ?? {}) as ProjectHint;
  if (typeof path === "string" && path) {
    const exact = database.prepare("SELECT id FROM projects WHERE active = 1 AND path = ?").get(path) as { id: number } | undefined;
    if (exact) return exact.id;
    throw new TextError("이 컴퓨터에 등록된 프로젝트가 아닙니다: {path}", { path });
  }
  const found = await matchingProjects(database, hint);
  const sameName = found.filter((project) => project.name === name);
  const candidates = sameName.length ? sameName : found;
  if (candidates.length === 1) return candidates[0].id;
  if (candidates.length) throw new TextError("같은 프로젝트가 여러 개라 고를 수 없습니다. remoteProjectPath로 지정하세요: {items}", { items: candidates.map((item) => item.path).join(", ") });
  throw new NoMatchingProjectError("이 컴퓨터에 \"{name}\" 프로젝트가 없습니다. 같은 저장소를 프로젝트로 등록한 뒤 다시 맡기세요.", { name: String(name ?? "") });
}

// 프로젝트의 채팅이 다른 컴퓨터에 맡긴 작업 목록. 화면에 보일 값만 고른다.
// 맡길 때 다른 프로젝트를 고를 수 있어 맡긴 채팅의 프로젝트도 본다(#315).
export function listRemoteDelegations(database: AppDatabase, projectId: number): unknown[] {
  return database.prepare(`
    SELECT r.id, r.source_chat_id, r.node_id, r.node_name, r.remote_chat_id, r.provider, r.title, r.prompt, r.status, r.error,
           r.question AS open_question, r.route_json, CASE WHEN r.idempotency_key LIKE 'orchestration:%' THEN substr(r.idempotency_key, 15, 36) END AS orchestration_id, r.offline_since, r.stop_requested_at, r.created_at, r.updated_at, r.completed_at
    FROM remote_delegations r WHERE r.project_id = ? OR r.source_chat_id IN (SELECT id FROM chats WHERE project_id = ?)
    ORDER BY r.status IN ('pending', 'sent') DESC, r.updated_at DESC LIMIT 50
  `).all(projectId, projectId);
}

// 연결된 다른 컴퓨터에 작업을 맡기고, 그쪽의 질문과 결과를 가져와 부모 채팅에 전한다(#168).
export class RemoteDelegationService {
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly notifying = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly dependencies: RemoteDependencies) { this.now = dependencies.now ?? Date.now; }

  // 맡길 수 있는 컴퓨터와 지금 연결돼 있는지를 알려 준다.
  async computers(): Promise<Array<{ id: string; name: string; online: boolean }>> {
    return Promise.all(this.dependencies.federation.list().filter(canManage).map(async (node) => ({
      id: node.id, name: node.name,
      online: await this.dependencies.federation.request(node.id, "/federation/ping", "GET", undefined, 5_000).then((reply) => reply.status === 200, () => false),
    })));
  }

  // 다른 컴퓨터에서 쓸 수 있는 모델 목록. 컴퓨터마다 로그인한 계정과 버전이 달라 그쪽에 물어본다.
  async models(params: Record<string, unknown>): Promise<unknown> {
    const node = this.findComputer(params.computer);
    const query = typeof params.provider === "string" ? `?provider=${encodeURIComponent(params.provider)}` : "";
    const reply = await this.dependencies.federation.request(node.id, `/agent-delegations/models${query}`, "GET", undefined, STATUS_TIMEOUT_MS);
    const body = parseReply(reply.body) as { providers?: unknown; error?: string };
    if (!body.providers) throw replyError(body, { text: phrase("그 컴퓨터의 WAM이 작업 받기를 지원하지 않습니다. 같은 버전으로 업데이트해주세요.") });
    return { computer: node.name, ...body };
  }

  // 다른 컴퓨터에 등록된 프로젝트. 메인에 없는 프로젝트에도 path로 맡길 수 있게 한다(#325).
  async projects(params: Record<string, unknown>): Promise<unknown> {
    const node = this.findComputer(params.computer);
    const reply = await this.dependencies.federation.request(node.id, "/projects", "GET", undefined, STATUS_TIMEOUT_MS);
    const body = parseReply(reply.body) as { projects?: Array<Record<string, unknown>>; error?: string };
    if (!Array.isArray(body.projects)) throw replyError(body, { text: phrase("그 컴퓨터의 프로젝트를 읽지 못했습니다.") });
    return { computer: node.name, projects: body.projects.map(({ name, path, updated_at }) => ({ name, path, updated_at })) };
  }

  // 다른 컴퓨터에 같은 저장소를 프로젝트로 등록한다(#417). 폴더를 알려 주지 않으면 GitHub에서 받는다.
  async addProject(computer: unknown, project: { name: string; path: string }, folder?: string): Promise<{ computer: string; project: { name: string; path: string } }> {
    const node = this.findComputer(computer);
    const repository = (await gitRemote(project.path))?.match(/^github\.com\/(.+)$/)?.[1];
    if (!folder && !repository) throw new TextError("이 프로젝트는 GitHub 저장소에 연결돼 있지 않아 받아 올 수 없습니다. 그 컴퓨터의 폴더를 알려 주세요.");
    const reply = folder
      ? await this.dependencies.federation.request(node.id, "/projects", "POST", { path: folder, name: project.name }, STATUS_TIMEOUT_MS)
      : await this.dependencies.federation.request(node.id, "/github/projects", "POST", { repository }, CLONE_TIMEOUT_MS);
    const body = parseReply(reply.body) as { project?: { name: string; path: string } };
    if (!body.project) throw replyError(body, { text: phrase("그 컴퓨터에 프로젝트를 등록하지 못했습니다.") });
    return { computer: node.name, project: { name: body.project.name, path: body.project.path } };
  }

  // 이름이나 번호로 연결된 컴퓨터를 찾는다.
  findComputer(value: unknown): { id: string; name: string } {
    const wanted = String(value).trim();
    const nodes = this.dependencies.federation.list();
    const node = nodes.find((item) => item.id === wanted) ?? nodes.find((item) => item.name.toLowerCase() === wanted.toLowerCase());
    if (!node) throw new TextError("연결된 컴퓨터가 아닙니다: {name}. 가능한 컴퓨터: {computers}", { name: wanted, computers: nodes.filter(canManage).map((item) => item.name).join(", ") || { text: phrase("없음") } });
    if (!canManage(node)) throw new TextError("{name}은(는) 상태만 볼 수 있게 연결돼 있어 작업을 맡길 수 없습니다.", { name: node.name });
    return node;
  }

  has(delegationId: string): boolean {
    return Boolean(this.row(delegationId));
  }

  async send(params: Record<string, unknown>, context: { sourceChatId: number | null; depth: number; project: { id: number; name: string; path: string } | null; route?: WorkRouteResult; workspaceBranch?: string; workspaceFolder?: string; noQuestions?: boolean; valid?: () => boolean }): Promise<unknown> {
    const { database } = this.dependencies;
    const prompt = typeof params.prompt === "string" ? params.prompt.trim() : "";
    if (!prompt || prompt.length > 100_000) throw new TextError("전달할 작업은 1자 이상 100,000자 이하여야 합니다.");
    const node = this.findComputer(params.computer);
    const key = typeof params.idempotencyKey === "string" && params.idempotencyKey.trim() ? params.idempotencyKey.trim().slice(0, 200) : crypto.randomUUID();
    const existing = database.prepare("SELECT id FROM remote_delegations WHERE idempotency_key = ?").get(key) as { id: string } | undefined;
    if (existing) return { ...this.view(existing.id), duplicate: true };

    const id = crypto.randomUUID();
    const targetChatId = Number(params.targetChatId) || null;
    const previous = targetChatId ? database.prepare("SELECT project_id FROM remote_delegations WHERE node_id = ? AND remote_chat_id = ? LIMIT 1").get(node.id, targetChatId) as { project_id: number | null } | undefined : undefined;
    // 확인용 폴더를 따로 보냈으면 그 컴퓨터에 같은 프로젝트가 없어도 된다(#211).
    const project = context.project && !context.workspaceFolder && await projectHint(context.project, params.remoteProjectPath, !context.workspaceBranch);
    const request = {
      idempotencyKey: `main:${id}`, prompt, depth: context.depth, project, targetChatId, provider: params.provider, model: params.model, effort: params.effort, account: params.account, accountId: params.accountId,
      ...(context.workspaceBranch ? { workspaceBranch: context.workspaceBranch } : {}), ...(context.workspaceFolder ? { workspaceFolder: context.workspaceFolder } : {}), ...(params.fromUser === true ? { fromUser: true } : {}), ...(context.noQuestions ? { noQuestions: true } : {}), ...(context.route?.reviewer ? { reviewer: true } : {}),
      parentLabel: context.sourceChatId ? `메인 WAM의 채팅 #${context.sourceChatId}` : "메인 WAM",
    };
    if (context.valid?.() === false) throw new TextError("그사이 멈춘 작업이라 맡기지 않았습니다.");
    const at = this.timestamp();
    database.prepare(`INSERT INTO remote_delegations(id, idempotency_key, source_chat_id, project_id, node_id, node_name, provider, prompt, request_json, route_json, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
      .run(id, key, context.sourceChatId, context.project?.id ?? previous?.project_id ?? null, node.id, node.name, typeof params.provider === "string" ? params.provider : null, prompt, JSON.stringify(request), context.route ? JSON.stringify(context.route) : null, at, at);
    writeAudit(database, null, "agent.delegate_remote", "federation_node", node.id, { delegationId: id, sourceChatId: context.sourceChatId });
    await this.refresh(id, true);
    const row = this.row(id)!;
    if (row.status === "failed") throw new TextError("{name}에 작업을 맡기지 못했습니다: {error}", { name: node.name, error: String(row.error) });
    return this.view(id);
  }

  // 메인이 맡긴 작업이 아니면 null을 돌려줘 이 컴퓨터의 위임으로 처리하게 한다.
  async status(params: Record<string, unknown>): Promise<unknown | null> {
    const id = String(params.delegationId ?? "");
    if (!this.has(id)) return null;
    await this.refresh(id);
    return this.view(id);
  }

  // 끝나거나 질문이 올 때까지 기다린다. 연결이 끊겨도 기다리는 시간 안에서는 계속 확인한다.
  async wait(id: string, deadline: number): Promise<unknown> {
    for (;;) {
      await this.refresh(id);
      const row = this.row(id)!;
      if (row.status === "completed" || row.status === "failed") return this.view(id);
      if (row.question_id) {
        this.markSeen(id);
        return { ...this.view(id), guidance: "자식이 질문했습니다. web_agent_manager_answer_question으로 답한 뒤 이 delegationId로 다시 기다리세요. 사용자가 결정할 내용이면 먼저 사용자에게 물어보세요." };
      }
      if (this.now() >= deadline) return { ...this.view(id), timedOut: true };
      await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS));
    }
  }

  // 맡긴 채팅을 닫는다. 지금 연결할 수 없으면 표시해 두고 다시 이어졌을 때 닫는다(#252). 이미 끝난 일도 채팅이 켜져 있을 수 있어 닫는다. 맡긴 기록이 없으면 false다.
  async stop(id: string): Promise<boolean> {
    const row = this.row(id);
    if (!row) return false;
    if (row.status === "completed" || row.status === "failed") {
      return !row.remote_chat_id || await this.closeIdle(row);
    }
    this.update(id, { stop_requested_at: this.timestamp() });
    await this.inFlight.get(id);
    await this.refresh(id);
    return true;
  }

  async answer(params: Record<string, unknown>): Promise<unknown | null> {
    const row = this.dependencies.database.prepare("SELECT * FROM remote_delegations WHERE question_id = ?").get(String(params.questionId ?? "")) as RemoteRow | undefined;
    if (!row) return null;
    if (params.sourceChatId !== undefined && Number(params.sourceChatId) !== row.source_chat_id) throw new TextError("이 작업을 맡긴 부모 채팅에서만 답할 수 있습니다.");
    const reply = await this.call(row, `/agent-delegations/external/${row.remote_delegation_id}/answer`, "POST", { questionId: row.question_id, answer: params.answer });
    if (reply.status !== 200) throw replyError(reply.body, { text: phrase("답을 전달하지 못했습니다.") });
    this.update(row.id, { question_id: null, question: null, question_seen_at: null, question_notified_at: null });
    return { questionId: params.questionId, delegationId: row.id, status: "answered", guidance: "답을 자식 채팅에 전달하고 작업을 이어갑니다. 결과는 web_agent_manager_wait_delegation에 delegationId를 넣어 받으세요." };
  }

  // 끝나지 않은 작업을 확인하고 새 질문을 부모에게 알린다. 브리지 주기 작업에서 부른다.
  async sync(): Promise<void> {
    const rows = this.dependencies.database.prepare("SELECT id FROM remote_delegations WHERE status IN ('pending', 'sent')").all() as Array<{ id: string }>;
    // 응답이 느린 컴퓨터 하나가 다른 컴퓨터의 질문 알림을 막지 않게 먼저 알린다.
    await this.notifyQuestions();
    await Promise.all(rows.map(({ id }) => this.refresh(id)));
  }

  // 같은 작업을 동시에 두 번 확인하지 않는다. first는 막 적은 작업을 처음 보낼 때다.
  private refresh(id: string, first = false): Promise<void> {
    const running = this.inFlight.get(id);
    if (running) return running;
    const task = this.refreshOnce(id, first).finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, task);
    return task;
  }

  // 처음 보낸 요청이 닿지 않은 것이 확실할 때만 맡기지 못한 것이다. 그 뒤로는 저쪽에서 시작됐을 수 있으므로, 시간이 지나거나 권한이 바뀌어도 실패로 보지 않고 같은 키로 다시 확인한다.
  // 실패로 보면 하던 일을 다른 컴퓨터에 또 맡기게 된다.
  private async refreshOnce(id: string, first: boolean): Promise<void> {
    const row = this.row(id);
    if (!row || row.status === "completed" || row.status === "failed") return;
    const node = this.dependencies.federation.list().find((item) => item.id === row.node_id);
    if (!node) return this.fail(id, phrase("컴퓨터 연결이 해제돼 결과를 받을 수 없습니다."));
    let reply: { status: number; body: RemoteReply };
    try {
      if (row.stop_requested_at && row.remote_chat_id && await this.closeChat(row)) return;
      const request = JSON.parse(row.request_json) as { idempotencyKey: string };
      // 시작했는지 모르는 작업을 멈출 때 시작 요청을 다시 보내면, 그때 처음 시작할 수 있다. 취소는 따로 알린다.
      reply = row.remote_delegation_id ? await this.call(row, `/agent-delegations/external/${row.remote_delegation_id}`, "GET")
        : row.stop_requested_at ? await this.call(row, "/agent-delegations/external/cancel", "POST", { idempotencyKey: request.idempotencyKey })
          : await this.call(row, "/agent-delegations/external", "POST", request);
    } catch (error) {
      // 상태만 볼 수 있게 바뀐 컴퓨터도 여기로 온다(#275).
      if (first && !maybeDelivered(error)) return this.fail(id, `컴퓨터에 연결하지 못했습니다. ${(error as Error).message}`);
      return this.unreachable(row);
    }
    const { status, body } = reply;
    // 중간의 서버가 대신 답했거나, 이 연결로는 더 물을 수 없다는 답이다. 맡긴 작업이 어떻게 됐는지는 알 수 없다.
    if ([502, 503, 504].includes(status) || (!first && [401, 403].includes(status))) return this.unreachable(row);
    if (!body.delegation) {
      // 멈춤이 전해졌는지 모르는 일시적인 실패면 다음 주기에 다시 알린다.
      if (row.stop_requested_at && !row.remote_delegation_id && !body.cancelled && (status === 429 || status >= 500)) return this.unreachable(row);
      if (row.stop_requested_at && !row.remote_delegation_id) return this.fail(id, body.cancelled ? phrase("사용자가 멈췄습니다.") : phrase("멈췄습니다. 그 컴퓨터의 WAM이 옛 버전이라 이미 시작했는지는 확인하지 못했습니다. 그쪽 채팅 목록을 확인해 주세요."));
      if (row.status === "pending") return this.fail(id, body.error ?? phrase("그 컴퓨터의 WAM이 작업 받기를 지원하지 않습니다. 같은 버전으로 업데이트해주세요."));
      if (body.missing) return this.fail(id, phrase("맡긴 채팅이 그 컴퓨터에서 삭제됐습니다."));
      return;
    }
    const done = body.delegation.status === "completed" || Boolean(body.delegation.completed_at);
    const failed = body.delegation.status === "failed";
    // 리뷰 모델의 한도가 끝나 멈췄으면 같은 키로 다시 맡겨도 다음 순위로 가게 키를 놓아 주고, 그 계정의 모델을 당분간 고르지 않는다(#316).
    const route = failed && body.delegation.limited_until ? this.reviewRoute(row) : null;
    const questionId = !done && !failed && body.question ? body.question.id : null;
    this.update(id, {
      remote_delegation_id: String(body.delegation.id), remote_chat_id: Number(body.delegation.target_chat_id),
      provider: String(body.delegation.provider ?? row.provider ?? ""), title: body.delegation.title ? String(body.delegation.title) : row.title,
      status: done ? "completed" : failed ? "failed" : "sent", error: failed ? String(body.delegation.error ?? phrase("작업이 실패했습니다.")) : null, offline_since: null,
      attention: !done && !failed && body.delegation.attention ? String(body.delegation.attention) : null,
      ...(done ? { result_json: JSON.stringify(body.result ?? null) } : {}), ...(done || failed ? { completed_at: this.timestamp() } : {}),
      question_id: questionId, question: questionId ? body.question!.question : null,
      ...(questionId !== row.question_id ? { question_seen_at: null, question_notified_at: null } : {}),
      ...(route ? { route_json: route, limited_until: String(body.delegation.limited_until), idempotency_key: `${row.idempotency_key}:limited:${id}` } : {}),
    });
    // 멈춘 뒤에야 채팅 번호를 알았으면 바로 닫는다. 실패하면 다음 주기에 다시 한다.
    if (row.stop_requested_at && !row.remote_chat_id && !done && !failed) await this.closeChat(this.row(id)!).catch(() => false);
  }

  // 지금은 확인할 수 없다고 적는다. 다시 이어지면 결과를 가져온다.
  private unreachable(row: RemoteRow): void { if (!row.offline_since) this.update(row.id, { offline_since: this.timestamp() }); }

  // 리뷰 모델로 고른 기록. 이어서 시킨 요청에는 없으므로 그 채팅에 처음 맡긴 기록을 본다.
  private reviewRoute(row: RemoteRow): string | null {
    const first = this.dependencies.database.prepare(`SELECT route_json FROM remote_delegations
      WHERE node_id = ? AND (id = ? OR remote_chat_id = ?) AND route_json IS NOT NULL ORDER BY rowid LIMIT 1`).get(row.node_id, row.id, row.remote_chat_id) as { route_json: string } | undefined;
    return first && (JSON.parse(first.route_json) as WorkRouteResult).reviewer ? first.route_json : null;
  }

  // 그 컴퓨터의 채팅을 닫는다. 사용자가 이어 쓰는 채팅은 닫지 않고, 닫지 못하면 false로 알려 상태를 확인하고 다음 주기에 다시 한다.
  private async closeChat(row: RemoteRow): Promise<boolean> {
    if (!await this.closeIdle(row)) return false;
    this.fail(row.id, phrase("사용자가 멈췄습니다."));
    return true;
  }

  // 맡기려고 연 채팅일 때만 끈다. 이 컴퓨터의 closeDelegated와 같은 규칙이다.
  private async closeIdle(row: RemoteRow): Promise<boolean> {
    const { status, body } = await this.call(row, `/chats/${row.remote_chat_id}`, "GET");
    const chat = (body as { chat?: { origin?: string; status?: string } }).chat;
    if (status !== 200 || !chat) return false;
    if (chat.origin === "delegation" && chat.status !== "stopped" && chat.status !== "stopping"
      && (await this.call(row, `/chats/${row.remote_chat_id}/stop`, "POST", {})).status >= 300) return false;
    return true;
  }

  // 부모가 한가할 때 한 번만 알린다. 대기 도구로 이미 받아 갔으면 잠시 기다린다.
  private async notifyQuestions(): Promise<void> {
    const { database, sessions } = this.dependencies;
    if (!sessions.sendPromptIfRunning) return;
    const rows = database.prepare(`
      SELECT r.* FROM remote_delegations r JOIN chats p ON p.id = r.source_chat_id
      WHERE r.question_id IS NOT NULL AND r.stop_requested_at IS NULL AND r.question_notified_at IS NULL AND (r.question_seen_at IS NULL OR r.question_seen_at <= ?)
        AND p.status = 'running' AND COALESCE(p.busy, 0) = 0
        AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.chat_id = p.id AND a.status = 'pending')
        AND NOT EXISTS (SELECT 1 FROM rate_limit_waits w WHERE w.chat_id = p.id)
    `).all(new Date(this.now() - SEEN_REMINDER_MS).toISOString()) as RemoteRow[];
    for (const row of rows) {
      if (this.notifying.has(row.id)) continue;
      this.notifying.add(row.id);
      try {
        // 검사·과제 확인은 묻지 않고 끝내야 한다. 옛 버전 컴퓨터에서 온 질문은 부모를 깨우지 않고 여기서 답한다(#257).
        if (/^(?:scan|assignment):/.test(row.idempotency_key)) { await this.answer({ questionId: row.question_id, answer: NO_QUESTIONS_ANSWER }); continue; }
        const sent = await sessions.sendPromptIfRunning(row.source_chat_id!, [
          `[WAM 위임] ${row.node_name} 컴퓨터에서 작업하는 자식 채팅 #${row.remote_chat_id}(${row.title ?? "제목 없음"})이 질문하고 답을 기다립니다.`,
          `질문: ${row.question}`,
          `web_agent_manager_answer_question 도구로 답하세요(questionId: ${row.question_id}). 사용자가 결정할 내용이면 먼저 사용자의 언어로 물어보고 답하세요. ${afterAnswerGuidance(row.idempotency_key, row.id)}`,
        ].join("\n\n"), null);
        if (sent) this.update(row.id, { question_notified_at: this.timestamp() });
      } catch { this.markSeen(row.id); } finally { this.notifying.delete(row.id); }
    }
  }

  private async call(row: RemoteRow, path: string, method: string, body?: unknown): Promise<{ status: number; body: RemoteReply }> {
    const reply = await this.dependencies.federation.request(row.node_id, path, method, body, method === "GET" ? STATUS_TIMEOUT_MS : REMOTE_SEND_TIMEOUT_MS);
    return { status: reply.status, body: parseReply(reply.body) };
  }

  private view(id: string): Record<string, unknown> {
    const row = this.row(id)!;
    return {
      delegation: {
        id: row.id, computer: row.node_name, source_chat_id: row.source_chat_id, target_chat_id: row.remote_chat_id, provider: row.provider, title: row.title,
        status: row.question_id ? "waiting_answer" : row.status, error: row.error, offline_since: row.offline_since, attention: row.attention, created_at: row.created_at, updated_at: row.updated_at, completed_at: row.completed_at,
      },
      result: row.result_json ? JSON.parse(row.result_json) as unknown : null,
      ...(row.question_id ? { question: { id: row.question_id, question: row.question } } : {}),
      ...(row.status === "completed" ? { note: `바뀐 파일은 ${row.node_name} 컴퓨터에 있습니다. 여기에서 쓰려면 그쪽 자식에게 브랜치를 푸시하게 한 뒤 가져오세요. 이어서 시키려면 computer와 targetChatId를 함께 넣으세요.` } : {}),
      ...(row.offline_since ? { note: this.unreachableNote(row) } : {}),
    };
  }

  private unreachableNote(row: RemoteRow): string {
    const node = this.dependencies.federation.list().find((item) => item.id === row.node_id);
    return node && !canManage(node) ? `${row.node_name} 컴퓨터가 상태만 볼 수 있게 바뀌어 결과를 확인할 수 없습니다. 그쪽 작업은 계속되고 있을 수 있으며, 그 컴퓨터에서 권한을 다시 바꾸면 결과를 가져옵니다.`
      : `${row.node_name} 컴퓨터와 연결이 끊겼습니다. 그쪽 작업은 계속되고 있을 수 있으며 다시 연결되면 결과를 가져옵니다.`;
  }

  private row(id: string): RemoteRow | undefined {
    return this.dependencies.database.prepare("SELECT * FROM remote_delegations WHERE id = ?").get(id) as RemoteRow | undefined;
  }

  private update(id: string, values: Partial<RemoteRow>): void {
    const keys = Object.keys(values) as Array<keyof RemoteRow>;
    this.dependencies.database.prepare(`UPDATE remote_delegations SET ${keys.map((key) => `${key} = ?`).join(", ")}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((key) => values[key] ?? null), this.timestamp(), id);
  }

  private markSeen(id: string): void { this.update(id, { question_seen_at: this.timestamp() }); }
  private fail(id: string, error: string): void { this.update(id, { status: "failed", error, completed_at: this.timestamp(), question_id: null, question: null }); }
  private timestamp(): string { return new Date(this.now()).toISOString(); }
}
