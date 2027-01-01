import { canManage } from "../../shared/computer-status";
import { isProvider } from "../../shared/providers";
import crypto from "node:crypto";
import type { AppDatabase } from "../core/database";
import { writeAudit } from "../core/audit";
import { heavyTaskLimit, taskLimit, type RoutingComputer, type WorkRequest } from "../../shared/work-routing";
import type { Provider } from "../../shared/types";
import { writeChatAttachment } from "./chat-prompt";
import fs from "node:fs";
import type { FederationService } from "./federation";
import type { GitWorkspaceService } from "./git-workspaces";
import { projectHint } from "./remote-delegation";
import type { SessionManager } from "./session-manager";
import { fetchBundle, sendBundle, tooBigForLegacy, unpackTimeout, withBundleFile } from "./code-bundles";
import { branchCommit, changeSummary, exportBranch, headCommit, importBranch, mergeBranch, recentCommits, uncommittedFiles, type TaskChanges } from "./task-workspaces";
import { parseWorkRequest, type WorkRouter, type WorkRouteResult } from "./work-router";
import { TextError, replyError, errorValue, savedText } from "../core/text-error";
import { phrase, plainText, type Message } from "../../shared/i18n";
import { closeDelegated, delegatedOutcome, endedWithError, type DelegationState } from "./verification-tasks";

const MAX_TASKS = 20;
// 터미널이 죽거나 한도가 끝났을 때 자동으로 다시 맡기는 횟수까지 합한 최대 시도.
const MAX_ATTEMPTS = 3;
const MAX_CONFLICT_ROUNDS = 2;
// 맡길 곳이 없으면 이 간격으로 다시 찾는다. 찾을 때마다 연결된 컴퓨터에 물어보기 때문이다.
const ROUTE_RETRY_MS = 30_000;
// 지금 빈자리가 없을 때 다시 찾는 간격. CPU 사용률을 재는 간격과 같아 이보다 자주 봐도 값이 바뀌지 않는다(#417).
const PLACE_RETRY_MS = 10_000;
// 아무 작업도 나아가지 못한 채 이 시간이 지나면 부모에게 한 번 알린다.
const STALL_NOTICE_MS = 10 * 60_000;
export const WORKSPACE_TIMEOUT_MS = 180_000;
// 끝난 작업의 커밋을 그 컴퓨터가 묶는 시간. 얼마나 큰지 미리 알 수 없어 넉넉히 둔다.
const COLLECT_TIMEOUT_MS = 10 * 60_000;
const RESULT_PREVIEW = 1_500;

type TaskStatus = "waiting" | "running" | "completed" | "failed" | "cancelled";
interface OrchestrationRow {
  id: string; source_chat_id: number | null; project_id: number; title: string; status: "running" | "completed" | "cancelled";
  base_commit: string | null; created_at: string; completed_at: string | null; reported_at: string | null; stalled_since: string | null; stall_notified_at: string | null;
}
interface TaskRow {
  orchestration_id: string; key: string; position: number; title: string; prompt: string; depends_json: string; options_json: string; status: TaskStatus;
  attempt: number; turn: number; delegation_id: string | null; node_id: string | null; node_name: string | null; chat_id: number | null; branch: string | null; start_commit: string | null;
  // 이어서 할 폴더가 있는 컴퓨터. ''는 이 컴퓨터, null이면 처음부터 한다.
  resume_node: string | null; conflict_rounds: number; commit_asked: number; route_json: string | null; result: string | null; note: string | null; error: string | null; message_text: string | null;
  started_at: string | null; completed_at: string | null;
}
interface TaskOptions { work: WorkRequest; computer?: string; provider?: Provider; model?: string; effort?: string; account?: string; sideEffects?: boolean }
interface Place { computerId: string | null; provider: Provider; accountId: number }
interface DelegationView {
  delegation: { id: string; status: string; error?: string | null; target_chat_id: number | null; offline_since?: string | null; attention?: string | null };
  note?: string;
  result: DelegationState["result"]; question?: { id: string; question: string };
}

const STOP_WAIT_MS = 30_000;

export interface OrchestrationDependencies {
  database: AppDatabase;
  sessions: Partial<Pick<SessionManager, "stop" | "sendPromptIfRunning">>;
  workspaces: Pick<GitWorkspaceService, "ensureTaskWorktree" | "removeWorktree" | "workspacePath">;
  federation: Pick<FederationService, "list" | "request" | "upload">;
  router: Pick<WorkRouter, "route">;
  // 고른 곳에 새 채팅을 만들거나 같은 채팅에 이어서 보낸다.
  send(params: Record<string, unknown>, options: { route?: WorkRouteResult; worktree?: { path: string; branch: string }; workspaceBranch?: string }): Promise<unknown>;
  status(delegationId: string): Promise<unknown>;
  // 다른 컴퓨터에 맡긴 일을 멈춘다. 연결이 끊겼으면 기록해 두었다가 다시 이어질 때 멈춘다. 이미 답을 마친 일이면 false다.
  stopRemote(delegationId: string): Promise<boolean>;
  now?: () => number;
}

export function mainBranch(id: string): string { return `wam/${id.slice(0, 8)}/main`; }

// 계획에 적힌 작업들을 확인한다. 순서가 맞지 않거나 서로 기다리는 계획은 시작하지 않는다.
export function parseTasks(value: unknown, existing: string[] = []): Array<{ key: string; title: string; prompt: string; dependsOn: string[]; options: TaskOptions }> {
  if (!Array.isArray(value) || !value.length) throw new Error("나눌 작업(tasks)을 하나 이상 적어 주세요.");
  if (value.length + existing.length > MAX_TASKS) throw new Error(`작업은 ${MAX_TASKS}개까지 나눌 수 있습니다.`);
  const text = (input: unknown): string | undefined => typeof input === "string" && input.trim() ? input.trim() : undefined;
  const tasks = value.map((raw, index) => {
    const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const key = text(item.key) ?? "";
    if (!/^[a-z0-9][a-z0-9-]{0,29}$/.test(key) || key === "main") throw new Error(`작업 ${index + 1}의 key는 영문 소문자·숫자·-로 30자까지 쓰고 main은 쓸 수 없습니다.`);
    const prompt = text(item.prompt);
    if (!prompt || prompt.length > 50_000) throw new Error(`작업 ${key}의 내용(prompt)은 1자 이상 50,000자 이하여야 합니다.`);
    const provider = text(item.provider);
    if (provider && !isProvider(provider)) throw new Error(`작업 ${key}의 공급자가 올바르지 않습니다.`);
    const options: TaskOptions = {
      work: parseWorkRequest(item.work), computer: text(item.computer), provider: provider as Provider | undefined, model: text(item.model), effort: text(item.effort), account: text(item.account),
      ...(item.sideEffects === true ? { sideEffects: true } : {}),
    };
    if (options.effort && !options.model) throw new Error(`작업 ${key}의 추론 강도(effort)는 모델(model)과 함께 지정해야 합니다.`);
    return { key, title: (text(item.title) ?? prompt.split("\n")[0]).slice(0, 120), prompt, dependsOn: [...new Set((Array.isArray(item.dependsOn) ? item.dependsOn : []).map(String))], options };
  });
  const known = new Set(existing);
  for (const task of tasks) { if (known.has(task.key)) throw new Error(`작업 key가 겹칩니다: ${task.key}`); known.add(task.key); }
  for (const task of tasks) for (const key of task.dependsOn) if (!known.has(key)) throw new Error(`작업 ${task.key}가 기다리는 ${key}가 없습니다.`);
  // 기다리는 작업이 모두 풀린 것부터 지워 나가면, 서로 기다리는 작업만 남는다.
  const done = new Set(existing); let left = tasks;
  while (left.length) {
    const ready = left.filter((task) => task.dependsOn.every((key) => done.has(key)));
    if (!ready.length) throw new Error(`서로 기다리는 작업이 있습니다: ${left.map((task) => task.key).join(", ")}`);
    for (const task of ready) done.add(task.key);
    left = left.filter((task) => !ready.includes(task));
  }
  return tasks;
}

