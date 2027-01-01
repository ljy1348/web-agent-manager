import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthUser, Provider } from "../src/shared/types";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import type { HistoryMessage } from "../src/server/providers/provider";
import { parsePlanState } from "../src/server/services/assignment-prompts";
import { AssignmentService } from "../src/server/services/assignment-runner";
import { ComputerUnreachableError, isUnreachable, type VerificationRequest } from "../src/server/services/verification-tasks";
import { closeTime, parseTimes } from "../src/server/services/assignment-settings";
import { buildAssignmentTranscript } from "../src/server/services/assignment-transcript";
import { cleanVerificationWorkspaces, createVerificationWorkspace, requireVerificationWorkspace } from "../src/server/services/verification-workspaces";
import { exportHead } from "../src/server/services/task-workspaces";
import { projectlessProject } from "../src/server/services/projectless";
import { connect, installation, runCleanups } from "./support/two-computers";

const cleanups: Array<() => void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); await runCleanups(); });

const MINUTE = 60_000;
// 시작·이어서 하기가 뒤에서 돌린 처리가 끝나길 기다린다. 그 전에는 다음 주기가 건너뛴다.
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));
const START = Date.parse("2026-12-25T03:00:00Z");
const user = { id: 1, username: "admin", role: "admin" } as AuthUser;
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" }).trim();
const commit = (cwd: string, file: string, content: string): void => { fs.writeFileSync(path.join(cwd, file), content); git(cwd, "add", file); git(cwd, "commit", "-q", "-m", file); };

// 실제 DB와 Git 저장소를 쓰고, 채팅의 답과 확인 결과는 테스트가 정한다.
function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam-assignment-")));
  const work = path.join(root, "work"); fs.mkdirSync(work);
  const database = openDatabase({ dataDir: root, homeDir: root } as AppConfig);
  cleanups.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'demo', ?)").run(work);
  database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (1, 1, 'claude', 't1', 'running', '과제')").run();
  const world = { failure: "", now: START, answer: null as string | null, open: false, delivered: true, transcript: null as string | null, failPlaces: [] as string[], states: new Map<string, { status: string; response?: string; offline_since?: string }>() };
  const prompts: string[] = []; const reminders: string[] = []; const requests: VerificationRequest[] = [];
  const sessions = {
    deliverPromptIfRunning: vi.fn(async (_chat: number, text: string) => { if (!world.delivered) return null; prompts.push(text); world.answer = null; return text; }),
    sendPrompt: vi.fn(async (_chat: number, text: string) => { reminders.push(text); return text; }), stop: vi.fn(async () => undefined),
  };
  const notifications = { notify: vi.fn(async (..._args: unknown[]) => undefined) };
  const service = new AssignmentService({
    database, sessions: sessions as never, notifications: notifications as never, now: () => world.now,
    finishedTurn: () => world.failure ? { error: world.failure } : world.answer === null ? null : { answer: world.answer }, hasOpenWork: () => world.open,
    startVerification: async (request) => {
      if (world.failPlaces.includes(request.place)) throw new Error("그 컴퓨터가 메인에 연결돼 있지 않습니다.");
      requests.push(request);
      const id = 100 + requests.length;
      if (!request.place) database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, busy, origin) VALUES (?, 1, 'codex', ?, 'running', '확인', 1, 'delegation')").run(id, `t${id}`);
      world.states.set(`d${id}`, { status: "sent" });
      return { delegation: { id: `d${id}`, status: "sent", target_chat_id: id } };
    },
    verificationStatus: async (id) => { const { response, ...state } = world.states.get(id)!; return { delegation: { id, target_chat_id: Number(id.slice(1)), ...state }, result: response ? { response } : null }; },
    computers: async () => [{ id: "mac", name: "맥미니", online: true }], docker: async (place) => place ? "ready" : "missing",
    validateProvider: (provider): asserts provider is Provider => { if (!["claude", "codex"].includes(String(provider))) throw new Error("공급자가 올바르지 않습니다."); },
    defaultJudge: () => "codex", transcript: () => world.transcript, attach: (_chat, name, content) => `[첨부: ${name}:${content.length}]`,
  });
  const begin = async (extra: Record<string, unknown> = {}) => { await service.start(1, { task: "주문 API를 만드세요", aiPolicy: "allowed", minutes: 180, ...extra }, user); await vi.waitFor(() => expect(prompts).toHaveLength(1)); await settled(); };
  const answer = async (text: string): Promise<void> => { world.answer = text; await service.advanceAll(); world.answer = null; await service.advanceAll(); };
  const verdict = async (text: string): Promise<void> => { const id = [...world.states.keys()].at(-1)!; world.states.set(id, { status: "completed", response: text }); await service.advanceAll(); await service.advanceAll(); };
  // 계획을 마치고 커밋까지 한 상태로 확인 단계에 들어간다.
  const toVerify = async (extra: Record<string, unknown> = {}) => { git(work, "init", "-q"); commit(work, "README.md", "실행 방법"); await begin(extra); await answer("1. 주문 생성 (필수)\n상태: 진행"); await answer("만들었습니다"); };
  return { root, work, database, world, prompts, reminders, requests, sessions, notifications, service, begin, answer, verdict, toVerify, latest: () => service.latest(1)! };
}

