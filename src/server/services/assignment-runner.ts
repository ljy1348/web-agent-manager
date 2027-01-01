import crypto from "node:crypto";
import type { AuthUser, Provider } from "../../shared/types";
import { writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";
import { buildPrompt, commitPrompt, packagePrompt, parsePlanState, planPrompt, reminderPrompt, verifyPrompt, type PromptContext } from "./assignment-prompts";
import { AI_POLICIES, ASSIGNMENT_TYPES, closeTime, DELIVERABLES, parseChecklist, parsePolicy, parseTimes, type AssignmentSettings } from "./assignment-settings";
import { parseVerdict, type Verdict } from "./goal-loop";
import type { Notifier } from "./notifier";
import { isChatIdle } from "./orchestration";
import type { SessionManager } from "./session-manager";
import { withBundleFile } from "./code-bundles";
import { exportHead, headCommit, hideManagedFiles, repositoryPrefix, uncommittedFiles } from "./task-workspaces";
import type { DockerState } from "../../shared/work-routing";
import { placeOptions, readVerification, stopVerifications, type Computer, type DelegationState, type TurnOutcome, type VerificationRequest } from "./verification-tasks";
import { TextError, errorValue, savedText, storedDetail } from "../core/text-error";
import { joinTexts, phrase, plainText, type LocalizedText, type Message } from "../../shared/i18n";

const log = createLogger("assignment");
const MAX_TASK = 60_000;
// 채팅이 쉬고 있는데 이만큼 지나도 답이 끝난 기록이 없으면 중단된 것으로 본다.
const STALL_MS = 3 * 60_000;
const MAX_ROUNDS = 10;
const MAX_COMMIT_ASKS = 2;
const LOCAL_NAME = phrase("이 컴퓨터");

type Phase = "plan" | "build" | "verify" | "package";
type Step = "sending" | "working" | "waiting";
export type AssignmentStatus = "running" | "done" | "expired" | "stopped" | "failed";
// 한 컴퓨터에서 한 확인. place가 빈 글이면 이 컴퓨터다.
interface Check { key: string; place: string; name: string; state: "pending" | "running" | "done" | "skipped"; delegationId: string | null; chatId: number | null; verdict: Verdict | null; report: string; idleSince: number | null }
interface AssignmentRow {
  id: string; chat_id: number; task: string; settings_json: string; started_at: string; deadline_at: string; wrap_up_at: string; phase: Phase; step: Step; status: AssignmentStatus;
  round: number; prompt: string; prompt_at: string | null; idle_since: string | null; reminded: number; commit_asks: number; plan: string; checks_json: string; report: string; summary: string; detail: string; detail_text: string | null; created_by: number | null; ended_at: string | null;
}
export interface AssignmentView {
  id: string; task: string; settings: AssignmentSettings; startedAt: string; deadlineAt: string; wrapUpAt: string; phase: Phase; step: Step; status: AssignmentStatus; round: number;
  plan: string; checks: Array<Pick<Check, "place" | "name" | "state" | "chatId" | "verdict" | "report">>; report: string; summary: string; detail: string; detailText?: LocalizedText; endedAt: string | null;
}

interface Dependencies {
  database: AppDatabase;
  sessions: Partial<Pick<SessionManager, "stop" | "deliverPromptIfRunning" | "sendPrompt">>;
  notifications?: Notifier;
  finishedTurn(chatId: number, prompt: string, since: string): TurnOutcome | null;
  // since를 주면 그 뒤에 띄운 명령의 결과도 기다린다(#359).
  hasOpenWork(chatId: number, since?: string | null): boolean;
  // 커밋한 코드를 새 폴더에 받아 확인할 채팅을 연다. 같은 키로 다시 부르면 이미 연 것을 돌려준다.
  startVerification(request: VerificationRequest): Promise<unknown>;
  verificationStatus(delegationId: string): Promise<unknown>;
  // 다른 컴퓨터에서 연 확인 채팅을 닫는다.
  stopVerification?(delegationId: string): Promise<void>;
  computers(): Promise<Computer[]>;
  docker(place: string): Promise<DockerState | null>;
  validateProvider(provider: unknown): asserts provider is Provider;
  defaultJudge(provider: Provider): Provider;
  // 과제를 시작한 뒤의 대화를 비밀값을 가려 글로 만든다. 옮길 대화가 없으면 null이다.
  transcript(chatId: number, since: string): string | null;
  attach(chatId: number, filename: string, content: string): string;
  now?: () => number;
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);
const newCheck = (place: string, name: string, report = ""): Check => ({ key: crypto.randomUUID(), place, name, state: "pending", delegationId: null, chatId: null, verdict: null, report, idleSince: null });

// 제한시간이 있는 과제를 계획·구현·확인·제출 준비로 나눠 진행한다(#211). 확인은 새로 받은 코드로 다른 채팅이 한다.
export class AssignmentService {
  private readonly advancing = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly dependencies: Dependencies) { this.now = dependencies.now ?? Date.now; }

  latest(chatId: number): AssignmentView | null {
    const row = this.dependencies.database.prepare("SELECT * FROM assignment_runs WHERE chat_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(chatId) as AssignmentRow | undefined;
    return row ? this.view(row) : null;
  }

  // 시작 화면에 보여 줄 종류별 기본값과 확인할 수 있는 컴퓨터.
  async options(): Promise<unknown> {
    const saved = this.dependencies.database.prepare("SELECT type, settings_json FROM assignment_presets").all() as Array<{ type: string; settings_json: string }>;
    return {
      types: ASSIGNMENT_TYPES.map((type) => ({ ...type, ...JSON.parse(saved.find((item) => item.type === type.id)?.settings_json ?? "{}") as object })),
      deliverables: DELIVERABLES, aiPolicies: AI_POLICIES, ...await placeOptions(this.dependencies),
    };
  }

  async start(chatId: number, input: Record<string, unknown>, user: AuthUser): Promise<AssignmentView> {
    const { database } = this.dependencies;
    const chat = database.prepare("SELECT provider, status FROM chats WHERE id = ? AND delete_requested_at IS NULL").get(chatId) as { provider: Provider; status: string } | undefined;
    if (!chat) throw new TextError("채팅을 찾을 수 없습니다.", {}, 404);
    if (chat.status !== "running") throw new TextError("터미널을 시작한 뒤 다시 눌러주세요.");
    const task = typeof input.task === "string" ? input.task.trim() : "";
    if (!task || task.length > MAX_TASK) throw new TextError("과제 내용을 1자 이상 {max}자 이하로 적어주세요.", { max: MAX_TASK.toLocaleString() });
    const aiPolicy = parsePolicy(input.aiPolicy);
    const { type, checks, deliverables } = parseChecklist(input);
    const times = parseTimes(input, this.now());
    const judge: unknown = input.judgeProvider || this.dependencies.defaultJudge(chat.provider);
    this.dependencies.validateProvider(judge);
    const places = [...new Set(Array.isArray(input.places) ? input.places.map(String) : [""])];
    const known = places.some(Boolean) ? (await this.dependencies.computers()).map((item) => item.id) : [];
    if (!places.length || places.some((place) => place && !known.includes(place))) throw new TextError("확인할 컴퓨터를 골라주세요.");
    if (this.running(chatId) || database.prepare("SELECT 1 FROM goal_runs WHERE chat_id = ? AND status = 'running'").get(chatId)) throw new TextError("이 채팅에서 이미 과제나 목표 반복을 진행하고 있습니다.", {}, 409);
    const settings: AssignmentSettings = { type: type.id, typeLabel: type.label, checks, deliverables, aiPolicy, judgeProvider: judge, places, reviewPlan: input.reviewPlan === true, docker: input.docker === undefined ? type.docker : input.docker === true };
    if (input.saveDefaults === true) {
      database.prepare("INSERT INTO assignment_presets(type, settings_json) VALUES (?, ?) ON CONFLICT(type) DO UPDATE SET settings_json = excluded.settings_json, updated_at = CURRENT_TIMESTAMP").run(type.id, JSON.stringify({ checks, deliverables, docker: settings.docker }));
    }
    const id = crypto.randomUUID();
    database.prepare("INSERT INTO assignment_runs(id, chat_id, task, settings_json, started_at, deadline_at, wrap_up_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, chatId, task, JSON.stringify(settings), this.timestamp(times.startedAt), this.timestamp(times.deadlineAt), this.timestamp(times.wrapUpAt), user.id);
    writeAudit(database, user.id, "chat.assignment.start", "chat", chatId, { assignmentId: id, type: type.id, places: places.length, judgeProvider: judge });
    void this.advanceAll().catch(() => undefined);
    return this.view(this.find(id)!);
  }

  // 계획을 받아들이거나 멈춘 과제를 이어서 한다. addMinutes가 있으면 지금부터 그만큼 마감을 다시 잡는다.
  resume(chatId: number, input: Record<string, unknown>, user: AuthUser): AssignmentView {
    const { database } = this.dependencies;
    const latest = database.prepare("SELECT * FROM assignment_runs WHERE chat_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(chatId) as AssignmentRow | undefined;
    if (!latest || latest.status === "done") throw new TextError("이어서 할 과제가 없습니다.", {}, 404);
    if (latest.status === "running") {
      if (latest.step !== "waiting") throw new TextError("이미 진행하고 있습니다.", {}, 409);
      this.update(latest.id, { phase: "build", step: "sending", commit_asks: 0, idle_since: null });
    } else {
      const chat = database.prepare("SELECT status FROM chats WHERE id = ? AND delete_requested_at IS NULL").get(chatId) as { status: string } | undefined;
      if (chat?.status !== "running") throw new TextError("터미널을 시작한 뒤 다시 눌러주세요.");
      if (database.prepare("SELECT 1 FROM goal_runs WHERE chat_id = ? AND status = 'running'").get(chatId)) throw new TextError("이 채팅에서 목표 반복을 진행하고 있습니다.", {}, 409);
      const times = input.addMinutes ? parseTimes({ minutes: input.addMinutes }, this.now()) : null;
      if (!times && Date.parse(latest.deadline_at) <= this.now()) throw new TextError("마감 시각이 지났습니다. 시간을 늘려 이어서 해주세요.");
      const verifying = latest.phase === "verify";
      database.prepare(`UPDATE assignment_runs SET status = 'running', step = ?, checks_json = '[]', idle_since = NULL, prompt_at = NULL, commit_asks = 0, detail = '', detail_text = NULL, ended_at = NULL${times ? ", deadline_at = ?, wrap_up_at = ?, reminded = 0" : ""} WHERE id = ? AND status <> 'running'`)
        .run(verifying ? "working" : "sending", ...(times ? [this.timestamp(times.deadlineAt), this.timestamp(times.wrapUpAt)] : []), latest.id);
    }
    writeAudit(database, user.id, "chat.assignment.resume", "chat", chatId, { assignmentId: latest.id, phase: latest.phase });
    void this.advanceAll().catch(() => undefined);
    return this.latest(chatId)!;
  }

  // 다음 단계를 멈춘다. 작업 채팅이 하던 일은 끊지 않고, 확인만 하던 채팅은 닫는다.
  async stop(chatId: number, user: AuthUser | null, detail: Message = phrase("사용자가 멈췄습니다.")): Promise<AssignmentView | null> {
    const row = this.running(chatId);
    if (row) {
      this.update(row.id, { status: "stopped", ...storedDetail(detail), ended_at: this.timestamp() });
      writeAudit(this.dependencies.database, user?.id ?? null, "chat.assignment.stop", "chat", chatId, { assignmentId: row.id, phase: row.phase });
      await this.stopChecks(this.checks(row));
    }
    return this.latest(chatId);
  }

  transcript(chatId: number): string {
    const latest = this.latest(chatId);
    const text = latest && this.dependencies.transcript(chatId, latest.startedAt);
    if (!text) throw new TextError("내려받을 대화가 없습니다.", {}, 404);
    return text;
  }

  async advanceAll(): Promise<void> {
    const rows = this.dependencies.database.prepare("SELECT id FROM assignment_runs WHERE status = 'running'").all() as Array<{ id: string }>;
    await Promise.all(rows.map(async ({ id }) => {
      if (this.advancing.has(id)) return;
      this.advancing.add(id);
      try { await this.advance(this.find(id)!); } catch (error) { this.finish(id, "failed", errorValue(error)); } finally { this.advancing.delete(id); }
    }));
  }

  private async advance(row: AssignmentRow): Promise<void> {
    const { database } = this.dependencies;
    const chat = database.prepare("SELECT c.status, c.busy, c.delete_requested_at, COALESCE(c.worktree_path, p.path) AS workspace FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?").get(row.chat_id) as { status: string; busy: number; delete_requested_at: string | null; workspace: string } | undefined;
    if (!chat || chat.delete_requested_at) return this.finish(row.id, "stopped", phrase("채팅을 지워 멈췄습니다."));
    if (["stopped", "stopping", "error"].includes(chat.status)) return this.finish(row.id, "stopped", phrase("채팅이 종료되어 멈췄습니다. 터미널을 시작한 뒤 이어서 할 수 있습니다."));
    if (row.phase === "verify") return this.verify(row, chat.workspace);
    if (this.now() >= Date.parse(row.deadline_at)) return this.finish(row.id, "expired", phrase("마감 시각이 지났습니다. 채팅이 하던 일은 끊지 않았습니다."));
    // 한도에 걸리면 풀릴 때까지 기다린다. 한도 알림은 따로 가고, 풀리면 채팅이 이어서 한다.
    if (!isChatIdle(database, row.chat_id) || this.hasQueued(row.chat_id) || this.dependencies.hasOpenWork(row.chat_id, row.step === "working" ? row.prompt_at : null)) {
      if (row.idle_since) this.update(row.id, { idle_since: null });
      return this.remind(row, Boolean(chat.busy));
    }
    if (row.step === "sending") { if (row.phase === "build") await hideManagedFiles(chat.workspace); return this.sendPhase(row); }
    const turn = this.dependencies.finishedTurn(row.chat_id, row.prompt, row.prompt_at!); const answer = turn?.answer ?? null;
    // 계획에 답을 기다리는 동안 채팅이 다시 답했으면 새 계획으로 본다.
    if (row.step === "waiting") {
      if (answer === null || answer === row.plan) return;
      if (parsePlanState(answer) === "go") this.update(row.id, { plan: answer, phase: "build", step: "sending" });
      else if (parsePlanState(answer) === "question") { this.update(row.id, { plan: answer }); this.askUser(row); }
      return;
    }
    if (answer === null) {
      if (!row.idle_since) this.update(row.id, { idle_since: this.timestamp() });
      // 한도 대기나 이어 하기가 막 적히는 중일 수 있어 한 번 더 보고 멈춘다.
      else if (turn?.error) this.finish(row.id, "stopped", phrase("채팅이 오류로 멈췄습니다. 이어서 할 수 있습니다. {error}", { error: turn.error.slice(0, 500) }));
      else if (this.now() - Date.parse(row.idle_since) > STALL_MS) this.finish(row.id, "stopped", phrase("채팅이 답을 끝내지 않고 멈췄습니다. 채팅을 확인한 뒤 이어서 할 수 있습니다."));
      return;
    }
    if (row.phase === "plan") {
      const wait = parsePlanState(answer) === "question" || this.settings(row).reviewPlan;
      if (this.update(row.id, { plan: answer, idle_since: null, ...(wait ? { step: "waiting" } : { phase: "build", step: "sending" }) }) && wait) this.askUser(row);
      return;
    }
    if (row.phase === "package" && !row.commit_asks) this.update(row.id, { summary: answer });
    const managed = await hideManagedFiles(chat.workspace);
    const files = await headCommit(chat.workspace) ? await uncommittedFiles(chat.workspace) : null;
    if ((!files || files.length || managed.length) && row.commit_asks < MAX_COMMIT_ASKS) return this.send(row, commitPrompt(files, managed), { commit_asks: row.commit_asks + 1 });
    if (row.phase === "package") return this.complete(row, files ?? []);
    if (!files) return this.finish(row.id, "failed", phrase("커밋이 없어 확인하지 못했습니다. 커밋한 뒤 이어서 할 수 있습니다."));
    // 구현 마감이 지나도 한 번은 확인한다. 그 뒤로는 제출 준비 시간을 지킨다.
    if (this.now() >= closeTime(this.times(row)) || (row.round > 1 && this.now() >= Date.parse(row.wrap_up_at))) {
      const note = row.round > 1 ? `${row.report}\n\n(이 결과를 받고 고쳤지만, 시간이 없어 다시 확인하지 못했습니다.)` : "시간이 없어 다른 에이전트가 확인하지 못했습니다.";
      this.update(row.id, { phase: "package", step: "sending", report: note, commit_asks: 0, idle_since: null });
      return;
    }
    if (this.update(row.id, { phase: "verify", step: "working", checks_json: "[]", commit_asks: 0, idle_since: null })) await this.verify(this.find(row.id)!, chat.workspace);
  }

  private async createChecks(row: AssignmentRow): Promise<Check[]> {
    const { places } = this.settings(row);
    const names = new Map(places.some(Boolean) ? (await this.dependencies.computers().catch(() => [])).map((item) => [item.id, item.name]) : []);
    return places.map((place) => newCheck(place, place ? names.get(place) ?? phrase("연결된 컴퓨터") : LOCAL_NAME));
  }

  // 단계에 맞는 글을 보낸다. 제출 준비에서는 요청하면 가린 대화 기록을 함께 넘긴다.
  private async sendPhase(row: AssignmentRow): Promise<void> {
    const context = this.context(row);
    if (row.phase === "plan") return this.send(row, planPrompt(context));
    if (row.phase === "build") return this.send(row, buildPrompt(context));
    const text = context.settings.deliverables.includes("transcript") ? this.dependencies.transcript(row.chat_id, row.started_at) : null;
    return this.send(row, packagePrompt(context, text && this.dependencies.attach(row.chat_id, `ai-transcript-${row.id.slice(0, 8)}.md`, text)));
  }

  // 글을 한 번만 보낸다. 도중에 서버가 꺼져도 다시 보내지 않게 먼저 적고, 채팅이 바쁘면 다음 주기에 다시 한다.
  private async send(row: AssignmentRow, prompt: string, values: Partial<AssignmentRow> = {}): Promise<void> {
    const promptAt = this.timestamp();
    if (!this.update(row.id, { ...values, step: "working", prompt, prompt_at: promptAt, idle_since: null })) return;
    const delivered = await this.dependencies.sessions.deliverPromptIfRunning?.(row.chat_id, prompt, null, () => { const now = this.find(row.id); return now?.status === "running" && now.prompt_at === promptAt; });
    this.update(row.id, delivered ? { prompt: delivered } : { step: row.step, prompt: row.prompt, prompt_at: row.prompt_at, commit_asks: row.commit_asks });
  }

  // 구현 마감이 됐는데 아직 일하는 중이면 한 번 알린다. 하던 일을 끊지 않고 CLI가 받아 두게 한다.
  private async remind(row: AssignmentRow, busy: boolean): Promise<void> {
    if (row.phase !== "build" || row.step !== "working" || row.reminded || !busy || this.now() < Date.parse(row.wrap_up_at)) return;
    const blocked = this.dependencies.database.prepare("SELECT 1 FROM approvals WHERE chat_id = ? AND status = 'pending' UNION ALL SELECT 1 FROM rate_limit_waits WHERE chat_id = ?").get(row.chat_id, row.chat_id);
    if (blocked || !this.update(row.id, { reminded: 1 })) return;
    await this.dependencies.sessions.sendPrompt?.(row.chat_id, reminderPrompt(this.context(row)), null, { allowed: () => { const now = this.find(row.id); return now?.status === "running" && now.phase === "build" && now.step === "working"; } }).catch((error: unknown) => log.warn("reminder_failed", { assignmentId: row.id, error: messageOf(error) }));
  }

  // 컴퓨터마다 확인 채팅을 열고 결과를 모은다. 다른 컴퓨터에서 못 하면 이 컴퓨터에서 대신한다.
  private async verify(row: AssignmentRow, workspace: string): Promise<void> {
    const checks = this.checks(row);
    const save = (): boolean => this.update(row.id, { checks_json: JSON.stringify(checks) });
    // 멈췄다가 이어서 할 때는 처음부터 다시 확인한다.
    if (!checks.length) { checks.push(...await this.createChecks(row)); if (!save()) return; }
    const closing = this.now() >= closeTime(this.times(row));
    const open = checks.filter((check) => check.state === "pending" || check.state === "running");
    if (!closing) await Promise.all(open.map((check) => check.state === "pending" ? this.openCheck(row, check, workspace, save) : this.readCheck(check)));
    if (!closing && checks.every((check) => check.state === "skipped") && checks.every((check) => check.place)) {
      checks.push(newCheck("", LOCAL_NAME));
      save();
      return;
    }
    // 맡기는 사이 사용자가 멈췄으면 막 연 확인 채팅을 닫는다.
    if (!save()) return this.stopChecks(checks);
    if (!closing && checks.some((check) => check.state === "pending" || check.state === "running")) return;
    await this.stopChecks(checks);
    for (const check of checks) if (check.state === "pending" || check.state === "running") Object.assign(check, { state: "skipped", report: "시간 안에 확인을 끝내지 못했습니다." });
    const report = checks.map((check) => `### ${check.name}: ${check.verdict === "met" ? "통과" : check.verdict === "unmet" ? "문제 있음" : "확인하지 못함"}\n${check.report}`).join("\n\n");
    const again = checks.some((check) => check.verdict === "unmet") && this.now() < Date.parse(row.wrap_up_at) && row.round < MAX_ROUNDS;
    this.update(row.id, { checks_json: JSON.stringify(checks), report, idle_since: null, step: "sending", ...(again ? { phase: "build", round: row.round + 1 } : { phase: "package" }) });
  }

  private async openCheck(row: AssignmentRow, check: Check, workspace: string, save: () => boolean): Promise<void> {
    try {
      const sent = await withBundleFile(async (bundleFile) => { await exportHead(workspace, bundleFile); return this.dependencies.startVerification({
        chatId: row.chat_id, place: check.place, branch: `wam/${row.id.slice(0, 8)}/verify-${row.round}`, bundleFile,
        prompt: verifyPrompt(this.context(row), await repositoryPrefix(workspace)), provider: this.settings(row).judgeProvider, key: `assignment:${check.key}`,
        valid: () => { const now = this.find(row.id); return now?.status === "running" && now.phase === "verify" && now.round === row.round; },
      }); }) as DelegationState;
      Object.assign(check, { state: "running", delegationId: sent.delegation.id, chatId: sent.delegation.target_chat_id });
    } catch (error) {
      log.warn("verify_start_failed", { assignmentId: row.id, remote: Boolean(check.place), error: messageOf(error) });
      Object.assign(check, { state: "skipped", report: `확인을 시작하지 못했습니다. ${messageOf(error)}` });
    }
    save();
  }

  private async readCheck(check: Check): Promise<void> {
    const { response, error } = await readVerification(this.dependencies.database, check, (id) => this.dependencies.verificationStatus(id), this.now());
    if (response !== undefined) Object.assign(check, { state: "done", verdict: parseVerdict(response) ?? "question", report: response });
    else if (error) Object.assign(check, { state: "skipped", report: plainText(error) });
  }

  private async stopChecks(checks: Check[]): Promise<void> {
    await stopVerifications(this.dependencies.database, this.dependencies.sessions, checks, this.dependencies.stopVerification, (chatId, error) => log.warn("verify_stop_failed", { chatId, error: messageOf(error) }));
  }

  private complete(row: AssignmentRow, dirty: string[]): void {
    const checks = this.checks(row);
    const passed = checks.filter((check) => check.verdict === "met").map((check) => check.name);
    const lines = [
      checks.some((check) => check.verdict === "unmet") ? phrase("확인에서 나온 문제가 남았을 수 있습니다.") : passed.length ? phrase("{names}에서 확인을 통과했습니다.", { names: joinTexts(passed, ", ") }) : phrase("다른 에이전트가 확인하지 못했습니다."),
      ...(dirty.length ? [phrase("커밋하지 않은 파일이 {count}개 있습니다.", { count: dirty.length })] : []), phrase("제출은 직접 해주세요."),
    ];
    this.finish(row.id, "done", joinTexts(lines));
  }

  // 끝난 이유를 적고 한 번 알린다. 사용자가 이미 멈췄으면 덮어쓰지 않는다.
  private finish(id: string, status: Exclude<AssignmentStatus, "running">, reason: Message): void {
    if (!this.update(id, { status, ...storedDetail(reason), ended_at: this.timestamp() })) return;
    const row = this.find(id)!;
    log.info("ended", { assignmentId: id, chatId: row.chat_id, status, phase: row.phase, round: row.round });
    void this.stopChecks(this.checks(row).filter((check) => check.state === "running"));
    this.notify(row, status === "done" ? "assignment_done" : "assignment_stopped", status === "done" ? "과제 제출 준비 완료" : "과제 진행 멈춤", plainText(reason), `assignment:${id}:${status}:${row.ended_at}`);
  }

  private askUser(row: AssignmentRow): void {
    this.notify(row, "assignment_question", "과제 계획 확인", "계획을 보고 채팅에 답하거나 상세 정보에서 이대로 진행을 눌러주세요.", `assignment:${row.id}:plan:${this.now()}`);
  }

  private notify(row: AssignmentRow, event: string, heading: string, detail: string, key: string): void {
    const title = (this.dependencies.database.prepare("SELECT title FROM chats WHERE id = ?").get(row.chat_id) as { title: string | null } | undefined)?.title || `채팅 #${row.chat_id}`;
    void this.dependencies.notifications?.notify(key, event, `${heading}\n${title}\n${detail}`, { push: { title: `#${row.chat_id} · ${title}`, body: `${heading} · ${detail}`, chatId: row.chat_id } });
  }

  private hasQueued(chatId: number): boolean {
    return Boolean(this.dependencies.database.prepare("SELECT 1 FROM chat_prompt_queue q WHERE q.chat_id = ? AND q.status IN ('queued', 'sending') AND NOT EXISTS (SELECT 1 FROM chat_prompt_queue_pauses p WHERE p.chat_id = q.chat_id)").get(chatId));
  }
  private settings(row: AssignmentRow): AssignmentSettings { return JSON.parse(row.settings_json) as AssignmentSettings; }
  private checks(row: AssignmentRow): Check[] { return JSON.parse(row.checks_json) as Check[]; }
  private times(row: AssignmentRow) { return { startedAt: Date.parse(row.started_at), deadlineAt: Date.parse(row.deadline_at), wrapUpAt: Date.parse(row.wrap_up_at) }; }
  private context(row: AssignmentRow): PromptContext { return { ...this.times(row), task: row.task, settings: this.settings(row), plan: row.plan, report: row.report, round: row.round, now: this.now() }; }
  private find(id: string): AssignmentRow | undefined { return this.dependencies.database.prepare("SELECT * FROM assignment_runs WHERE id = ?").get(id) as AssignmentRow | undefined; }
  private running(chatId: number): AssignmentRow | undefined { return this.dependencies.database.prepare("SELECT * FROM assignment_runs WHERE chat_id = ? AND status = 'running'").get(chatId) as AssignmentRow | undefined; }
  private timestamp(value = this.now()): string { return new Date(value).toISOString(); }

  // 진행 중일 때만 고친다. 그사이 멈췄으면 false다.
  private update(id: string, values: Partial<AssignmentRow>): boolean {
    const names = Object.keys(values);
    return this.dependencies.database.prepare(`UPDATE assignment_runs SET ${names.map((name) => `${name} = ?`).join(", ")} WHERE id = ? AND status = 'running'`).run(...Object.values(values), id).changes > 0;
  }

  private view(row: AssignmentRow): AssignmentView {
    return {
      id: row.id, task: row.task, settings: this.settings(row), startedAt: row.started_at, deadlineAt: row.deadline_at, wrapUpAt: row.wrap_up_at, phase: row.phase, step: row.step, status: row.status, round: row.round,
      plan: row.plan, checks: this.checks(row).map(({ place, name, state, chatId, verdict, report }) => ({ place, name, state, chatId, verdict, report })), report: row.report, summary: row.summary, detail: row.detail, detailText: savedText(row.detail_text, row.detail), endedAt: row.ended_at,
    };
  }
}