// 채팅이 켜져 있고 하던 일, 권한 요청, 한도 대기가 없어 새 글을 받을 수 있는지 본다.
export function isChatIdle(database: AppDatabase, chatId: number): boolean {
  return Boolean(database.prepare(`
    SELECT 1 FROM chats c WHERE c.id = ? AND c.status = 'running' AND COALESCE(c.busy, 0) = 0
      AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.chat_id = c.id AND a.status = 'pending')
      AND NOT EXISTS (SELECT 1 FROM rate_limit_waits w WHERE w.chat_id = c.id)
  `).get(chatId));
}

// 큰 작업을 여러 개로 나눠 여러 컴퓨터에 맡기고, 끝난 코드를 한 브랜치로 모은다(#170).
export class OrchestrationService {
  private advancing = false;
  private readonly retryAfter = new Map<string, number>();
  // 결과를 가져오거나 합치지 못한 작업을 다시 할 시각. 다른 컴퓨터가 큰 저장소를 5초마다 다시 묶게 하지 않는다.
  private readonly integrateAfter = new Map<string, number>();
  // 자식을 켜고 글을 넣는 중인 작업. CLI가 켜지는 데 10초 안팎이 걸려 다른 작업의 시작을 막지 않는다(#417).
  private readonly launching = new Map<string, { computerId: string | null; done: Promise<void> }>();
  // 한도가 끝난 계정. 사용량 조회가 갱신되기 전에 같은 계정을 다시 고르지 않게 한다. 서버를 다시 켜면 사용량 값으로 판단한다.
  private readonly avoid = new Map<string, Place[]>();
  private readonly notifying = new Set<number>();
  private readonly now: () => number;

  constructor(private readonly dependencies: OrchestrationDependencies) { this.now = dependencies.now ?? Date.now; }

  enabled(chatId: number): boolean {
    return Boolean((this.dependencies.database.prepare("SELECT orchestration_enabled AS enabled FROM chats WHERE id = ?").get(chatId) as { enabled: number } | undefined)?.enabled);
  }

  // 사용자가 채팅마다 켜고 끈다. 끄면 새 작업만 시작하지 않고 실행 중인 작업은 그대로 둔다.
  setEnabled(chatId: number, enabled: boolean, userId: number | null): { enabled: boolean } {
    const changed = this.dependencies.database.prepare("UPDATE chats SET orchestration_enabled = ? WHERE id = ? AND delete_requested_at IS NULL").run(enabled ? 1 : 0, chatId).changes;
    if (!changed) throw new TextError("채팅을 찾을 수 없습니다.");
    writeAudit(this.dependencies.database, userId, "chat.orchestration", "chat", chatId, { enabled });
    return { enabled };
  }

  // 대화를 요약하면 켰다는 안내가 사라진다. 규칙을 다시 받을 길이 없는 공급자에는 한 번 더 알린다(#417).
  forgetNotice(chatId: number): void {
    this.dependencies.database.prepare("UPDATE chats SET orchestration_notified_at = NULL WHERE id = ? AND orchestration_enabled = 1").run(chatId);
  }

  // 부모 에이전트가 세운 계획을 받아 시작한다.
  async start(params: Record<string, unknown>): Promise<unknown> {
    const { database, workspaces } = this.dependencies;
    const chatId = this.requireSource(params);
    const tasks = parseTasks(params.tasks);
    const title = typeof params.title === "string" && params.title.trim() ? params.title.trim().slice(0, 120) : tasks[0].title;
    const key = typeof params.idempotencyKey === "string" ? params.idempotencyKey.trim().slice(0, 200) : "";
    const existing = key ? database.prepare("SELECT id FROM orchestrations WHERE source_chat_id = ? AND idempotency_key = ?").get(chatId, key) as { id: string } | undefined : undefined;
    if (existing) return { ...this.view(existing.id), duplicate: true };
    const running = database.prepare("SELECT id FROM orchestrations WHERE source_chat_id = ? AND status = 'running'").get(chatId) as { id: string } | undefined;
    if (running) throw new Error(`이 채팅에서 나눠 맡긴 작업이 아직 진행 중입니다(orchestrationId: ${running.id}). 작업을 더하려면 web_agent_manager_update_orchestration을 쓰세요.`);
    const { project_id: projectId } = database.prepare("SELECT project_id FROM chats WHERE id = ?").get(chatId) as { project_id: number };
    const workspace = workspaces.workspacePath(projectId, chatId);
    const base = await headCommit(workspace);
    const id = crypto.randomUUID();
    if (base) await workspaces.ensureTaskWorktree(projectId, mainBranch(id), base);
    const at = this.timestamp();
    database.transaction(() => {
      database.prepare("INSERT INTO orchestrations(id, idempotency_key, source_chat_id, project_id, title, status, base_commit, created_at) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)")
        .run(id, key || null, chatId, projectId, title, base, at);
      this.insertTasks(id, tasks);
    })();
    writeAudit(database, null, "agent.orchestration_start", "orchestration", id, { sourceChatId: chatId, tasks: tasks.length });
    const uncommitted = base ? await uncommittedFiles(workspace) : [];
    return {
      ...this.view(id),
      ...(uncommitted.length ? { warning: `커밋하지 않은 변경 ${uncommitted.length}개는 나눠 맡긴 작업에 들어가지 않습니다: ${uncommitted.slice(0, 10).join(", ")}. 필요하면 취소하고 커밋한 뒤 다시 시작하세요.` } : {}),
      ...(base ? {} : { warning: "Git 저장소가 아니라서 작업을 이 컴퓨터에서 하나씩 실행합니다." }),
      guidance: "작업을 시작합니다. 반복 조회하지 말고 사용자에게 알린 뒤 턴을 마치세요. 모두 끝나거나 막히면 이 채팅에 새 메시지로 옵니다.",
    };
  }

  // 작업을 더하거나, 실패한 작업을 다시 하거나, 취소한다.
  async update(params: Record<string, unknown>): Promise<unknown> {
    const row = this.requireOwned(params);
    const list = (value: unknown): string[] => Array.isArray(value) ? value.map(String) : [];
    if (params.cancelAll === true) return this.cancel(row.id);
    for (const key of list(params.cancel)) await this.cancelTask(row.id, key);
    if (list(params.retry).length || params.add !== undefined) {
      this.requireEnabled(row.source_chat_id!);
      if (row.status === "cancelled") throw new TextError("취소한 작업은 다시 시작할 수 없습니다. 새로 시작하세요.");
      const add = params.add === undefined ? [] : parseTasks(params.add, this.tasks(row.id).map((task) => task.key));
      for (const key of list(params.retry)) this.retryTask(row.id, key);
      this.insertTasks(row.id, add);
      this.reopen(row.id);
    }
    return this.view(row.id);
  }

  status(params: Record<string, unknown>): unknown {
    if (typeof params.orchestrationId === "string" && params.orchestrationId) return this.view(this.requireOwned(params).id);
    const chatId = Number(params.sourceChatId);
    const latest = this.dependencies.database.prepare("SELECT id FROM orchestrations WHERE source_chat_id = ? ORDER BY created_at DESC LIMIT 1").get(chatId) as { id: string } | undefined;
    return { enabled: this.enabled(chatId), ...(latest ? this.view(latest.id) : { orchestration: null }) };
  }