describe("과제 모드 (#211)", () => {
  it("계획 답의 마지막 상태 줄만 읽는다", () => {
    expect(parsePlanState("계획\n\n**상태: 진행**")).toBe("go");
    expect(parsePlanState("상태: 질문")).toBe("question");
    for (const text of ["", "상태: 진행 또는 질문", "상태: 진행\n1\n2\n3"]) expect(parsePlanState(text)).toBeNull();
  });

  it("정리 시간을 전체 시간에 맞춰 잡고 잘못된 값은 거절한다", () => {
    expect(parseTimes({ minutes: 180 }, START)).toEqual({ startedAt: START, deadlineAt: START + 180 * MINUTE, wrapUpAt: START + 144 * MINUTE });
    expect(parseTimes({ deadline: "2026-12-25T04:00:00Z", wrapUpMinutes: 20 }, START).wrapUpAt).toBe(START + 40 * MINUTE);
    for (const minutes of [15, 20, 60, 240, 4_320]) { const times = parseTimes({ minutes }, START); expect(times.wrapUpAt).toBeLessThan(closeTime(times)); expect(closeTime(times)).toBeLessThan(times.deadlineAt); }
    for (const input of [{}, { minutes: 5 }, { minutes: 100_000 }, { deadline: "어제" }, { minutes: 60, wrapUpMinutes: 50 }]) expect(() => parseTimes(input, START)).toThrow();
  });

  it("계획하던 턴이 오류로 끝나면 구현으로 넘어가지 않고, 이어 하면 다시 계획을 묻는다 (#339)", async () => {
    const { begin, service, prompts, latest, world } = setup(); await begin();
    world.failure = "API Error: 500"; await service.advanceAll(); await service.advanceAll();
    expect(latest()).toMatchObject({ status: "stopped", phase: "plan", detail: expect.stringContaining("API Error: 500") }); expect(prompts).toHaveLength(1);
    world.failure = ""; service.resume(1, {}, user); await settled(); await service.advanceAll();
    expect(latest()).toMatchObject({ status: "running", phase: "plan" }); expect(prompts).toHaveLength(2);
  });

  it("계획, 구현, 확인, 수정, 제출 준비를 차례로 하고 끝나면 한 번 알린다", async () => {
    const { toVerify, verdict, answer, prompts, requests, sessions, notifications, latest, work, service } = setup();
    await toVerify();
    expect(prompts[0]).toContain("주문 API를 만드세요");
    expect(prompts[0]).toContain("동시에 들어와도");
    expect(prompts[1]).toContain("[WAM 과제 · 구현]");
    expect(latest()).toMatchObject({ phase: "verify", plan: expect.stringContaining("주문 생성"), checks: [{ name: "이 컴퓨터", state: "running", chatId: 101 }] });
    expect(requests[0]).toMatchObject({ provider: "codex", place: "", branch: expect.stringMatching(/^wam\/[0-9a-f]{8}\/verify-1$/) });
    expect(requests[0].prompt).toContain("> 1. 주문 생성 (필수)");
    // 작업한 채팅의 자기 평가나 원래 폴더 위치는 넘기지 않는다.
    expect(requests[0].prompt).not.toContain("만들었습니다");
    expect(requests[0].prompt).not.toContain(work);
    await verdict("같은 주문이 두 번 생깁니다.\n판정: 미달");
    expect(prompts[2]).toContain("> 같은 주문이 두 번 생깁니다.");
    expect(sessions.stop).toHaveBeenCalledWith(101, null);
    commit(work, "fix.txt", "고침");
    await answer("고쳤습니다");
    expect(requests).toHaveLength(2);
    expect(requests[1].key).not.toBe(requests[0].key);
    await verdict("모두 확인했습니다.\n판정: 달성");
    expect(prompts[3]).toContain("[WAM 과제 · 제출 준비]");
    expect(notifications.notify).not.toHaveBeenCalled();
    await answer("요구사항을 모두 채웠습니다. 예상 질문 …");
    expect(latest()).toMatchObject({ status: "done", round: 2, summary: expect.stringContaining("예상 질문"), detail: expect.stringContaining("통과했습니다") });
    await service.advanceAll();
    expect(prompts).toHaveLength(4);
    expect(notifications.notify).toHaveBeenCalledTimes(1);
    expect(notifications.notify.mock.calls[0][1]).toBe("assignment_done");
  });

  it("백엔드는 도커로 만들고 확인하게 하고, 끄면 도커 지시를 넣지 않는다 (#214)", async () => {
    const on = setup(); await on.toVerify();
    expect(on.prompts[0]).toContain("docker pull"); expect(on.prompts[1]).toContain("compose.yaml");
    expect(on.requests[0].prompt).toContain("docker compose -p <현재 폴더 이름>");
    const off = setup(); await off.toVerify({ docker: false });
    for (const text of [...off.prompts, off.requests[0].prompt]) expect(text).not.toMatch(/docker|도커/);
  });

  it("질문이 있으면 기다리고, 사용자가 답해 계획이 바뀌거나 이대로 진행을 누르면 이어 간다", async () => {
    const { begin, answer, service, prompts, latest, notifications, world } = setup();
    await begin(); await answer("DB를 고를 수 없습니다.\n상태: 질문");
    expect(latest()).toMatchObject({ phase: "plan", step: "waiting" });
    expect(notifications.notify.mock.calls[0][1]).toBe("assignment_question");
    world.answer = "DB를 고를 수 없습니다.\n상태: 질문"; await service.advanceAll();
    expect(prompts).toHaveLength(1);
    await answer("PostgreSQL로 합니다.\n상태: 진행");
    expect(latest()).toMatchObject({ phase: "build", plan: expect.stringContaining("PostgreSQL") });
    expect(prompts).toHaveLength(2);

    const review = setup();
    await review.begin({ reviewPlan: true }); await review.answer("계획입니다.\n상태: 진행");
    expect(review.latest().step).toBe("waiting");
    review.service.resume(1, {}, user);
    await vi.waitFor(() => expect(review.prompts).toHaveLength(2));
    expect(() => review.service.resume(1, {}, user)).toThrow("이미 진행");
  });

  it("다른 컴퓨터에서도 확인하고, 하나라도 문제가 있으면 고치게 한다", async () => {
    const { toVerify, requests, world, service, latest, prompts } = setup();
    await toVerify({ places: ["", "mac"] });
    expect(requests.map((item) => item.place).sort()).toEqual(["", "mac"]);
    const local = requests.findIndex((item) => !item.place) + 101; const mac = requests.findIndex((item) => item.place) + 101;
    world.states.set(`d${local}`, { status: "completed", response: "됩니다.\n판정: 달성" }); await service.advanceAll();
    expect(latest().phase).toBe("verify");
    world.states.set(`d${mac}`, { status: "completed", response: "맥에서는 이미지가 없습니다.\n판정: 미달" }); await service.advanceAll(); await service.advanceAll();
    expect(prompts.at(-1)).toContain("> ### 맥미니: 문제 있음");
    expect(prompts.at(-1)).toContain("> ### 이 컴퓨터: 통과");
  });

  it("다른 컴퓨터에 보내지 못하거나 연결이 끊기면 이 컴퓨터에서 대신 확인한다", async () => {
    const failed = setup(); failed.world.failPlaces = ["mac"];
    await failed.toVerify({ places: ["mac"] });
    await failed.service.advanceAll();
    expect(failed.requests.map((item) => item.place)).toEqual([""]);
    expect(failed.latest().checks).toMatchObject([{ name: "맥미니", state: "skipped", report: expect.stringContaining("연결돼 있지 않습니다") }, { name: "이 컴퓨터", state: "running" }]);

    const lost = setup(); await lost.toVerify({ places: ["mac"] });
    lost.world.states.set("d101", { status: "sent", offline_since: "2026-12-25T03:00:00Z" });
    await lost.service.advanceAll(); expect(lost.requests).toHaveLength(1);
    lost.world.now += 4 * MINUTE; await lost.service.advanceAll(); await lost.service.advanceAll();
    expect(lost.requests.map((item) => item.place)).toEqual(["mac", ""]);
  });

  it("판정이 없거나 확인할 수 없으면 통과로 보지 않는다", async () => {
    const { toVerify, verdict, answer, latest, prompts } = setup();
    await toVerify(); await verdict("Java가 없습니다.\n판정: 확인 필요");
    expect(prompts.at(-1)).toContain("### 이 컴퓨터: 확인하지 못함");
    await answer("정리했습니다");
    expect(latest()).toMatchObject({ status: "done", detail: expect.stringContaining("확인하지 못했습니다") });
  });

  it("구현 마감이 되면 일하는 채팅에 한 번만 알리고, 권한을 기다리면 넣지 않는다", async () => {
    const { begin, answer, service, reminders, database, world } = setup();
    await begin(); await answer("상태: 진행");
    database.prepare("UPDATE chats SET busy = 1 WHERE id = 1").run();
    await service.advanceAll(); expect(reminders).toHaveLength(0);
    world.now = START + 145 * MINUTE;
    database.prepare("INSERT INTO approvals(id, chat_id, provider, request_type, request_payload) VALUES ('a', 1, 'claude', 'command', '{}')").run();
    await service.advanceAll(); expect(reminders).toHaveLength(0);
    database.prepare("DELETE FROM approvals").run();
    await service.advanceAll(); await service.advanceAll();
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toContain("35분 남았습니다");
  });

  it("시간이 지나면 고치기를 되풀이하지 않고 제출 준비로 넘어간다", async () => {
    const late = setup(); await late.toVerify(); late.world.now = START + 150 * MINUTE;
    await late.verdict("문제가 있습니다.\n판정: 미달");
    expect(late.prompts.at(-1)).toContain("[WAM 과제 · 제출 준비]");
    expect(late.prompts.at(-1)).toContain("> 문제가 있습니다.");
    late.world.answer = "정리"; await late.service.advanceAll();
    expect(late.latest().detail).toContain("문제가 남았을 수 있습니다");

    // 확인이 끝나지 않아도 마지막 정리 시간은 남긴다.
    const slow = setup(); await slow.toVerify(); slow.world.now = START + 172 * MINUTE; await slow.service.advanceAll(); await slow.service.advanceAll();
    expect(slow.latest()).toMatchObject({ phase: "package", checks: [{ state: "skipped" }] });
    expect(slow.sessions.stop).toHaveBeenCalledWith(101, null);

    // 확인을 시작할 시간도 없으면 건너뛴다.
    const none = setup(); git(none.work, "init", "-q"); commit(none.work, "a", "a"); await none.begin(); await none.answer("상태: 진행");
    none.world.now = START + 175 * MINUTE; await none.answer("다 했습니다");
    expect(none.requests).toHaveLength(0);
    expect(none.prompts.at(-1)).toContain("확인하지 못했습니다");
  });

  it("마감이 지나면 하던 일을 끊지 않고 멈추고, 시간을 늘려 이어서 할 수 있다", async () => {
    const { begin, answer, service, world, sessions, latest, prompts } = setup();
    await begin(); await answer("상태: 진행");
    world.now = START + 181 * MINUTE; await service.advanceAll();
    expect(latest()).toMatchObject({ status: "expired", phase: "build" });
    expect(sessions.stop).not.toHaveBeenCalled();
    expect(() => service.resume(1, {}, user)).toThrow("마감 시각이 지났습니다");
    service.resume(1, { addMinutes: 30 }, user);
    await vi.waitFor(() => expect(prompts).toHaveLength(3));
    expect(latest()).toMatchObject({ status: "running", deadlineAt: new Date(world.now + 30 * MINUTE).toISOString() });
  });

  it("커밋하지 않은 파일과 WAM이 넣은 파일을 제출 전에 바로잡게 하고, 두 번까지만 묻는다", async () => {
    const { begin, answer, work, prompts, latest, requests } = setup();
    await begin(); await answer("상태: 진행"); await answer("만들었습니다");
    expect(prompts.at(-1)).toContain("커밋이 없어");
    git(work, "init", "-q"); commit(work, "a.txt", "a");
    fs.mkdirSync(path.join(work, ".web-agent-manager-uploads/1"), { recursive: true });
    fs.writeFileSync(path.join(work, ".web-agent-manager-uploads/1/task.pdf"), "x");
    git(work, "add", "-f", "."); git(work, "commit", "-q", "-m", "all"); fs.writeFileSync(path.join(work, "b.txt"), "b");
    await answer("커밋했습니다");
    expect(prompts.at(-1)).toContain("b.txt");
    expect(prompts.at(-1)).toContain(".web-agent-manager-uploads/1/task.pdf");
    expect(fs.readFileSync(path.join(work, ".git/info/exclude"), "utf8")).toContain("**/skills/web-agent-manager-*");
    await answer("그대로 두겠습니다");
    expect(latest().phase).toBe("verify");
    expect(requests).toHaveLength(1);
  });

  it("사용자가 멈추면 확인 채팅만 닫고, 이어서 하면 처음부터 다시 확인한다", async () => {
    const { toVerify, service, sessions, latest, requests, notifications } = setup();
    await toVerify();
    await service.stop(1, user);
    expect(latest()).toMatchObject({ status: "stopped", phase: "verify" });
    expect(sessions.stop.mock.calls).toEqual([[101, null]]);
    expect(notifications.notify).not.toHaveBeenCalled();
    service.resume(1, {}, user);
    await vi.waitFor(() => expect(requests).toHaveLength(2), { timeout: 10_000 });
    expect(requests[1].key).not.toBe(requests[0].key);
  });

  it("한도에 걸리면 끝내지 않고 풀릴 때까지 기다린다", async () => {
    const { begin, answer, service, database, latest, world, prompts } = setup();
    await begin();
    database.prepare("INSERT INTO rate_limit_waits(chat_id, provider) VALUES (1, 'claude')").run();
    world.answer = "상태: 진행"; await service.advanceAll();
    expect(latest()).toMatchObject({ status: "running", phase: "plan" });
    database.prepare("DELETE FROM rate_limit_waits").run();
    await answer("상태: 진행"); expect(prompts).toHaveLength(2);
  });

  it("보내지 못한 글은 다음 주기에 다시 보낸다", async () => {
    const { service, world, prompts, latest } = setup(); world.delivered = false;
    await service.start(1, { task: "과제", aiPolicy: "unknown", minutes: 60 }, user); await service.advanceAll();
    expect(latest()).toMatchObject({ step: "sending", status: "running" });
    world.delivered = true; await vi.waitFor(async () => { await service.advanceAll(); expect(prompts).toHaveLength(1); });
  });

  it("AI를 쓰면 안 되는 과제, 모르는 컴퓨터, 겹친 시작을 거절한다", async () => {
    const { service, begin, database } = setup();
    const input = { task: "과제", aiPolicy: "allowed", minutes: 60 };
    await expect(service.start(1, { ...input, aiPolicy: "banned" }, user)).rejects.toThrow("쓰면 안 되는");
    await expect(service.start(1, { ...input, aiPolicy: undefined }, user)).rejects.toThrow("AI 사용 규칙");
    await expect(service.start(1, { ...input, places: ["pc"] }, user)).rejects.toThrow("확인할 컴퓨터");
    await expect(service.start(1, { ...input, checks: [] }, user)).rejects.toThrow("확인 항목");
    await expect(service.start(1, { ...input, type: "x" }, user)).rejects.toThrow("종류");
    database.prepare("INSERT INTO goal_runs(id, chat_id, goal, criteria, judge_provider, max_rounds, created_at) VALUES ('g', 1, 'a', 'b', 'codex', 1, 'x')").run();
    await expect(service.start(1, input, user)).rejects.toThrow("목표 반복을(를)");
    database.prepare("DELETE FROM goal_runs").run();
    // 취약점을 고치는 채팅에도 함께 보내지 않는다(#403).
    database.prepare("INSERT INTO security_scans(id, chat_id, settings_json, phase, created_at) VALUES ('s', 1, '{}', 'fix', 'x')").run();
    await expect(service.start(1, input, user)).rejects.toThrow("취약점 고치기을(를)");
    database.prepare("DELETE FROM security_scans").run();
    await begin(); await expect(service.start(1, input, user)).rejects.toThrow("과제을(를)");
  });

  it("고친 확인 항목을 종류별 기본값으로 저장해 다음에 채워 준다", async () => {
    const { service, begin } = setup();
    await begin({ checks: ["내 항목"], deliverables: ["readme"], saveDefaults: true, docker: false });
    const options = await service.options() as { types: Array<{ id: string; checks: string[] }>; computers: unknown[] };
    expect(options.types.find((item) => item.id === "backend")).toMatchObject({ checks: ["내 항목"], deliverables: ["readme"], docker: false });
    expect(options.types.find((item) => item.id === "web")!.checks.length).toBeGreaterThan(3);
    expect(options).toMatchObject({ localDocker: "missing", computers: [{ id: "mac", docker: "ready" }] });
  });

  it("대화 기록을 고르면 가린 파일을 넘기고, 고르지 않으면 넘기지 않는다", async () => {
    const { toVerify, verdict, prompts, world } = setup(); world.transcript = "기록";
    await toVerify({ deliverables: ["readme", "transcript"], aiPolicy: "disclose" }); await verdict("판정: 달성");
    expect(prompts.at(-1)).toContain("[첨부: ai-transcript-");
    expect(prompts.at(-1)).toContain("AI 사용 내역");
    const other = setup(); other.world.transcript = "기록"; await other.toVerify(); await other.verdict("판정: 달성");
    expect(other.prompts.at(-1)).not.toContain("ai-transcript");
  });
});

