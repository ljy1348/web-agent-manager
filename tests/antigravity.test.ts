import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { parseAntigravityModelsOutput, parseAntigravityUsageOutput } from "../src/server/providers/antigravity-usage-collector";
import { configDirEnvironmentName } from "../src/server/services/agent-accounts";
import { parseResetTime } from "../src/server/services/rate-limit-resume";
import { ANTIGRAVITY_USAGE_KEEPALIVE_PROMPT } from "../src/shared/usage-keepalive";
import { pathToFileURL } from "node:url";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

// agy 1.5.32 실측 화면(이메일·경로 치환)을 읽는다.
function screen(name: string): string {
  return fs.readFileSync(path.join(__dirname, "fixtures", "antigravity", `${name}.txt`), "utf8");
}

interface SummaryRow {
  id: string;
  title?: string;
  cwd?: string;
  status?: string;
  notFullyIdle?: number;
  parent?: string;
  lastModified?: string;
}

// agy 앱 데이터 폴더와 같은 구조(brain/<ID>/.system_generated/logs/transcript.jsonl + conversation_summaries.db)를 만든다.
function createAppData(conversations: Array<{ summary: SummaryRow | null; records: unknown[] }>): { appDataDir: string; transcripts: string[] } {
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-app-data-"));
  roots.push(appDataDir);
  const database = new Database(path.join(appDataDir, "conversation_summaries.db"));
  database.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT,
    status TEXT, source TEXT, project_id TEXT, agent_name TEXT, parent_conversation_id TEXT, nesting_depth INTEGER,
    not_fully_idle INTEGER, killed INTEGER, last_user_input_time TEXT, app_data_dir TEXT)`);
  const transcripts: string[] = [];
  conversations.forEach(({ summary, records }, index) => {
    const id = summary?.id ?? `conversation-${index}`;
    const logs = path.join(appDataDir, "brain", id, ".system_generated", "logs");
    fs.mkdirSync(logs, { recursive: true });
    const transcript = path.join(logs, "transcript.jsonl");
    fs.writeFileSync(transcript, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
    // 같은 폴더의 잘리지 않은 사본은 대화 목록에 중복으로 올라가면 안 된다.
    fs.writeFileSync(path.join(logs, "transcript_full.jsonl"), records.map((record) => JSON.stringify(record)).join("\n") + "\n");
    transcripts.push(transcript);
    if (!summary) return;
    database.prepare(`INSERT INTO conversation_summaries(conversation_id, title, workspace_uris, status, not_fully_idle, parent_conversation_id, last_modified_time)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      id,
      summary.title ?? "",
      JSON.stringify([pathToFileURL(summary.cwd ?? "/home/user/project").href]),
      summary.status ?? "CASCADE_RUN_STATUS_IDLE",
      summary.notFullyIdle ?? 0,
      summary.parent ?? "",
      summary.lastModified ?? "2026-12-17 09:54:32.569217052+00:00",
    );
  });
  database.close();
  return { appDataDir, transcripts };
}

// 실측 transcript와 같은 형태의 사용자 입력 단계.
function userInput(step: number, text: string, at: string): Record<string, unknown> {
  return {
    step_index: step, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: at,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${at}.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nThe user changed setting \`Model Selection\`.\n</USER_SETTINGS_CHANGE>`,
  };
}

// 실측 transcript와 같은 형태의 모델 응답 단계.
function planner(step: number, at: string, options: { content?: string; toolCalls?: unknown[]; thinking?: string } = {}): Record<string, unknown> {
  return {
    step_index: step, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at,
    model: "gemini-4-neon-high", input_tokens: 2300, cache_read_tokens: 11475, output_tokens: 81,
    ...(options.content !== undefined ? { content: options.content } : {}),
    ...(options.thinking ? { thinking: options.thinking } : {}),
    ...(options.toolCalls ? { tool_calls: options.toolCalls } : {}),
  };
}

const COMPLETED_TURN = [
  userInput(0, "Run the shell command: touch probe-file.txt", "2026-12-17T09:54:02Z"),
  { step_index: 1, source: "SYSTEM", type: "EPHEMERAL_MESSAGE", status: "DONE", created_at: "2026-12-17T09:54:02Z", content: "내부 안내" },
  planner(2, "2026-12-17T09:54:03Z", { thinking: "생각 요약", toolCalls: [{ name: "run_command", args: { CommandLine: "\"touch probe-file.txt\"" } }] }),
  { step_index: 3, source: "MODEL", type: "GENERIC", status: "DONE", exit_code: 0, created_at: "2026-12-17T09:54:06Z", content: "Command exited with code 0.\n\nNo output from the command." },
  planner(4, "2026-12-17T09:54:28Z", { content: "Created probe-file.txt." }),
];