  // 화면에 보일 목록. 사용자가 로그인해 보는 값이라 채팅 소유 확인은 하지 않는다.
  listForProject(projectId: number): unknown[] {
    const rows = this.dependencies.database.prepare("SELECT id FROM orchestrations WHERE project_id = ? ORDER BY created_at DESC LIMIT 10").all(projectId) as Array<{ id: string }>;
    return rows.map(({ id }) => this.view(id, 300).orchestration);
  }

  // 이 묶음의 자식이 남긴 질문인지 확인한다.
  hasQuestion(id: string, questionId: string): boolean {
    return Boolean(this.find(id)) && (this.view(id).orchestration.tasks as Array<{ question: { id: string } | null }>).some((task) => task.question?.id === questionId);
  }

  // 사용자가 화면에서 누른 멈춤·다시 하기.
  async act(id: string, input: { action?: unknown; task?: unknown }, userId: number | null): Promise<unknown> {
    const row = this.find(id);
    if (!row) throw new TextError("나눠 맡긴 작업을 찾을 수 없습니다.");
    writeAudit(this.dependencies.database, userId, `orchestration.${String(input.action)}`, "orchestration", id, { task: input.task ?? null });
    if (input.action === "cancel") return input.task ? this.cancelTask(id, String(input.task)) : this.cancel(id);
    if (input.action !== "retry" || !input.task) throw new TextError("지원하지 않는 동작입니다.");
    if (row.status === "cancelled") throw new TextError("취소한 작업은 다시 시작할 수 없습니다.");
    this.retryTask(id, String(input.task)); this.reopen(id);
    return this.view(id);
  }

  // 켜는 중인 작업이 모두 켜질 때까지 기다린다.
  async launched(): Promise<void> { await Promise.all([...this.launching.values()].map(({ done }) => done)); }

  // 진행 중인 작업을 한 단계씩 전진시킨다. 컴퓨터별 동시 실행 수를 함께 세므로 맡길 곳은 하나씩 정하고, 켜는 것은 함께 한다.
  async advanceAll(): Promise<void> {
    if (this.advancing) return;
    this.advancing = true;
    try {
      await this.notifySwitch();
      const rows = this.dependencies.database.prepare("SELECT id FROM orchestrations WHERE status = 'running' OR (status = 'completed' AND reported_at IS NULL)").all() as Array<{ id: string }>;
      for (const { id } of rows) {
        try { await this.advance(id); } catch (error) {
          console.warn("[web-agent-manager:orchestration]", "advance-failed", { orchestrationId: id, error: messageOf(error) });
        }
      }
    } finally { this.advancing = false; }
  }

  private async advance(id: string): Promise<void> {
    const row = this.find(id)!;
    if (row.status === "running") {
      if (!row.source_chat_id) { await this.cancel(id); return; }
      for (const task of this.tasks(id).filter((item) => item.status === "running" && !this.launching.has(taskId(item)))) {
        try { await this.collect(row, task); } catch (error) { this.updateTask(task, { note: phrase("상태를 확인하지 못했습니다: {error}", { error: errorValue(error) }) }); }
      }
      if (this.enabled(row.source_chat_id)) for (const task of this.ready(id)) await this.startTask(row, task);
      await this.settle(id);
    }
    await this.report(id);
  }

  // 앞선 작업이 모두 끝나 시작할 수 있는 작업.
  private ready(id: string): TaskRow[] {
    const tasks = this.tasks(id);
    const done = new Set(tasks.filter((task) => task.status === "completed").map((task) => task.key));
    return tasks.filter((task) => task.status === "waiting" && !this.launching.has(taskId(task)) && dependencies(task).every((key) => done.has(key)) && (this.retryAfter.get(taskId(task)) ?? 0) <= this.now());
  }

  // 알맞은 곳을 골라 전용 폴더를 만들고 작업을 맡긴다. 맡길 곳이 없으면 이유를 남기고 나중에 다시 찾는다.
  private async startTask(row: OrchestrationRow, queued: TaskRow): Promise<void> {
    const { database, workspaces } = this.dependencies;
    let task = this.task(row.id, queued.key)!;
    if (task.status !== "waiting" || this.find(row.id)!.status !== "running" || !this.enabled(row.source_chat_id!)) return;
    const options = JSON.parse(task.options_json) as TaskOptions;
    const later = (note: Message): void => { this.retryAfter.set(taskId(task), this.now() + PLACE_RETRY_MS); this.updateTask(task, { note }); };
    const project = database.prepare("SELECT id, name, path FROM projects WHERE id = ?").get(row.project_id) as { id: number; name: string; path: string };
    const named = this.namedComputer(options);
    if (named === undefined) return this.failTask(task, phrase("연결된 컴퓨터가 아닙니다: {computer}", { computer: options.computer! }));
    if (!row.base_commit && named) return this.failTask(task, phrase("Git 저장소가 아닌 프로젝트는 다른 컴퓨터에 나눠 맡길 수 없습니다."));
    const find = (computerId?: string): Promise<WorkRouteResult> => this.findPlace(row, project, options, this.avoid.get(taskId(task)) ?? [], computerId, true);
    let route: WorkRouteResult; let resumed = false;
    try {
      if (task.resume_node !== null) {
        // 하던 폴더가 남아 있는 컴퓨터를 먼저 쓴다. 그곳을 못 쓰면 다른 곳에서 처음부터 한다.
        try { route = await find(task.resume_node); resumed = true; } catch { route = await find(); }
      } else route = await find();
    } catch (error) { later(phrase("맡길 곳을 기다립니다. {error}", { error: errorValue(error) })); return; }

    const attempt = task.attempt + 1;
    const branch = !row.base_commit ? null : resumed && task.branch ? task.branch : `wam/${row.id.slice(0, 8)}/${task.key}${attempt > 1 ? `-${attempt}` : ""}`;
    // 보내는 도중 서버가 꺼져도 다시 켰을 때 같은 요청을 찾을 수 있게 먼저 기록한다.
    // 맡길 곳을 찾는 사이 취소하거나 껐으면 시작하지 않는다.
    if (!this.enabled(row.source_chat_id!) || !this.updateTask(task, { status: "running", attempt, turn: 0, delegation_id: null, chat_id: null, node_id: route.computerId, node_name: route.computerId ? route.computerName : null, branch, route_json: JSON.stringify(route), note: null, error: null, resume_node: null, commit_asked: 0, conflict_rounds: 0, started_at: this.timestamp() })) return;
    task = this.task(row.id, task.key)!;
    const failed = async (error: unknown): Promise<void> => {
      // 보내다 실패했어도 자식 채팅은 떠 있을 수 있다. 같은 일을 두 곳에서 하지 않게 멈춘다.
      const sent = this.findSent(task);
      if (sent) await this.stopChat({ ...task, delegation_id: sent.id, chat_id: sent.chat });
      await this.recover(row, task, messageOf(error), true);
    };
    let worktree: { path: string; branch: string } | undefined;
    try {
      if (branch) {
        const start = resumed && task.start_commit ? task.start_commit : (await branchCommit(project.path, mainBranch(row.id)))!;
        if (route.computerId) await this.prepareRemote(row, task, route.computerId, project, branch, start);
        else worktree = { path: await workspaces.ensureTaskWorktree(row.project_id, branch, start), branch };
        if (!this.updateTask(task, { start_commit: start })) return; // 폴더를 준비하는 사이 취소했다.
      }
    } catch (error) { return failed(error); }
    const launch = async (): Promise<void> => {
      const sent = await this.dependencies.send({
        sourceChatId: row.source_chat_id, projectId: row.project_id, createNew: true, prompt: this.buildPrompt(row, task, resumed), idempotencyKey: requestKey(task, 0),
        ...(route.computerId ? { computer: route.computerId } : {}), accountId: route.accountId, provider: route.provider, model: route.model ?? undefined, effort: route.effort ?? undefined,
      }, { route, worktree, ...(branch ? { workspaceBranch: branch } : {}) }) as DelegationView;
      if (!this.updateTask(task, { delegation_id: sent.delegation.id, chat_id: sent.delegation.target_chat_id })) await this.stopChat({ ...task, delegation_id: sent.delegation.id, chat_id: sent.delegation.target_chat_id });
    };
    this.launching.set(taskId(task), { computerId: route.computerId, done: launch().catch(failed).catch((error: unknown) => {
      console.warn("[web-agent-manager:orchestration]", "launch-failed", { orchestrationId: row.id, task: task.key, error: messageOf(error) });
    }).finally(() => { this.launching.delete(taskId(task)); }) });
  }