describe("과제 대화 기록 (#211)", () => {
  it("시작한 뒤의 질문과 답만 남기고 비밀값, 폴더, 다른 프로젝트 이름을 가린다", () => {
    const { database } = setup();
    database.prepare("INSERT INTO projects(id, name, path) VALUES (2, 'secret-client', '/x')").run();
    const at = (minutes: number): string => new Date(START + minutes * MINUTE).toISOString();
    const message = (role: string, kind: string, content: string, minutes: number): HistoryMessage => ({ id: content, role, kind, content, createdAt: at(minutes) }) as HistoryMessage;
    const text = buildAssignmentTranscript(database, { id: 1 }, "Claude", [
      message("user", "text", "예전 이야기", -60), message("user", "text", "demo 과제를 token=abcd1234efgh 로 /home/me/work 에서", 1),
      message("assistant", "tool_result", "npm 결과 줄", 2), message("assistant", "text", "secret-client 방식을 참고했습니다", 3),
    ], at(0))!;
    expect(text).toContain("demo 과제를");
    for (const hidden of ["예전 이야기", "abcd1234efgh", "/home/me", "npm 결과 줄", "secret-client"]) expect(text).not.toContain(hidden);
    expect(buildAssignmentTranscript(database, { id: 1 }, "Claude", [], at(0))).toBeNull();
  });
});