describe("Antigravity 기록 파싱", () => {
  it("transcript와 요약 DB로 메시지·작업 폴더·제목·모델·토큰·턴 종료를 만든다", () => {
    const { transcripts } = createAppData([{ summary: { id: "conv-1", title: "Creating Probe File", cwd: "/home/user/project" }, records: COMPLETED_TURN }]);
    const session = new AntigravityAdapter().parseHistoryFile(transcripts[0]);
    expect(session).toMatchObject({
      provider: "antigravity",
      sessionId: "conv-1",
      cwd: path.resolve("/home/user/project"),
      title: "Run the shell command: touch probe-file.txt",
      displayTitle: "Creating Probe File",
      model: "gemini-4-neon-high",
      createdAt: "2026-12-17T09:54:02.000Z",
      turnEndedAt: "2026-12-17T09:54:28.000Z",
    });
    // 사람 입력은 USER_REQUEST 안쪽만, 사고 요약·내부 안내·도구만 부른 단계는 본문에 넣지 않는다.
    expect(session?.messages.map((message) => [message.role, message.content])).toEqual([
      ["user", "Run the shell command: touch probe-file.txt"],
      ["tool", "Command exited with code 0.\n\nNo output from the command."],
      ["assistant", "Created probe-file.txt."],
    ]);
    // 도구만 부른 단계도 과금되므로 토큰 이벤트는 모델 호출마다 남는다. input_tokens에 캐시 읽기가 빠져 있어 따로 더한다.
    expect(session?.tokenEvents?.map((event) => [event.key, event.totalTokens, event.cacheReadInputTokens])).toEqual([
      ["antigravity:conv-1:2", 2300 + 11475 + 81, 11475],
      ["antigravity:conv-1:4", 2300 + 11475 + 81, 11475],
    ]);
    expect(session?.messages[2].tokenUsage?.outputTokens).toBe(81);
  });

  it("도구 단계나 새 사용자 입력이 마지막이면 턴이 진행 중이고, 오류로 끝나면 종료로 본다", () => {
    const adapter = new AntigravityAdapter();
    const { transcripts } = createAppData([
      { summary: { id: "running-tool", status: "CASCADE_RUN_STATUS_RUNNING", notFullyIdle: 1 }, records: COMPLETED_TURN.slice(0, 4) },
      { summary: { id: "new-input", status: "CASCADE_RUN_STATUS_RUNNING", notFullyIdle: 1 }, records: [...COMPLETED_TURN, userInput(5, "다음 질문", "2026-12-17T09:55:00Z")] },
      { summary: { id: "errored", status: "CASCADE_RUN_STATUS_IDLE" }, records: [...COMPLETED_TURN.slice(0, 1), { step_index: 1, type: "ERROR_MESSAGE", status: "DONE", created_at: "2026-12-17T09:54:05Z", error: "quota exceeded" }] },
    ]);
    expect(adapter.parseHistoryFile(transcripts[0])?.turnEndedAt).toBeNull();
    expect(adapter.parseHistoryFile(transcripts[1])?.turnEndedAt).toBeNull();
    const errored = adapter.parseHistoryFile(transcripts[2]);
    expect(errored?.turnEndedAt).toBe("2026-12-17T09:54:05.000Z");
    expect(errored?.messages.at(-1)).toMatchObject({ role: "system", kind: "error", content: "quota exceeded" });
  });

  it("사용자가 중간에 취소해 답변 없이 멈춘 턴은 요약 DB가 그 뒤 유휴로 바뀌었을 때만 종료로 본다", () => {
    const adapter = new AntigravityAdapter();
    const cancelled = COMPLETED_TURN.slice(0, 4);
    const { transcripts } = createAppData([
      { summary: { id: "idle-after", status: "CASCADE_RUN_STATUS_IDLE", lastModified: "2026-12-17 09:54:10.000000000+00:00" }, records: cancelled },
      { summary: { id: "idle-before", status: "CASCADE_RUN_STATUS_IDLE", lastModified: "2026-12-17 09:54:04.000000000+00:00" }, records: cancelled },
      { summary: { id: "not-fully-idle", status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 1, lastModified: "2026-12-17 09:54:10.000000000+00:00" }, records: cancelled },
    ]);
    expect(adapter.parseHistoryFile(transcripts[0])).toMatchObject({ turnEndedAt: "2026-12-17T09:54:06.000Z", turnInterrupted: true });
    expect(adapter.parseHistoryFile(transcripts[1])?.turnEndedAt).toBeNull();
    expect(adapter.parseHistoryFile(transcripts[2])?.turnEndedAt).toBeNull();
  });

  it("요약 행이 없어 작업 폴더를 모르는 대화는 채팅에 연결하지 않는다", () => {
    const { transcripts } = createAppData([{ summary: null, records: COMPLETED_TURN }]);
    expect(new AntigravityAdapter().parseHistoryFile(transcripts[0])).toBeNull();
  });

  it("가운데가 잘린 답변은 전체본의 원문으로 채우고, 도구 출력과 전체본에 없는 답변은 그대로 둔다", () => {
    const cut = (record: Record<string, unknown>, content: string) => ({ ...record, content, truncated_fields: ["content"] });
    const answer = planner(2, "2026-12-17T09:54:28Z", { content: "앞 가운데 끝" });
    const tool = { step_index: 1, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-12-17T09:54:06Z", content: "도구 전체 출력" };
    const lost = planner(3, "2026-12-17T09:54:30Z", { content: "사라진 답" });
    const { transcripts } = createAppData([{ summary: { id: "conv-1" }, records: [userInput(0, "질문", "2026-12-17T09:54:02Z"), tool, answer] }]);
    fs.writeFileSync(transcripts[0], [
      userInput(0, "질문", "2026-12-17T09:54:02Z"), cut(tool, "도구\n<truncated 9 bytes>\n출력"),
      cut(answer, "앞\n<truncated 9 bytes>\n끝"), cut(lost, "사라\n<truncated 9 bytes>\n답"),
    ].map((record) => JSON.stringify(record)).join("\n") + "\n");
    fs.utimesSync(transcripts[0], new Date(0), new Date(0));
    expect(new AntigravityAdapter().parseHistoryFile(transcripts[0])?.messages.map((message) => message.content)).toEqual([
      "질문", "도구\n<truncated 9 bytes>\n출력", "앞 가운데 끝", "사라\n<truncated 9 bytes>\n답",
    ]);
    // 뒤늦게 전체본에 써진 답변은 다음에 읽을 때 채운다.
    fs.appendFileSync(path.join(path.dirname(transcripts[0]), "transcript_full.jsonl"), JSON.stringify(lost) + "\n");
    expect(new AntigravityAdapter().parseHistoryFile(transcripts[0])?.messages.at(-1)?.content).toBe("사라진 답");
  });

  it("transcript가 아닌 파일·하위 에이전트 대화·사람 입력이 없는 대화는 채팅 목록에 숨긴다", () => {
    const adapter = new AntigravityAdapter();
    const { transcripts } = createAppData([
      { summary: { id: "visible" }, records: COMPLETED_TURN },
      { summary: { id: "subagent", parent: "visible" }, records: COMPLETED_TURN },
      { summary: { id: "no-user" }, records: [planner(0, "2026-12-17T09:54:03Z", { content: "자동 안내" })] },
    ]);
    expect(adapter.isHiddenHistoryFile(transcripts[0])).toBe(false);
    expect(adapter.isHiddenHistoryFile(path.join(path.dirname(transcripts[0]), "transcript_full.jsonl"))).toBe(true);
    expect(adapter.isHiddenHistoryFile(path.join(path.dirname(transcripts[0]), "..", "..", "scratch.jsonl"))).toBe(true);
    expect(adapter.isHiddenHistoryFile(transcripts[1])).toBe(true);
    expect(adapter.isHiddenHistoryFile(transcripts[2])).toBe(true);
  });
});

describe("Antigravity TUI 화면 판정 (agy 1.5.32 실측)", () => {
  const adapter = new AntigravityAdapter();

  it("입력 대기·초안·여러 줄 초안·작업 중 화면을 구분한다", () => {
    expect(adapter.isReady(screen("ready"))).toBe(true);
    expect(adapter.isBusy(screen("ready"))).toBe(false);
    expect(adapter.readPromptDraft(screen("ready"))).toBe("");
    expect(adapter.isReady(screen("draft"))).toBe(false);
    expect(adapter.readPromptDraft(screen("draft"))).toBe("Reply with just the word OK.");
    expect(adapter.readPromptDraft(screen("multiline-draft"))).toBe("Reply with exactly two words on one line:\nfirst ALPHA\nsecond BETA");
    expect(adapter.isBusy(screen("busy"))).toBe(true);
    expect(adapter.isReady(screen("busy"))).toBe(false);
  });

  // agy 1.6.4 실측. 백그라운드 명령이 있으면 입력창 아래에 목록과 가로줄이 하나 더 생긴다(#302).
  const RULE = "─".repeat(120);
  const withTasks = (input: string, tasks: string[], status: string, above: string[] = ["  OK"]): string =>
    [...above, RULE, `> ${input}`, RULE, ...tasks, RULE, "", status].join("\n");
  const IDLE_STATUS = "? for shortcuts            auto · Gemini Neon · high · 1 task(s) · /tasks";
  const ONE_TASK = ["  ● [23:04:22] sleep 300 running"];
  const MANY_TASKS = [...["208", "207", "206", "205"].map((id) => `  ● [23:05:38] sleep ${id} running`), "  ↓ 5 more"];

  it("백그라운드 명령 목록이 떠 있어도 입력창을 찾는다", () => {
    for (const tasks of [ONE_TASK, MANY_TASKS]) {
      expect(adapter.isReady(withTasks("", tasks, IDLE_STATUS))).toBe(true);
      expect(adapter.isBusy(withTasks("", tasks, IDLE_STATUS))).toBe(false);
      expect(adapter.readPromptDraft(withTasks("첫 줄 글", tasks, IDLE_STATUS))).toBe("첫 줄 글");
      expect(adapter.isReady(withTasks("첫 줄 글", tasks, IDLE_STATUS))).toBe(false);
      const busy = withTasks("", tasks, "esc to cancel            Gemini Neon · high", ["⣯ Running command... 5s"]);
      expect(adapter.isBusy(busy)).toBe(true);
      expect(adapter.isReady(busy)).toBe(false);
      expect(adapter.readPromptDraft(busy)).toBe("");
      const queued = withTasks("", tasks, "  Press up to edit queued messages            Gemini Neon · high", ["⣾ Running command... 6s", "▸ 대기 글 (alt+m to send immediately)"]);
      expect(adapter.readCliQueue({ screen: queued, historyFile: null })).toEqual(["대기 글"]);
    }
  });

  it("권한 모드 안내를 쓰다 만 글로 보지 않는다", () => {
    for (const hint of ["Auto mode: edits & safe commands auto-approved", "Accept-edits mode: file edits auto-approved", "Plan mode: research & plan only", "Best-of-N mode: parallel arms, /model to pick models"]) {
      const output = withTasks(`${hint} (shift+tab to cycle)`, ONE_TASK, IDLE_STATUS);
      expect(adapter.readPromptDraft(output)).toBe("");
      expect(adapter.isReady(output)).toBe(true);
    }
    // 폭이 좁으면 안내가 잘린다(40칸 실측).
    expect(adapter.readPromptDraft(withTasks("Accept-edits mode: file edits auto...", ONE_TASK, IDLE_STATUS))).toBe("");
    // 시각으로 시작하는 글을 명령 목록으로 보지 않는다(#303).
    const typed = ["  OK", RULE, "  표", RULE, "> [23:04:22] error 로그 봐줘", RULE, IDLE_STATUS].join("\n");
    expect(adapter.readPromptDraft(typed)).toBe("[23:04:22] error 로그 봐줘");
    expect(adapter.isReady(typed)).toBe(false);
    expect(adapter.readPromptDraft(withTasks("Plan mode: 이 글은 사용자가 썼다", ONE_TASK, IDLE_STATUS))).toBe("Plan mode: 이 글은 사용자가 썼다");
  });

  it("슬래시 자동완성·모델 메뉴의 esc to cancel을 작업 중으로 오인하지 않는다", () => {
    expect(adapter.isBusy(screen("slash-menu"))).toBe(false);
    expect(adapter.readPromptDraft(screen("slash-menu"))).toBe("/model");
    expect(adapter.isBusy(screen("model-menu"))).toBe(false);
    expect(adapter.isReady(screen("model-menu"))).toBe(false);
    expect(adapter.detectApproval(screen("model-menu"))).toBeNull();
  });

  it("도구 승인 화면을 감지하고 선택지 문구로 번호 키를 고른다", () => {
    const approval = screen("approval");
    const hint = adapter.detectApproval(approval);
    expect(hint?.requestType).toBe("tool_permission_prompt");
    expect(hint?.summary).toContain("touch probe-file.txt");
    expect(adapter.isBusy(approval)).toBe(false);
    expect(adapter.isReady(approval)).toBe(false);
    expect(adapter.readPromptDraft(approval)).toBeNull();
    expect(adapter.resolveApprovalInput("accept", "tool_permission_prompt", approval)).toBe("1");
    expect(adapter.resolveApprovalInput("acceptForSession", "tool_permission_prompt", approval)).toBe("2");
    expect(adapter.resolveApprovalInput("decline", "tool_permission_prompt", approval)).toBe("4");
    // 승인 화면이 이미 사라졌으면 아무 키도 보내지 않는다.
    expect(adapter.resolveApprovalInput("accept", "tool_permission_prompt", screen("ready"))).toBeNull();
  });

  it("조작 안내가 소문자로 바뀐 1.6.7에서도 승인·메뉴·신뢰 확인을 알아본다 (#412)", () => {
    const approval = screen("approval-1.6.7");
    expect(approval).toContain("↑/↓ navigate · tab amend");
    expect(adapter.detectApproval(approval)).toMatchObject({ requestType: "tool_permission_prompt", executionPermission: true, summary: expect.stringContaining("git log --oneline") });
    expect([adapter.isBusy(approval), adapter.isReady(approval)]).toEqual([false, false]);
    expect((["accept", "acceptForSession", "decline"] as const).map((decision) => adapter.resolveApprovalInput(decision, "tool_permission_prompt", approval))).toEqual(["1", "2", "4"]);
    // 다른 화면은 1.6.4의 실제 화면에서 조작 안내만 소문자로 바꿔 견준다.
    const lower = (name: string): string => screen(name).split("\n").map((line) => /[↑↓]/.test(line) ? line.toLowerCase() : line).join("\n");
    for (const name of ["approval", "approval-collapsed", "model-menu", "slash-menu", "trust"]) {
      const [now, before] = [lower(name), screen(name)]; expect(now, name).not.toBe(before);
      const read = (output: string): unknown[] => [adapter.isBusy(output), adapter.isReady(output), adapter.detectApproval(output)?.requestType, adapter.resolveApprovalInput("accept", "tool_permission_prompt", output)];
      expect(read(now), name).toEqual(read(before));
    }
  });

  it("긴 명령의 줄바꿈과 파일·MCP 승인에서 일회 허용만 고르고 일반 질문·권한 상승은 제외한다", () => {
    const wrapped = screen("approval").replace("in this conversation", "in this\n  conversation").replace("Persist to", "Persist\n  to");
    expect(adapter.detectApproval(wrapped)?.executionPermission).toBe(true);
    for (const [title, choice] of [
      ["Accept this file edit?", "Yes, accept this change"],
      ["Allow access to this file?", "Yes, allow access"],
      ["Allow creation of this file?", "Yes, allow creation"],
      ["Allow calling this tool?", "Yes, allow once"],
    ]) {
      const menu = [title, "> 1. Yes, allow for this task", "  2. " + choice, "  3. No, deny", "↑/↓ Navigate · enter Select"].join("\n");
      expect(adapter.detectApproval(menu)?.executionPermission).toBe(true);
      expect(adapter.resolveApprovalInput("accept", "tool_permission_prompt", menu)).toBe("2");
      expect(adapter.detectApproval(menu.replace(title, "Continue?"))?.executionPermission).toBe(false);
    }
    for (const title of ["Allow administrator elevation?", "Choose a project", "Continue?"]) {
      expect(adapter.detectApproval(wrapped.replace("Run this command?", title))?.executionPermission).toBe(false);
    }
  });

  it("작업 폴더 밖 파일 승인처럼 안내줄이 짧은 화면도 승인으로 알아본다 (#219)", () => {
    // agy 1.6.4에서 256x36 창으로 받은 실제 화면(경로만 바꿈).
    const create = [
      "/home/user/out/답변1.md  +80",
      ...Array.from({ length: 24 }, (_, index) => `${String(index + 1).padStart(4)}  +  항목 ${index + 1}: 비교 설명`),
      "  … 56 more lines (f for full diff)", "Reason: outside workspace", "", "Allow creation of this file?",
      "> 1. Yes, allow creation", "  2. Yes, and always allow non-workspace access", "  3. No, deny creation", "",
      "  ↑/↓ Navigate · f full diff", "esc to cancel" + " ".repeat(200) + "Gemini Neon · high", "",
    ].join("\n");
    const read = [
      "● Explored 1 file (답변1.md) (ctrl+o to expand)", "File access", "─".repeat(60), "Read: /home/user/out/답변1.md",
      "Reason: outside workspace", "", "Allow access to this file?", "> 1. Yes, allow access",
      "  2. Yes, and always allow non-workspace access", "  3. No, deny access", "", "  ↑/↓ Navigate", "esc to cancel",
    ].join("\n");
    for (const output of [create, read]) {
      expect(adapter.detectApproval(output)).toMatchObject({ requestType: "tool_permission_prompt", executionPermission: true });
      expect(adapter.isReady(output)).toBe(false);
      // 폴더 밖을 계속 허용하는 2번은 이번 한 번을 넘으므로 고르지 않는다.
      expect(adapter.resolveApprovalInput("accept", "tool_permission_prompt", output)).toBe("1");
      expect(adapter.resolveApprovalInput("acceptForSession", "tool_permission_prompt", output)).toBe("1");
      expect(adapter.resolveApprovalInput("decline", "tool_permission_prompt", output)).toBe("3");
    }
    // 모르는 질문은 자동 승인하지 않고 사용자에게 보여주며, Yes·No가 없는 메뉴는 승인으로 보지 않는다.
    expect(adapter.detectApproval(read.replace("Allow access to this file?", "Open this link?"))?.executionPermission).toBe(false);
    expect(adapter.detectApproval(["Choose a theme", "> 1. Dark", "  2. Light", "", "  ↑/↓ Navigate", "esc to cancel"].join("\n"))).toBeNull();
  });

  it("작업 폴더 신뢰 확인을 감지하고 커서 위치에 맞는 키를 보낸다", () => {
    const trust = screen("trust");
    expect(adapter.detectApproval(trust)?.requestType).toBe("trust_directory");
    expect(adapter.isReady(trust)).toBe(false);
    expect(adapter.resolveApprovalInput("accept", "trust_directory", trust)).toBe("\r");
    expect(adapter.resolveApprovalInput("decline", "trust_directory", trust)).toBe("\u001b[B\r");
    const cursorOnNo = trust.replace("> Yes, I trust this folder", "  Yes, I trust this folder").replace("  No, exit", "> No, exit");
    expect(adapter.resolveApprovalInput("decline", "trust_directory", cursorOnNo)).toBe("\r");
    expect(adapter.resolveApprovalInput("accept", "trust_directory", cursorOnNo)).toBeNull();
  });

  it("상태줄에서 모델과 권한 모드를 읽는다", () => {
    expect(adapter.detectModel(screen("ready"))).toBe("Gemini 4 Neon");
    expect(adapter.detectPermissionMode(screen("ready"))).toBe("default");
    expect(adapter.detectPermissionMode(screen("mode-accept-edits"))).toBe("accept-edits");
    expect(adapter.parseModelOptions(screen("draft"))).toMatchObject({ currentModel: "Gemini 4 Neon", currentEffort: "high" });
    // agy 1.6.1 상태줄은 모델·강도 뒤에 알림·에이전트 단축키(· ⚑ 1 needs you · alt+[ agents)를 덧붙인다.
    const withAgentsSuffix = "  Press up to edit queued messages    Gemini Neon · high · ⚑ 1 needs you · alt+[ agents";
    expect(adapter.detectModel(withAgentsSuffix)).toBe("Gemini Neon");
    expect(adapter.detectPermissionMode(withAgentsSuffix)).toBe("default");
    expect(adapter.parseModelOptions(withAgentsSuffix)).toMatchObject({ currentModel: "Gemini Neon", currentEffort: "high" });
    const withModeAndSuffix = "  /help for commands    accept-edits · Gemini Neon · xhigh · alt+[ agents";
    expect(adapter.detectModel(withModeAndSuffix)).toBe("Gemini Neon");
    expect(adapter.detectPermissionMode(withModeAndSuffix)).toBe("accept-edits");
    const planWithSuffix = "  /help for commands    plan · Gemini Neon · low · ⚑ 2 needs you · alt+[ agents";
    expect(adapter.detectPermissionMode(planWithSuffix)).toBe("plan");
  });

  it("agy 1.6.1 쿼터 한도 모달을 rate_limit_options로 감지하고 Esc로 닫으며 리셋 시각을 파싱한다", () => {
    const quotaScreen = [
      "⚠ You've reached your Google AI Pro quota limit.",
      "Upgrade to AI Ultra:",
      "https://antigravity.google/g1-upgrade",
      "",
      ">",
      "",
      "Antigravity CLI   quota limit reached",
      "Quota limit reached  (Google AI Pro)",
      "",
      "> Upgrade to AI Ultra",
      "  Higher rate limits and faster quota refreshes",
      "  Add AI credits",
      "  Purchase top-up credits in your browser",
      "  Switch model",
      "  Continue with another available model (/model)",
      "  Not now",
      "  Wait until quota resets 4:22 AM",
      "",
      "Keyboard: ↑/↓ Navigate  enter Select  esc Close",
    ].join("\n");

    const hint = adapter.detectApproval(quotaScreen);
    expect(hint?.requestType).toBe("rate_limit_options");
    expect(hint?.summary).toContain("Wait until quota resets 4:22 AM");
    expect(adapter.isReady(quotaScreen)).toBe(false);
    expect(adapter.isBusy(quotaScreen)).toBe(false);
    expect(adapter.readPromptDraft(quotaScreen)).toBeNull();
    expect(adapter.resolveRateLimitInput("accept", quotaScreen)).toBe("\u001b");
    expect(adapter.resolveApprovalInput("accept", "rate_limit_options", quotaScreen)).toBe("\u001b");
    expect(adapter.resolveRateLimitInput("accept", screen("ready"))).toBeNull();

    const parsedReset = parseResetTime(hint!.summary, new Date(2026, 11, 21, 2, 30, 0));
    expect(parsedReset).not.toBeNull();
    expect(parsedReset!.getHours()).toBe(4);
    expect(parsedReset!.getMinutes()).toBe(22);
  });

  // #232: 쿼터 모달을 설명하는 답변 본문을 모달로 오탐하면 자동 Esc가 생성 중인 답변을 끊고 입력도 거절된다.
  describe("쿼터 한도 모달 오탐 방지 (#232)", () => {
    const rule = "─".repeat(120);
    const status = `${" ".repeat(90)}Gemini Neon · high`;
    // 모달 설명 답변이 화면 하단에 남아 있는 실제 오탐 화면의 본문 줄이다.
    const answerLines = [
      "  • 원인: AntigravityAdapter에 rate_limit_options 감지와 resolveRateLimitInput()이 없어, Quota limit reached (Google AI Pro) 모달이 뜬 상태로 입력창이 막혔습니다.",
      "  • 수정:",
      "    • Quota limit reached / Antigravity CLI quota limit reached + Not now / Wait until quota resets ... 모달을 rate_limit_options로 감지합니다.",
      "    • 감지 즉시 resolveRateLimitInput()이 Esc(\\u001b)를 보내 모달을 닫고 Switch model·Upgrade to AI 대신 대기합니다.",
      "",
    ];

    it("입력창 아래 실측 배치(가로줄·하단 상태줄)의 모달은 그대로 감지한다", () => {
      const realModal = [
        "⚠ You've reached your Google AI Pro quota limit.",
        rule, ">", rule,
        "Antigravity CLI   quota limit reached",
        "Quota limit reached  (Google AI Pro)",
        "",
        "> Upgrade to AI Ultra",
        "  Higher rate limits and faster quota refreshes",
        "  Switch model",
        "  Continue with another available model (/model)",
        "  Not now",
        "  Wait until quota resets 4:22 AM",
        "",
        "Keyboard: ↑/↓ Navigate  enter Select  esc Close",
        "",
        status,
      ].join("\n");
      const hint = adapter.detectApproval(realModal);
      expect(hint?.requestType).toBe("rate_limit_options");
      expect(hint?.summary).toContain("Wait until quota resets 4:22 AM");
      expect(hint?.summary).not.toContain("You've reached");
      expect(adapter.resolveRateLimitInput("accept", realModal)).toBe("\u001b");
    });

    it("답변 본문에 모달 문구가 섞인 입력 대기 화면은 모달로 보지 않고 입력 가능으로 판정한다", () => {
      const readyScreen = [...answerLines, rule, ">", rule, "? for shortcuts"].join("\n");
      expect(adapter.detectApproval(readyScreen)).toBeNull();
      expect(adapter.resolveRateLimitInput("accept", readyScreen)).toBeNull();
      expect(adapter.isReady(readyScreen)).toBe(true);
      expect(adapter.readPromptDraft(readyScreen)).toBe("");
    });

    it("모달 문구를 담은 답변을 생성하는 중에는 Esc를 보내지 않고 작업 중으로 판정한다", () => {
      const busyScreen = [...answerLines, "⠋ Generating…", rule, ">", rule, "esc to cancel"].join("\n");
      expect(adapter.detectApproval(busyScreen)).toBeNull();
      expect(adapter.resolveRateLimitInput("accept", busyScreen)).toBeNull();
      expect(adapter.isBusy(busyScreen)).toBe(true);
    });

    it("모달 문구가 남은 채 열린 Rewind 메뉴(esc Cancel)는 쿼터 모달이 아니다", () => {
      const rewindMenu = [
        ...answerLines,
        "  ⎿  Interrupted · What should Antigravity CLI do instead?",
        rule, ">", rule,
        "Rewind Conversation (chat only)",
        "Workspace and artifact files are left untouched.",
        "",
        "  Not now",
        "    (just now)",
        "",
        "> (current)",
        "",
        "Keyboard: ↑/↓ Navigate  enter Select  esc Cancel",
        "",
        status,
      ].join("\n");
      expect(adapter.detectApproval(rewindMenu)?.requestType).not.toBe("rate_limit_options");
      expect(adapter.resolveRateLimitInput("accept", rewindMenu)).toBeNull();
    });

    it("답변이 모달 화면을 줄 그대로 인용해도 맨 아래가 입력창이면 모달로 보지 않는다", () => {
      const quoted = [
        "Antigravity CLI   quota limit reached",
        "  Not now",
        "  Wait until quota resets 4:22 AM",
        "Keyboard: ↑/↓ Navigate  enter Select  esc Close",
        rule, ">", rule, "? for shortcuts",
      ].join("\n");
      expect(adapter.detectApproval(quoted)).toBeNull();
      expect(adapter.isReady(quoted)).toBe(true);
    });
  });

  it("Antigravity 초기화 고정용 keepalive 대화만 숨기고 일반 hi 인사는 유지한다", () => {
    const { transcripts } = createAppData([
      {
        summary: { id: "agy-keepalive-1", title: "keepalive", cwd: "/tmp/wam-agy-keepalive-abc" },
        records: [userInput(0, ANTIGRAVITY_USAGE_KEEPALIVE_PROMPT, "2026-12-21T00:00:00Z")],
      },
      {
        summary: { id: "agy-normal-hi", title: "hi", cwd: "/home/user/project" },
        records: [userInput(0, "hi", "2026-12-21T00:01:00Z")],
      },
    ]);
    expect(adapter.isHiddenHistoryFile(transcripts[0]!)).toBe(true);
    expect(adapter.isHiddenHistoryFile(transcripts[1]!)).toBe(false);
  });
});

describe("Antigravity 실행·사용량·모델", () => {
  it("새 대화와 재개는 Auto로 실행하고 읽기 전용 프로필은 Plan을 유지한다", () => {
    const adapter = new AntigravityAdapter();
    expect(adapter.createLaunch("/repo")).toEqual({ command: "agy", args: ["--mode", "auto"] });
    expect(adapter.createLaunch("/repo", "conv-1").args).toEqual(["--mode", "auto", "--conversation", "conv-1"]);
    const profile = { sandbox: "read-only" as const, approvalMode: "never" as const, model: "gemini-4-carbon-low", reasoningEffort: "low", additionalWritePaths: ["/data"], allowedTools: [], disallowedTools: [] };
    const writable = { ...profile, sandbox: "workspace-write" as const, approvalMode: "on-request" as const };
    expect(adapter.createLaunch("/repo", "conv-1", undefined, writable).args).toEqual(["--mode", "auto", "--model", "gemini-4-carbon-low", "--effort", "low", "--add-dir", "/data", "--conversation", "conv-1"]);
    expect(adapter.createLaunch("/repo", undefined, undefined, profile).args).toEqual(["--mode", "plan", "--model", "gemini-4-carbon-low", "--effort", "low", "--add-dir", "/data"]);
    expect(() => adapter.createLaunch("/repo", undefined, undefined, { ...profile, allowedTools: ["Bash"] })).toThrow("도구 허용·차단");
  });

  it("agy usage --json의 그룹·버킷을 사용량 창으로 바꾸고 미로그인·깨진 출력을 구분한다", () => {
    const payload = {
      conversation_id: "", status: "SUCCESS", response: "",
      command: { name: "usage", data: { groups: [
        { name: "Gemini Models", buckets: [
          { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.9058926105499268, reset_time: "2026-12-18T06:37:00Z" },
          { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "2026-12-17T14:52:02Z" },
        ] },
        { name: "Claude and GPT models", buckets: [
          { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
          { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.25, reset_time: "2026-12-17T12:00:00Z" },
        ] },
      ] } },
    };
    const record = parseAntigravityUsageOutput(JSON.stringify(payload), "", new Date("2026-12-17T10:00:00Z"));
    expect(record).toMatchObject({ provider: "antigravity", data_status: "fresh", error_code: null, used_percent: 0, remaining_percent: 100, reset_at: "2026-12-17T14:52:02.000Z" });
    const windows = JSON.parse(record.details_json ?? "{}").windows;
    expect(windows.map((window: Record<string, unknown>) => [window.id, window.label, window.usedPercent, window.resetAt])).toEqual([
      ["gemini-weekly", "Gemini Weekly limit", 9.4, "2026-12-18T06:37:00.000Z"],
      ["gemini-5h", "Gemini 5-hour limit", 0, "2026-12-17T14:52:02.000Z"],
      ["3p-weekly", "Claude·GPT Weekly limit", 0, null],
      ["3p-5h", "Claude·GPT 5-hour limit", 75, "2026-12-17T12:00:00.000Z"],
    ]);
    // 초기화 시각이 이미 지난 응답은 오래된 값으로 표시한다(날짜가 있는 ISO 시각을 그대로 비교).
    expect(parseAntigravityUsageOutput(JSON.stringify(payload), "", new Date("2026-12-19T00:00:00Z")).data_status).toBe("stale");
    expect(parseAntigravityUsageOutput("", "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.")).toMatchObject({ data_status: "unavailable", error_code: "auth_required" });
    expect(parseAntigravityUsageOutput("not json", "")).toMatchObject({ data_status: "unavailable", error_code: "parse_failed" });
  });

  it("agy models 출력을 모델 목록으로 바꾼다", () => {
    const options = parseAntigravityModelsOutput("Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\n");
    expect(options.models.map((model) => [model.id, model.label])).toEqual([["gemini-4-neon-high", "Gemini 4 Neon (High)"], ["claude-opus-5-5-low", "Claude Opus 5.5 (Low)"]]);
    expect(options.efforts).toEqual([]);
    expect(() => parseAntigravityModelsOutput("Fetching available models...\n")).toThrow();
  });

  it("데이터 폴더 전용 환경변수가 없는 Antigravity는 추가 계정 환경을 만들지 않는다", () => {
    expect(configDirEnvironmentName("grok")).toBe("GROK_HOME");
    expect(() => configDirEnvironmentName("antigravity")).toThrow("추가 계정을 지원하지 않습니다");
  });
});