  // 계획에 적은 컴퓨터를 찾는다. 자동이거나 이 컴퓨터면 null, 연결된 컴퓨터가 아니면 undefined다.
  private namedComputer(options: TaskOptions): { id: string; name: string } | null | undefined {
    const { computer } = options;
    if (!computer || computer === "auto" || computer === "local") return null;
    return this.dependencies.federation.list().filter(canManage).find((node) => node.id === computer || node.name.toLowerCase() === computer.toLowerCase());
  }

  // 작업에 맞는 곳을 고른다. computerId는 ''면 이 컴퓨터, 비우면 계획에 적은 범위다. limited면 컴퓨터별 동시 실행 수를 지킨다.
  private async findPlace(row: OrchestrationRow, project: { name: string; path: string }, options: TaskOptions, avoid: Place[], computerId: string | undefined, limited: boolean): Promise<WorkRouteResult> {
    const running = this.dependencies.database.prepare("SELECT node_id, options_json FROM orchestration_tasks WHERE status = 'running'").all() as Array<{ node_id: string | null; options_json: string }>;
    const limit = (computer: RoutingComputer): Message | null => {
      const here = running.filter((item) => item.node_id === computer.id);
      if (!row.base_commit && here.length) return phrase("Git 저장소가 아니라 한 번에 하나씩 합니다");
      // 켜는 중인 작업은 메모리를 아직 다 쓰지 않아 남은 메모리에서 자리를 잡아 둔 것으로 센다.
      const starting = [...this.launching.values()].filter((item) => item.computerId === computer.id).length;
      if (here.length >= taskLimit(computer.machine, Math.max(0, here.length - starting))) return phrase("이미 {count}개를 하고 있습니다", { count: here.length });
      const heavy = here.filter((item) => (JSON.parse(item.options_json) as TaskOptions).work.heavy).length;
      return options.work.heavy && heavy >= heavyTaskLimit(computer.machine) ? phrase("무거운 작업을 하고 있습니다") : null;
    };
    const target = computerId ?? this.namedComputer(options)?.id;
    return this.dependencies.router.route(options.work, {
      includeRemote: Boolean(row.base_commit) && options.computer !== "local" && target === undefined, computerId: target || undefined,
      project: row.base_commit ? await projectHint(project, undefined) : undefined,
      provider: options.provider, model: options.model, effort: options.effort, account: options.account, avoid, ...(limited ? { limit } : {}),
    });
  }

  // 다른 컴퓨터에 시작할 커밋을 보내고 전용 폴더를 만들게 한다. GitHub에는 올리지 않는다.
  private async prepareRemote(row: OrchestrationRow, task: TaskRow, nodeId: string, project: { name: string; path: string }, branch: string | null, commit: string): Promise<void> {
    // 보내는 사이 취소했으면 남은 조각을 보내지 않는다.
    const stopped = (): boolean => { const now = this.task(row.id, task.key); return now?.status !== "running" || now.attempt !== task.attempt; };
    const hint = await projectHint(project, undefined);
    const main = this.dependencies.workspaces.workspacePath(row.project_id);
    const integration = await this.dependencies.workspaces.ensureTaskWorktree(row.project_id, mainBranch(row.id), null);
    const { known } = await this.remote(nodeId, "/agent-delegations/workspaces/known", { project: hint, commits: await recentCommits(integration) }) as { known: string | null };
    await withBundleFile(async (file) => {
      const made = await exportBranch(main, mainBranch(row.id), known, file); const code = made ? await sendBundle(this.dependencies.federation, nodeId, file, stopped) : {};
      await this.remote(nodeId, "/agent-delegations/workspaces/prepare", { project: hint, branch, commit, source: mainBranch(row.id), ...code }, made ? unpackTimeout(file, WORKSPACE_TIMEOUT_MS) : undefined, "upload" in code);
    });
  }

  // 다른 컴퓨터의 작업이 끝난 뒤, 그쪽에 새로 생긴 커밋을 이 저장소로 가져온다. 커밋하지 않은 파일을 돌려준다.
  private async fetchChanges(nodeId: string, project: { name: string; path: string }, branch: string, since: string | null): Promise<string[]> {
    // 옛 버전은 저장소를 맞추라고 답하지만, 맞춰도 풀리지 않는다.
    const { dirty, bundle, upload, size } = await this.remote(nodeId, "/agent-delegations/workspaces/changes", { project: await projectHint(project, undefined), branch, since, chunked: true }, COLLECT_TIMEOUT_MS, true)
      .catch((error: unknown) => { throw messageOf(error).includes("(최대 40MB)") ? tooBigForLegacy() : error; }) as TaskChanges;
    if (upload || bundle) await withBundleFile(async (file) => {
      if (upload) await fetchBundle(this.dependencies.federation, nodeId, { upload, size: size! }, file); else fs.writeFileSync(file, Buffer.from(bundle!, "base64"), { mode: 0o600 });
      await importBranch(project.path, branch, file);
    });
    return dirty;
  }

  private async remote(nodeId: string, path: string, body: unknown, timeoutMs = WORKSPACE_TIMEOUT_MS, current = false): Promise<unknown> {
    const reply = await this.dependencies.federation.request(nodeId, path, "POST", body, timeoutMs);
    let value: unknown = {};
    try { value = JSON.parse(Buffer.from(reply.body).toString("utf8")); } catch { /* 옛 버전은 화면 HTML을 돌려준다. */ }
    // current는 옛 버전이 아닌 것을 이미 아는 때다. 이유 없는 답은 중간의 프록시가 한 것이다.
    if (reply.status !== 200) throw replyError(value, current ? { text: phrase("그 컴퓨터가 HTTP {status}(으)로 답했습니다."), values: { status: reply.status } } : { text: phrase("그 컴퓨터의 WAM 업데이트가 필요합니다.") });
    return value;
  }

  // 이번 시도로 보낸 기록을 찾는다.
  private findSent(task: TaskRow): { id: string; chat: number | null } | undefined {
    return this.dependencies.database.prepare("SELECT id, target_chat_id AS chat FROM delegations WHERE idempotency_key = ? UNION ALL SELECT id, remote_chat_id AS chat FROM remote_delegations WHERE idempotency_key = ?")
      .get(requestKey(task, 0), requestKey(task, 0)) as { id: string; chat: number | null } | undefined;
  }