describe("확인용 폴더 (#211)", () => {
  it("커밋한 파일만 새 폴더에 받고, WAM이 만든 폴더만 인정하며, 오래 안 쓴 것만 치운다", async () => {
    const { work, root, database } = setup();
    git(work, "init", "-q"); commit(work, "a.txt", "a"); fs.writeFileSync(path.join(work, "secret.env"), "x");
    const project = projectlessProject(database, { dataDir: root });
    const bundle = path.join(root, "code.bundle"); await exportHead(work, bundle);
    const folder = await createVerificationWorkspace(project.path, "wam/0123abcd/verify-1", bundle);
    expect(fs.readdirSync(folder).sort()).toEqual([".git", "a.txt"]);
    expect(git(folder, "rev-parse", "HEAD")).toBe(git(work, "rev-parse", "HEAD"));
    expect(requireVerificationWorkspace(database, folder)).toBe(folder);
    for (const value of [work, root, undefined, path.join(folder, "..")]) expect(() => requireVerificationWorkspace(database, value)).toThrow("확인용으로 만든 폴더");
    await expect(createVerificationWorkspace(project.path, "main", bundle)).rejects.toThrow("작업 브랜치");
    fs.writeFileSync(path.join(root, "bad.bundle"), "not a bundle");
    await expect(createVerificationWorkspace(project.path, "wam/0123abcd/verify-2", path.join(root, "bad.bundle"))).rejects.toThrow();
    const day = path.dirname(folder);
    expect(fs.readdirSync(day)).toEqual([path.basename(folder)]);
    const mine = path.join(day, "chat-5-abc"); fs.mkdirSync(mine);
    const later = Date.now() + 4 * 24 * 60 * MINUTE;
    expect(await cleanVerificationWorkspaces(database, project.path)).toBe(0);
    database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, origin, worktree_path) VALUES (50, ?, 'codex', 't50', 'running', '확인', 'delegation', ?)").run(project.id, folder);
    expect(await cleanVerificationWorkspaces(database, project.path, later)).toBe(0);
    database.prepare("UPDATE chats SET status = 'stopped', updated_at = '2020-01-01 00:00:00'").run();
    expect(await cleanVerificationWorkspaces(database, project.path, later)).toBe(1);
    expect(fs.existsSync(mine)).toBe(true);
  });
});