  // 실행 중인 작업의 상태를 확인한다. 끝났으면 코드를 합치고, 멈췄으면 다시 맡길 수 있는지 본다.
  private async collect(row: OrchestrationRow, task: TaskRow): Promise<void> {
    const { database } = this.dependencies;
    if (!task.delegation_id) {
      // 보내는 도중 서버가 꺼졌던 작업. 이미 보냈으면 이어서 확인하고, 아니면 다시 시작한다.
      const sent = this.findSent(task);
      this.updateTask(task, sent ? { delegation_id: sent.id, chat_id: sent.chat } : { status: "waiting", attempt: task.attempt - 1 });
      return;
    }
    let view: DelegationView;
    try { view = await this.dependencies.status(task.delegation_id) as DelegationView; } catch (error) { return this.failTask(task, errorValue(error)); }
    const { delegation } = view;
    if (delegation.target_chat_id && delegation.target_chat_id !== task.chat_id) this.updateTask(task, { chat_id: delegation.target_chat_id });
    if (delegation.status === "failed") return this.recover(row, this.task(row.id, task.key)!, delegation.error ?? phrase("작업이 실패했습니다."), false);
    if (delegation.status === "completed") {
      // 오류로 끝난 작업은 하다 만 것이라 합치지 않고, 멈춘 작업처럼 다시 맡기거나 실패로 둔다(#400).
      const { answer, error } = delegatedOutcome(view.result);
      if (error !== undefined) return this.recover(row, this.task(row.id, task.key)!, endedWithError(error), false);
      if (task.turn === 0 || !task.result) this.updateTask(task, { result: answer });
      const key = taskId(task); if (task.node_id && (this.integrateAfter.get(key) ?? 0) > this.now()) return;
      try { await this.integrate(row, this.task(row.id, task.key)!); this.integrateAfter.delete(key); } catch (failure) { this.integrateAfter.set(key, this.now() + ROUTE_RETRY_MS); throw failure; }
      return;
    }
    // 연결이 끊긴 컴퓨터에서는 작업이 계속되고 있을 수 있어 다른 곳에 다시 맡기지 않는다.
    if (delegation.offline_since) { this.updateTask(task, { note: view.note ?? phrase("컴퓨터 연결이 끊겼습니다. 다시 연결되면 이어서 확인합니다.") }); return; }
    const attention = task.node_id ? delegation.attention : chatAttention(database, task.chat_id);
    if (attention === "rate_limited") return this.leaveLimited(row, task);
    if (attention === "approval") { this.updateTask(task, { note: phrase("권한 요청에 답을 기다립니다.") }); return; }
    if (task.note) this.updateTask(task, { note: null });
  }

  // 한도가 끝난 작업을 다른 계정이나 컴퓨터로 옮긴다. 옮길 곳이 없으면 초기화를 기다린다.
  private async leaveLimited(row: OrchestrationRow, task: TaskRow): Promise<void> {
    const options = JSON.parse(task.options_json) as TaskOptions;
    const note = phrase("계정 한도가 끝나 초기화를 기다립니다.");
    if ((this.retryAfter.get(taskId(task)) ?? 0) > this.now()) return;
    this.retryAfter.set(taskId(task), this.now() + ROUTE_RETRY_MS);
    if (!this.canRerun(row, task, options) || !this.enabled(row.source_chat_id!)) { this.updateTask(task, { note }); return; }
    const route = JSON.parse(task.route_json!) as WorkRouteResult;
    const avoid = [...this.avoid.get(taskId(task)) ?? [], { computerId: route.computerId, provider: route.provider, accountId: route.accountId }];
    try {
      const project = this.dependencies.database.prepare("SELECT name, path FROM projects WHERE id = ?").get(row.project_id) as { name: string; path: string };
      await this.findPlace(row, project, options, avoid, undefined, false);
    } catch { this.updateTask(task, { note }); return; }
    this.avoid.set(taskId(task), avoid);
    await this.stopChat(task);
    this.retryAfter.delete(taskId(task));
    this.updateTask(task, { status: "waiting", resume_node: task.node_id ?? "", delegation_id: null, note: phrase("한도가 끝나 다른 계정으로 옮깁니다.") });
  }

  // 전용 폴더에서만 일하는 작업은 다시 해도 안전하다. 배포처럼 바깥에 영향을 주는 작업은 자동으로 다시 하지 않는다.
  private canRerun(row: OrchestrationRow, task: TaskRow, options: TaskOptions): boolean {
    return Boolean(row.base_commit) && !options.sideEffects && task.attempt < MAX_ATTEMPTS;
  }

  private async recover(row: OrchestrationRow, task: TaskRow, reason: Message, notStarted: boolean): Promise<void> {
    const options = JSON.parse(task.options_json) as TaskOptions;
    if (!this.canRerun(row, task, options)) return this.failTask(task, reason);
    // 오류를 남기고도 이어 가는 CLI가 있다. 같은 폴더를 둘이 고치지 않게 앞 채팅부터 멈춘다.
    if (!notStarted) await this.stopChat(task);
    this.retryAfter.set(taskId(task), this.now() + ROUTE_RETRY_MS);
    this.updateTask(task, { status: "waiting", delegation_id: null, resume_node: notStarted ? null : task.node_id ?? "", note: phrase("다시 맡깁니다. {reason}", { reason: typeof reason === "string" ? { text: reason } : reason }) });
  }

  // 끝난 작업의 커밋을 합치기용 브랜치에 모은다. 사용자의 작업 폴더는 건드리지 않는다.
  private async integrate(row: OrchestrationRow, task: TaskRow): Promise<void> {
    const { database, workspaces } = this.dependencies;
    if (!row.base_commit || !task.branch) return this.completeTask(task);
    const project = database.prepare("SELECT name, path FROM projects WHERE id = ?").get(row.project_id) as { name: string; path: string };
    let dirty: string[];
    if (task.node_id) dirty = await this.fetchChanges(task.node_id, project, task.branch, task.start_commit);
    else dirty = await uncommittedFiles(await workspaces.ensureTaskWorktree(row.project_id, task.branch, null));
    if (dirty.length && !task.commit_asked) {
      if (!this.updateTask(task, { commit_asked: 1 })) return;
      return this.followUp(row, task, `커밋하지 않은 파일이 있습니다: ${dirty.slice(0, 20).join(", ")}\n결과에 필요한 파일은 지금 브랜치(${task.branch})에 커밋하고, 필요 없는 파일은 지우세요. 다른 작업은 하지 마세요.`);
    }
    if (await branchCommit(project.path, task.branch)) {
      const integration = await workspaces.ensureTaskWorktree(row.project_id, mainBranch(row.id), null);
      const { conflicts } = await mergeBranch(integration, task.branch, `${task.title} (${task.key})`);
      if (conflicts.length) {
        if (task.conflict_rounds >= MAX_CONFLICT_ROUNDS) return this.failTask(task, phrase("다른 작업과 충돌해 합치지 못했습니다: {files}. 작업 결과는 {branch} 브랜치에 있습니다.", { files: conflicts.slice(0, 10).join(", "), branch: task.branch! }));
        if (task.node_id) await this.prepareRemote(row, task, task.node_id, project, null, (await branchCommit(project.path, mainBranch(row.id)))!);
        if (!this.updateTask(task, { conflict_rounds: task.conflict_rounds + 1, note: phrase("다른 작업과 충돌해 맡은 에이전트가 정리합니다.") })) return;
        return this.followUp(row, task, `먼저 끝난 다른 작업과 같은 곳을 고쳐 충돌합니다: ${conflicts.join(", ")}\n이 폴더에서 \`git merge ${mainBranch(row.id)}\`를 실행하고, 양쪽 의도를 모두 살려 충돌을 해결한 뒤 관련 테스트를 확인하고 커밋하세요. 어느 쪽 의도인지 알 수 없으면 추측하지 말고 부모에게 질문하세요.`);
      }
    }
    this.completeTask(task, dirty.length ? phrase("커밋하지 않고 남은 파일: {files}", { files: dirty.slice(0, 10).join(", ") }) : null);
  }

  // 작업을 한 채팅에 이어서 시킨다.
  private async followUp(row: OrchestrationRow, task: TaskRow, text: string): Promise<void> {
    const turn = task.turn + 1;
    try {
      const sent = await this.dependencies.send({
        sourceChatId: row.source_chat_id, targetChatId: task.chat_id, prompt: `[WAM 오케스트레이션] ${text}`, idempotencyKey: requestKey(task, turn), ...(task.node_id ? { computer: task.node_id } : {}),
      }, {}) as DelegationView;
      if (!this.updateTask(task, { turn, delegation_id: sent.delegation.id })) await this.stopChat({ ...task, delegation_id: sent.delegation.id }); // 보내는 사이 취소했다.
    } catch (error) { this.failTask(task, task.branch ? phrase("이어서 시키지 못했습니다: {error}. 작업 결과는 {branch} 브랜치에 있습니다.", { error: errorValue(error), branch: task.branch }) : phrase("이어서 시키지 못했습니다: {error}", { error: errorValue(error) })); }
  }

  private buildPrompt(row: OrchestrationRow, task: TaskRow, resumed: boolean): string {
    const tasks = this.tasks(row.id);
    const before = dependencies(task).map((key) => tasks.find((item) => item.key === key)!).filter(Boolean);
    return [
      ...(resumed ? ["앞서 이 작업을 하던 에이전트가 도중에 멈췄습니다. 이 폴더의 커밋과 변경을 먼저 확인하고 이어서 끝내세요."] : []),
      task.prompt,
      ...before.map((item) => `## 먼저 끝난 작업: ${item.title}\n\n${(item.result ?? "").slice(0, 4_000)}`),
      [
        `---\n[WAM 오케스트레이션 안내] "${row.title}"을 나눈 작업 가운데 "${task.title}"입니다.`,
        ...(task.branch ? [
          `- 이 작업만 쓰는 폴더와 브랜치(${task.branch})입니다. 다른 폴더의 파일은 고치지 말고, 끝나면 바꾼 파일을 이 브랜치에 커밋하세요.`,
          "- 푸시, 브랜치 전환, 다른 브랜치로 합치기는 하지 않습니다. 합치는 일은 서버가 합니다.",
          "- 의존성 폴더가 없으면 lockfile에 맞춰 설치하세요.",
        ] : []),
        ...(tasks.length > 1 ? [`- 다른 에이전트가 맡은 작업이니 건드리지 마세요: ${tasks.filter((item) => item.key !== task.key).map((item) => item.title).join(", ")}`] : []),
        "- 마지막 답변에 바꾼 내용, 확인한 방법과 결과, 남은 문제를 적으세요.",
      ].join("\n"),
    ].join("\n\n");
  }

  // 더 진행할 작업이 없으면 끝낸다. 기다리는 작업은 앞선 작업이 실패해 시작할 수 없는 것만 남은 상태다.
  private async settle(id: string): Promise<void> {
    const row = this.find(id)!; const tasks = this.tasks(id);
    if (row.status !== "running") return;
    if (tasks.some((task) => task.status === "running") ) {
      // 연결이 끊긴 작업만 남아도 멈춘 것으로 본다.
      const moving = tasks.some((task) => task.status === "running" && !task.note);
      return this.markStall(row, !moving);
    }
    const states = new Map(tasks.map((task) => [task.key, task.status]));
    const blocked = (task: TaskRow): boolean => dependencies(task).some((key) => ["failed", "cancelled"].includes(states.get(key)!) || blocked(tasks.find((item) => item.key === key)!));
    const waiting = tasks.filter((task) => task.status === "waiting" && !blocked(task));
    if (waiting.length) return this.markStall(row, this.enabled(row.source_chat_id!));
    this.dependencies.database.prepare("UPDATE orchestrations SET status = 'completed', completed_at = ? WHERE id = ? AND status = 'running'").run(this.timestamp(), id);
    for (const task of tasks) { this.retryAfter.delete(taskId(task)); this.avoid.delete(taskId(task)); }
    await this.closeIntegration(row);
  }

  private markStall(row: OrchestrationRow, stalled: boolean): void {
    const { database } = this.dependencies;
    if (!stalled) { if (row.stalled_since) database.prepare("UPDATE orchestrations SET stalled_since = NULL, stall_notified_at = NULL WHERE id = ?").run(row.id); return; }
    if (!row.stalled_since) { database.prepare("UPDATE orchestrations SET stalled_since = ? WHERE id = ?").run(this.timestamp(), row.id); return; }
    if (row.stall_notified_at || this.now() - Date.parse(row.stalled_since) < STALL_NOTICE_MS) return;
    const notes = this.tasks(row.id).filter((task) => task.note && ["waiting", "running"].includes(task.status)).map((task) => `- ${task.title}: ${task.note}`);
    void this.tell(row.source_chat_id!, `[WAM 오케스트레이션] "${row.title}"이 나아가지 못하고 있습니다(orchestrationId: ${row.id}).\n\n${notes.join("\n")}\n\n사용자에게 알리세요. 기다리면 자동으로 이어지며, 그만두려면 web_agent_manager_update_orchestration으로 취소할 수 있습니다.`)
      .then((sent) => { if (sent) database.prepare("UPDATE orchestrations SET stall_notified_at = ? WHERE id = ?").run(this.timestamp(), row.id); });
  }

  // 합치기용 폴더는 치우고 브랜치는 남긴다.
  private async closeIntegration(row: OrchestrationRow): Promise<void> {
    if (!row.base_commit) return;
    try {
      const path = await this.dependencies.workspaces.ensureTaskWorktree(row.project_id, mainBranch(row.id), null);
      await this.dependencies.workspaces.removeWorktree(row.project_id, path);
    } catch (error) { console.warn("[web-agent-manager:orchestration]", "integration-cleanup-failed", { orchestrationId: row.id, error: messageOf(error) }); }
  }