describe("연결된 컴퓨터에서 과제 확인 (#211)", () => {
  // 메인의 채팅 7이 과제를 하고, 프로젝트가 없는 다른 컴퓨터가 받은 코드로 확인한다.
  async function world() {
    const pc = installation([]);
    const { main, link } = await connect(installation([{ name: "shop" }]), pc);
    main.database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
    main.sessions.start(7, false);
    commit(main.directory(1), "README.md", "실행 방법");
    main.state.reply = (chatId) => chatId === 7 ? "했습니다\n상태: 진행" : "확인했습니다\n판정: 달성";
    pc.state.reply = () => "맥에서 실행했습니다\n판정: 달성";
    const { assignments } = main.bridge;
    // 답을 마친 뒤 한도 안내가 덧붙는지 보는 시간(#400)은 지난 것으로 한다.
    const run = async (done: () => boolean): Promise<void> => { for (let turn = 0; turn < 60 && !done(); turn += 1) { for (const side of [main, pc]) side.database.prepare("UPDATE turn_results SET seen_at = '2000-01-01T00:00:00.000Z' WHERE state = 'checking'").run(); await main.bridge.settleOpenDelegations(); await assignments.advanceAll(); await new Promise((resolve) => setTimeout(resolve, 5)); } };
    return { main, pc, link, assignments, run };
  }

  it("등록된 프로젝트가 없는 컴퓨터에도 코드를 직접 보내 새 폴더에서 확인하고 결과를 받는다", async () => {
    const { main, pc, assignments, run } = await world();
    await assignments.start(7, { task: "주문 API", aiPolicy: "allowed", minutes: 120, places: ["", "node-1"], judgeProvider: "codex" }, user);
    await run(() => assignments.latest(7)!.status !== "running");
    expect(assignments.latest(7)).toMatchObject({ status: "done", detail: expect.stringContaining("이 컴퓨터, 맥미니에서 확인을 통과했습니다.") });
    const chat = pc.database.prepare("SELECT c.id, c.worktree_path, c.git_branch, c.origin, p.projectless FROM chats c JOIN projects p ON p.id = c.project_id").get() as { id: number; worktree_path: string; git_branch: string };
    expect(chat).toMatchObject({ origin: "delegation", projectless: 1, git_branch: expect.stringMatching(/verify-1$/) });
    expect(fs.readFileSync(path.join(chat.worktree_path, "README.md"), "utf8")).toBe("실행 방법");
    // 확인하는 쪽이 작업 채팅에 질문을 보내 흐름을 끊지 않게 한다.
    expect(pc.state.received[0].text).not.toContain("delegationId");
    expect(main.database.prepare("SELECT project_id FROM remote_delegations").all()).toEqual([{ project_id: 1 }]);
    const local = main.database.prepare("SELECT id FROM chats WHERE origin = 'delegation'").get() as { id: number };
    expect(main.state.stopped).toContain(local.id);
  });

  it("옛 버전 컴퓨터면 이유를 남기고 이 컴퓨터에서 확인한다", async () => {
    const { link, assignments, run } = await world(); link.supported = false;
    await assignments.start(7, { task: "주문 API", aiPolicy: "allowed", minutes: 120, places: ["node-1"], judgeProvider: "codex" }, user);
    await run(() => assignments.latest(7)!.status !== "running");
    expect(assignments.latest(7)).toMatchObject({ status: "done", checks: [{ state: "skipped", report: expect.stringContaining("먼저 업데이트해주세요") }, { place: "", verdict: "met" }] });
  });

  it("컴퓨터에 닿지 못한 것과 그 컴퓨터가 거절한 것을 구분해 알린다 (#266)", async () => {
    const { main, link, assignments } = await world(); const { startVerification } = (assignments as unknown as { dependencies: { startVerification(request: object): Promise<unknown> } }).dependencies;
    const bundleFile = path.join(main.directory(1), "code.bundle"); fs.writeFileSync(bundleFile, "x");
    const send = (): Promise<unknown> => startVerification({ chatId: 7, place: "node-1", branch: "wam/x", bundleFile, prompt: "확인", provider: "codex", key: "scan:x" });
    link.online = false; await expect(send()).rejects.toBeInstanceOf(ComputerUnreachableError);
    link.online = true; await expect(send()).rejects.not.toBeInstanceOf(ComputerUnreachableError);
    expect(main.database.prepare("SELECT COUNT(*) AS count FROM remote_delegations").get()).toEqual({ count: 0 });
    // 실제로 닫힌 포트, 시간 초과, 꺼진 통로에서 나는 오류
    const refused = await fetch("http://127.0.0.1:59999").catch((error: unknown) => error);
    for (const error of [refused, new DOMException("", "TimeoutError"), Object.assign(new Error("연결 없음"), { statusCode: 502 })]) expect(isUnreachable(error)).toBe(true);
    for (const error of [new Error("다른 오류"), new TypeError("코드 오류"), null]) expect(isUnreachable(error)).toBe(false);
  });

  it("로그인만 한 사용자는 코드를 보내 새 폴더를 만들 수 없다", async () => {
    const { main, link, pc } = await world(); link.authenticated = false;
    expect((await main.federation.request("node-1", "/agent-delegations/workspaces/receive", "POST", {})).status).toBe(403);
    expect(pc.database.prepare("SELECT COUNT(*) AS count FROM chats").get()).toEqual({ count: 0 });
  });
});