  // 부모가 한가할 때 결과를 한 번 넣는다.
  private async report(id: string): Promise<void> {
    const { database } = this.dependencies;
    const row = this.find(id)!;
    if (row.status !== "completed" || row.reported_at || !row.source_chat_id || !this.isIdle(row.source_chat_id)) return;
    const tasks = this.tasks(id);
    const counts = (["completed", "failed", "cancelled", "waiting"] as const).map((status) => ({ status, count: tasks.filter((task) => task.status === status).length })).filter((item) => item.count);
    const labels = { completed: "완료", failed: "실패", cancelled: "취소", waiting: "시작 못 함" };
    const project = database.prepare("SELECT p.path, COALESCE(c.worktree_path, p.path) AS workspace FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?").get(row.source_chat_id) as { path: string; workspace: string };
    const branch = mainBranch(id);
    const merged = row.base_commit ? await branchCommit(project.path, branch) : null;
    const changed = merged && merged !== row.base_commit ? await changeSummary(project.path, row.base_commit!, merged) : "";
    const body = [`# ${row.title}`, ...(changed ? [`## 합친 변경\n\n\`\`\`\n${changed}\n\`\`\``] : []), ...tasks.map((task) => [
      `## ${task.title} (${task.key}) — ${labels[task.status as keyof typeof labels]}`,
      [placeLabel(task), task.chat_id ? `채팅 #${task.chat_id}` : "", task.branch ?? ""].filter(Boolean).join(" · "), task.error ? `오류: ${task.error}` : "", task.note ?? "", task.result ?? "",
    ].filter(Boolean).join("\n\n"))].join("\n\n");
    const file = writeChatAttachment(row.source_chat_id, project.path, project.workspace, `orchestration-${id.slice(0, 8)}-result.md`, body);
    const sent = await this.tell(row.source_chat_id, [
      `[WAM 오케스트레이션 결과] ${row.title} — ${counts.map((item) => `${labels[item.status]} ${item.count}개`).join(", ")} (orchestrationId: ${id})`,
      `작업별 결과(전체를 읽으세요):\n${file}`,
      ...(changed ? [`끝난 코드는 ${branch} 브랜치에 모았습니다. 지금 폴더에는 아직 들어오지 않았습니다. \`git diff ${row.base_commit!.slice(0, 12)}...${branch}\`로 검토하고 전체 테스트를 확인한 뒤 현재 브랜치에 합치세요. 사용자가 합치는 것까지 맡기지 않았으면 먼저 물어보세요.`] : []),
      ...(tasks.some((task) => task.status !== "completed") ? ["끝나지 못한 작업은 이유를 사용자에게 알리세요. 다시 하려면 web_agent_manager_update_orchestration의 retry를 쓰세요."] : []),
      "결과를 그대로 믿지 말고 중요한 부분은 직접 확인한 뒤 사용자의 언어로 정리해 주세요.",
    ].join("\n\n"));
    // 보내는 사이 사용자가 작업을 다시 시작했으면 다음에 끝날 때 새로 알린다.
    if (sent) database.prepare("UPDATE orchestrations SET reported_at = ? WHERE id = ? AND status = 'completed'").run(this.timestamp(), id);
  }

  // 현재 대화가 마지막으로 들은 안내와 설정이 다르면 한 번 알린다(#417, #435).
  private async notifySwitch(): Promise<void> {
    const { database, sessions } = this.dependencies;
    if (!sessions.sendPromptIfRunning) return;
    const pending = `SELECT id, account_id, provider_session_id, orchestration_enabled FROM chats
      WHERE status = 'running' AND delete_requested_at IS NULL AND orchestration_enabled <> (orchestration_notified_at IS NOT NULL)`;
    const rows = database.prepare(pending).all() as Array<{ id: number; account_id: number | null; provider_session_id: string | null; orchestration_enabled: number }>;
    for (const { id, account_id: account, provider_session_id: session, orchestration_enabled: enabled } of rows) {
      if (this.notifying.has(id) || !this.isIdle(id)) continue;
      const text = enabled
        ? "[WAM 오케스트레이션] 사용자가 이 채팅의 오케스트레이션을 켰습니다. 앞으로 따로 할 수 있는 부분이 둘 이상인 큰 작업은 web_agent_manager_start_orchestration으로 여러 공급자와 컴퓨터에 나눠 맡기세요. 이때 CLI에 들어 있는 하위 에이전트(Agent, Task 등)를 대신 쓰지 마세요. 작은 작업은 직접 하세요. 지금은 할 일이 없으니 \"확인했습니다\"라고만 답하세요."
        : "[WAM 오케스트레이션] 사용자가 이 채팅의 오케스트레이션을 껐습니다. 앞서 받은 오케스트레이션 규칙은 더 따르지 않아도 됩니다. 큰 작업은 CLI에 들어 있는 하위 에이전트를 써도 됩니다. 이 메시지에는 짧게만 답하세요.";
      // 대기열에서 차례가 올 때도 같은 대화에 같은 안내가 필요한지 확인한다.
      const allowed = () => Boolean(database.prepare(pending + " AND id = ? AND account_id IS ? AND provider_session_id IS ? AND orchestration_enabled = ?")
        .get(id, account, session, enabled));
      this.notifying.add(id);
      try {
        if (!allowed() || !await sessions.sendPromptIfRunning(id, text, null, allowed)) continue;
        const at = enabled ? this.timestamp() : null;
        // 대화 번호를 모르고 보냈으면, 그사이 처음 알게 된 번호는 같은 대화다.
        const changed = database.prepare("UPDATE chats SET orchestration_notified_at = ? WHERE id = ? AND account_id IS ? AND provider_session_id IS COALESCE(?, provider_session_id)")
          .run(at, id, account, session).changes;
        // 전송을 마치기 전에 계정을 바꿨으면 안내를 받은 옛 대화에 적는다.
        if (!changed && session) database.prepare("UPDATE chat_account_sessions SET orchestration_notified_at = ? WHERE chat_id = ? AND provider_session_id = ?")
          .run(at, id, session);
      } catch (error) {
        console.warn("[web-agent-manager:orchestration]", "오케스트레이션 설정을 알리지 못했습니다", { chatId: id, error: messageOf(error) });
      } finally { this.notifying.delete(id); }
    }
  }

  private async tell(chatId: number, text: string): Promise<boolean> {
    if (!this.dependencies.sessions.sendPromptIfRunning) return false;
    try { return await this.dependencies.sessions.sendPromptIfRunning(chatId, text, null); } catch (error) {
      // 입력을 시도한 뒤의 실패는 이미 들어갔을 수 있어 다시 보내지 않는다.
      console.warn("[web-agent-manager:orchestration]", "tell-failed", { chatId, error: messageOf(error) });
      return true;
    }
  }

  private isIdle(chatId: number): boolean { return isChatIdle(this.dependencies.database, chatId); }

  private async cancel(id: string): Promise<unknown> {
    const row = this.find(id)!;
    this.dependencies.database.prepare("UPDATE orchestrations SET status = 'cancelled', completed_at = ? WHERE id = ? AND status = 'running'").run(this.timestamp(), id);
    for (const task of this.tasks(id)) if (["waiting", "running"].includes(task.status)) await this.cancelTask(id, task.key);
    if (row.status === "running") await this.closeIntegration(row);
    return this.view(id);
  }

  private async cancelTask(id: string, key: string): Promise<unknown> {
    const task = this.task(id, key);
    if (!task) throw new TextError("작업을 찾을 수 없습니다: {key}", { key });
    if (!["waiting", "running"].includes(task.status)) return this.view(id);
    this.updateTask(task, { status: "cancelled", completed_at: this.timestamp(), note: null });
    if (task.status === "running") await this.stopChat(task);
    return this.view(id);
  }

  // 이 작업이 만든 채팅만 멈춘다. 사용자가 직접 쓰기 시작한 채팅은 건드리지 않는다.
  private async stopChat(task: TaskRow): Promise<void> {
    try {
      if (task.node_id) {
        // 다른 컴퓨터의 채팅은 맡긴 기록으로 멈춘다. 답을 못 받아 채팅 번호를 몰라도 나중에 닫히고, 사용자가 이어 쓰는 채팅은 그대로 둔다. 답이 늦은 컴퓨터를 끝없이 기다리지는 않는다.
        const delegationId = task.delegation_id ?? this.findSent(task)?.id;
        if (delegationId && !await Promise.race([this.dependencies.stopRemote(delegationId), new Promise<boolean>((resolve) => { setTimeout(resolve, STOP_WAIT_MS, true).unref(); })])) throw new Error("그 컴퓨터의 채팅을 닫지 못했습니다.");
        return;
      }
      if (!task.chat_id) return;
      await closeDelegated(this.dependencies.database, this.dependencies.sessions, task.chat_id);
    } catch (error) { console.warn("[web-agent-manager:orchestration]", "stop-failed", { chatId: task.chat_id, error: messageOf(error) }); }
  }

  private retryTask(id: string, key: string): void {
    const task = this.task(id, key);
    if (!task || !["failed", "cancelled"].includes(task.status)) throw new TextError("실패했거나 취소한 작업만 다시 할 수 있습니다: {key}", { key });
    this.retryAfter.delete(taskId(task));
    this.updateTask(task, { status: "waiting", delegation_id: null, resume_node: task.branch && task.chat_id ? task.node_id ?? "" : null, error: null, note: null, completed_at: null });
  }

  private reopen(id: string): void {
    this.dependencies.database.prepare("UPDATE orchestrations SET status = 'running', completed_at = NULL, reported_at = NULL, stalled_since = NULL, stall_notified_at = NULL WHERE id = ? AND status = 'completed'").run(id);
  }

  private completeTask(task: TaskRow, note: Message | null = null): void { this.updateTask(task, { status: "completed", completed_at: this.timestamp(), note, error: null }); }
  private failTask(task: TaskRow, error: Message): void { this.updateTask(task, { status: "failed", completed_at: this.timestamp(), error, note: null }); }

  private requireEnabled(chatId: number): void {
    if (!this.enabled(chatId)) throw new Error("이 채팅은 오케스트레이션이 꺼져 있어 작업을 나눠 맡길 수 없습니다. 직접 하거나, 필요하면 채팅의 상세 정보에서 오케스트레이션을 켜 달라고 사용자에게 말하세요.");
  }
  private requireSource(params: Record<string, unknown>): number {
    const chatId = Number(params.sourceChatId);
    if (!this.dependencies.database.prepare("SELECT 1 FROM chats WHERE id = ? AND delete_requested_at IS NULL").get(chatId)) throw new Error("작업을 나누는 채팅 번호(sourceChatId)가 필요합니다.");
    this.requireEnabled(chatId);
    return chatId;
  }
  private requireOwned(params: Record<string, unknown>): OrchestrationRow {
    const row = this.find(String(params.orchestrationId ?? ""));
    if (!row || (params.sourceChatId !== undefined && Number(params.sourceChatId) !== row.source_chat_id)) throw new Error("이 채팅에서 나눠 맡긴 작업이 아닙니다.");
    return row;
  }

  // 도구와 화면에 돌려줄 전체 상황.
  private view(id: string, resultLength = RESULT_PREVIEW): { orchestration: Record<string, unknown> } {
    const row = this.find(id)!;
    const question = this.dependencies.database.prepare("SELECT id, question FROM delegation_questions WHERE delegation_id = ? AND status = 'open' UNION ALL SELECT question_id, question FROM remote_delegations WHERE id = ? AND question_id IS NOT NULL LIMIT 1");
    return { orchestration: {
      id, title: row.title, status: row.status, sourceChatId: row.source_chat_id, enabled: row.source_chat_id ? this.enabled(row.source_chat_id) : false, branch: row.base_commit ? mainBranch(id) : null, createdAt: row.created_at, completedAt: row.completed_at,
      tasks: this.tasks(id).map((task) => {
        const route = task.route_json ? JSON.parse(task.route_json) as WorkRouteResult : null;
        const open = task.status === "running" ? question.get(task.delegation_id, task.delegation_id) as { id: string; question: string } | undefined : undefined;
        return {
          key: task.key, title: task.title, status: task.status, dependsOn: dependencies(task), attempt: task.attempt, note: task.note, error: task.error, messageText: savedText(task.message_text, task.error || task.note), branch: task.branch,
          computer: task.attempt ? task.node_name ?? phrase("이 컴퓨터") : null, nodeId: task.node_id, chatId: task.chat_id, provider: route?.provider ?? null, providerLabel: route?.providerLabel ?? null, model: route?.modelLabel ?? null, account: route?.accountLabel ?? null, reasons: route?.reasons ?? [], reasonTexts: route?.reasonTexts,
          question: open ?? null, result: task.result ? task.result.slice(0, resultLength) : null, startedAt: task.started_at, completedAt: task.completed_at,
        };
      }),
    } };
  }

  private insertTasks(id: string, tasks: ReturnType<typeof parseTasks>): void {
    const { database } = this.dependencies;
    const offset = this.tasks(id).length;
    const insert = database.prepare("INSERT INTO orchestration_tasks(orchestration_id, key, position, title, prompt, depends_json, options_json, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting')");
    tasks.forEach((task, index) => insert.run(id, task.key, offset + index, task.title, task.prompt, JSON.stringify(task.dependsOn), JSON.stringify(task.options)));
  }
  private find(id: string): OrchestrationRow | undefined { return this.dependencies.database.prepare("SELECT * FROM orchestrations WHERE id = ?").get(id) as OrchestrationRow | undefined; }
  private tasks(id: string): TaskRow[] { return this.dependencies.database.prepare("SELECT * FROM orchestration_tasks WHERE orchestration_id = ? ORDER BY position").all(id) as TaskRow[]; }
  private task(id: string, key: string): TaskRow | undefined { return this.dependencies.database.prepare("SELECT * FROM orchestration_tasks WHERE orchestration_id = ? AND key = ?").get(id, key) as TaskRow | undefined; }
  // 보내거나 확인하는 사이 취소·다시 하기가 들어올 수 있어, 읽었을 때와 상태가 같을 때만 고친다.
  private updateTask(task: TaskRow, { note, error, ...rest }: Partial<Omit<TaskRow, "note" | "error">> & { note?: Message | null; error?: Message | null }): boolean {
    // note와 error는 함께 쓰지 않아 틀과 값은 한 칸에 둔다.
    const message = error ?? note; const values: Partial<TaskRow> = { ...rest };
    if (note !== undefined) values.note = note && plainText(note);
    if (error !== undefined) values.error = error && plainText(error);
    if (note !== undefined || error !== undefined) values.message_text = message && typeof message !== "string" ? JSON.stringify(message) : null;
    const keys = Object.keys(values);
    return this.dependencies.database.prepare(`UPDATE orchestration_tasks SET ${keys.map((key) => `${key} = ?`).join(", ")} WHERE orchestration_id = ? AND key = ? AND status = ? AND attempt = ?`)
      .run(...keys.map((key) => values[key as keyof TaskRow] ?? null), task.orchestration_id, task.key, task.status, task.attempt).changes > 0;
  }
  private timestamp(): string { return new Date(this.now()).toISOString(); }
}

// 자식이 사람이나 한도를 기다리느라 멈췄는지 본다.
export function chatAttention(database: AppDatabase, chatId: number | null): "rate_limited" | "approval" | null {
  if (!chatId) return null;
  if (database.prepare("SELECT 1 FROM rate_limit_waits WHERE chat_id = ?").get(chatId)) return "rate_limited";
  return database.prepare("SELECT 1 FROM approvals WHERE chat_id = ? AND status = 'pending'").get(chatId) ? "approval" : null;
}

function dependencies(task: TaskRow): string[] { return JSON.parse(task.depends_json) as string[]; }
function taskId(task: TaskRow): string { return `${task.orchestration_id}:${task.key}`; }
function requestKey(task: TaskRow, turn: number): string { return `orchestration:${task.orchestration_id}:${task.key}:${task.attempt}:${turn}`; }
function messageOf(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function placeLabel(task: TaskRow): string {
  const route = task.route_json ? JSON.parse(task.route_json) as WorkRouteResult : null;
  return route ? `${route.computerName} · ${route.providerLabel} ${route.modelLabel} · ${route.accountLabel} 계정` : "";
}
