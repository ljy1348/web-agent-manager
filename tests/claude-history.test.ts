import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeAdapter, ensureClaudeOnboardingComplete, ensureClaudeWorkspaceTrusted } from "../src/server/providers/claude";
import { recordedEnd } from "../src/server/services/turn-results.js";
import type { TmuxIO } from "../src/server/providers/provider";
import { USAGE_KEEPALIVE_PROMPT } from "../src/shared/usage-keepalive";
import { splitMessageContent } from "../src/client/message-display";

// ~/.claude/sessions/<pid>.json을 임시 디렉터리로 흉내내기 위해 os.homedir()을 잠깐 바꿔치기한다.
function withFakeClaudeSessionsDir(entries: Record<string, unknown>[]): void {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-home-"));
  fs.mkdirSync(path.join(home, ".claude", "sessions"), { recursive: true });
  entries.forEach((entry, index) => {
    fs.writeFileSync(path.join(home, ".claude", "sessions", `${index}.json`), JSON.stringify(entry));
  });
  vi.spyOn(os, "homedir").mockReturnValue(home);
}

// Claude API 프로토콜은 도구 실행 결과를 "user" 역할 턴으로 되돌려주므로,
// 실제 사람이 입력한 메시지와 구분되는지 검증한다.
function writeFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-history-"));
  const file = path.join(dir, "session.jsonl");
  const lines = [
    { type: "user", sessionId: "s1", cwd: "/home/testuser/web-agent-manager", message: { content: "ㅎㅇ" }, timestamp: "2026-07-06T00:00:00.000Z" },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "git status" } }] }, timestamp: "2026-07-06T00:00:01.000Z" },
    { type: "user", message: { content: [{ tool_use_id: "t1", type: "tool_result", content: "on branch main" }] }, timestamp: "2026-07-06T00:00:02.000Z" },
    { type: "assistant", message: { content: [{ type: "text", text: "확인했습니다." }] }, timestamp: "2026-07-06T00:00:03.000Z" },
  ];
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
  return file;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Claude 세션 기록 파싱", () => {
  it("Opus 5.5의 분리된 진행 설명을 기본 표시하고 빈 블록·서명은 표시하지 않는다", () => {
    const file = writeFixture();
    const records = [
      { uuid: "empty", type: "assistant", message: { model: "claude-opus-5-5", content: [{ type: "thinking", thinking: "", signature: "opaque-signature" }] } },
      { uuid: "progress", type: "assistant", timestamp: "2026-09-26T14:30:24.735Z", message: { id: "same-response", model: "claude-opus-5-5", stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 2 }, content: [{ type: "thinking", thinking: "메모리에 저장해둔 확인 절차에 따라 먼저 기록을 확인하겠습니다.", signature: "opaque-signature" }] } },
      // 실제 CLI는 같은 API 응답의 분할 레코드마다 같은 usage를 붙인다(#134).
      { uuid: "tool", type: "assistant", timestamp: "2026-09-26T14:30:25.000Z", message: { id: "same-response", model: "claude-opus-5-5", stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 2 }, content: [{ type: "tool_use", name: "Bash", input: { command: "pwd" } }] } },
      { uuid: "redacted", type: "assistant", message: { model: "claude-opus-5-5", content: [{ type: "redacted_thinking", data: "opaque-redacted-data" }] } },
    ];
    fs.appendFileSync(file, `\n${records.map((record) => JSON.stringify(record)).join("\n")}`);
    const adapter = new ClaudeAdapter("", {});
    const session = adapter.parseHistoryFile(file)!;
    const progress = session.messages.find((message) => message.id === "progress")!;
    expect(progress).toMatchObject({ role: "assistant", kind: "progress_update", createdAt: "2026-09-26T14:30:24.735Z" });
    // 분할 레코드의 usage는 한 번만 더하고(12), 숨겨지는 도구 호출 대신 보이는 진행 설명에 턴 합계로 표시한다.
    expect(progress.tokenUsage?.totalTokens).toBe(12);
    expect(session.messages.find((message) => message.id === "tool")?.tokenUsage).toBeUndefined();
    expect(session.tokenEvents?.map((event) => event.key)).toEqual(["claude:same-response"]);
    expect(splitMessageContent(progress)).toMatchObject({ primary: "메모리에 저장해둔 확인 절차에 따라 먼저 기록을 확인하겠습니다.", details: [] });
    expect(session.messages.some((message) => message.id === "empty" || message.id === "redacted")).toBe(false);
    expect(JSON.stringify(session.messages)).not.toContain("opaque-");
    expect(adapter.evaluateHistorySync({ session, last: progress, newMessages: [progress], isTurnEnd: false })).toEqual({ markBusy: true, clearBusy: false, notifyCompletion: false });
  });

  it("새 모델도 CLI가 표시용으로 남긴 진행 설명은 보여주고, 표시가 없는 thinking은 숨긴다", () => {
    const file = writeFixture();
    const thinking = (uuid: string, text: string, extra: Record<string, unknown>) => ({ uuid, type: "assistant", ...extra, message: { model: "claude-opus-5-6", stop_reason: "tool_use", content: [{ type: "thinking", thinking: text, signature: "opaque" }] } });
    fs.appendFileSync(file, `\n${[
      thinking("shown", "원인을 찾아 수정하겠습니다.", { thinkingDisplay: "updates" }),
      thinking("blank", "", { thinkingDisplay: "updates" }),
      thinking("hidden", "표시용이 아닌 글", {}),
    ].map((record) => JSON.stringify(record)).join("\n")}`);
    const messages = new ClaudeAdapter("", {}).parseHistoryFile(file)!.messages;
    expect(messages.at(-1)).toMatchObject({ id: "shown", kind: "progress_update", content: "원인을 찾아 수정하겠습니다." });
  });

  it("Opus 5.5 진행 설명과 도구가 한 레코드에 있으면 순서를 유지하고 본문을 숨기지 않는다", () => {
    const file = writeFixture();
    fs.appendFileSync(file, `\n${JSON.stringify({ uuid: "combined", type: "assistant", message: { model: "claude-opus-5-5", stop_reason: "tool_use", content: [
      { type: "thinking", thinking: "파일 위치를 찾았습니다. 다음으로 내용을 확인하겠습니다.", signature: "opaque" },
      { type: "text", text: "확인 중입니다." },
      { type: "tool_use", name: "Read", input: { file_path: "/tmp/example.txt" } },
    ] } })}`);
    const message = new ClaudeAdapter("", {}).parseHistoryFile(file)!.messages.at(-1)!;
    expect(message.kind).toBe("tool_call");
    expect(splitMessageContent(message)).toMatchObject({ primary: "파일 위치를 찾았습니다. 다음으로 내용을 확인하겠습니다.\n확인 중입니다.", details: ['[도구: Read]\n{\n  "file_path": "/tmp/example.txt"\n}'] });
  });

  it.each(["claude-opus-5", "claude-sonnet-5", undefined])("다른 모델(%s)의 thinking은 기존처럼 제외한다", (model) => {
    const file = writeFixture();
    fs.appendFileSync(file, `\n${JSON.stringify({ type: "assistant", message: { model, content: [{ type: "thinking", thinking: "표시 대상이 아닌 블록", signature: "opaque" }] } })}`);
    expect(new ClaudeAdapter("", {}).parseHistoryFile(file)?.messages).toHaveLength(4);
  });

  it("상태 조회 전용 실행은 인증과 내장 명령만 남기는 경량 모드를 사용한다", () => {
    const adapter = new ClaudeAdapter("/tmp/settings.json", { WAM_HOOK: "enabled" });
    // 조회용 실행은 대화 기록을 남기지 않는다. 남기면 Claude 앱에 제목 없는 세션이 쌓인다(#183).
    expect(adapter.createMonitorLaunch("/tmp")).toEqual({ command: "claude", args: ["--safe-mode", "--ax-screen-reader"], env: { CLAUDE_CODE_SKIP_PROMPT_HISTORY: "1" } });
    // 사용자가 시작한 채팅은 기록이 있어야 이어서 할 수 있다.
    expect(adapter.createLaunch("/tmp").env ?? {}).not.toHaveProperty("CLAUDE_CODE_SKIP_PROMPT_HISTORY");
    expect(adapter.createLaunch("/tmp").args).toEqual(["--settings", "/tmp/settings.json"]);
    expect(adapter.supportsNewSessionId).toBe(true);
    expect(adapter.createLaunch("/tmp", undefined, "11111111-1111-4111-8111-111111111111").args).toEqual([
      "--settings", "/tmp/settings.json", "--session-id", "11111111-1111-4111-8111-111111111111",
    ]);
    expect(adapter.createLaunch("/tmp", "resume-1", "11111111-1111-4111-8111-111111111111").args).toEqual([
      "--settings", "/tmp/settings.json", "--resume", "resume-1",
    ]);
    expect(adapter.promptQuirks).toMatchObject({ pasteSubmitDelayMs: 160, verifyPromptSubmission: true });
    // /usage 화면이 열린 채로 다음 주기에 다시 /usage를 보내면 무시돼 값이 영원히 굳는다(실측) — 다음 조회 전에 닫아야 한다.
    expect(adapter.usageScreenCloseInput).toBe("\u001b");
  });

  it("pinned project profile을 제한 모드와 공급자 CLI 옵션으로 적용한다", () => {
    const adapter = new ClaudeAdapter("/tmp/settings.json", {});
    const args = adapter.createLaunch("/tmp", undefined, "11111111-1111-4111-8111-111111111111", {
      sandbox: "read-only", approvalMode: "on-request", model: "claude-profile", reasoningEffort: "high",
      additionalWritePaths: [], allowedTools: ["Read"], disallowedTools: ["WebFetch"],
    }).args;
    expect(args).toEqual([
      "--settings", "/tmp/settings.json", "--restricted", "--permission-mode", "plan", "--model", "claude-profile",
      "--effort", "high", "--allowedTools", "Read", "--disallowedTools", "WebFetch",
      "--session-id", "11111111-1111-4111-8111-111111111111",
    ]);
  });

  it("도구 실행 결과 턴을 user가 아닌 tool 역할로 분류한다", () => {
    const session = new ClaudeAdapter("", {}).parseHistoryFile(writeFixture());
    expect(session?.messages.map((message) => ({ role: message.role, kind: message.kind }))).toEqual([
      { role: "user", kind: "text" },
      { role: "assistant", kind: "tool_call" },
      { role: "tool", kind: "tool_result" },
      { role: "assistant", kind: "text" },
    ]);
  });

  it("제목은 실제 사용자 메시지에서만 뽑는다", () => {
    const session = new ClaudeAdapter("", {}).parseHistoryFile(writeFixture());
    expect(session?.title).toBe("ㅎㅇ");
  });

  // #100: 새 Claude Code(2.1.346~)는 여러 줄 입력을 태그로 감싸 기록한다(실측 형태). 원문과 달라지면 위임 완료를 못 알아본다.
  it("pasted_content 태그로 감싼 입력은 보낸 원문으로 되돌리고, 도구 결과와 짝이 안 맞는 태그는 그대로 둔다", () => {
    const file = writeFixture();
    const prompt = "[WAM 토론 1라운드]\n\n주제:\n가격은 $1 입니다\n- 규칙";
    const wrap = (text: string, id = "6f56") => `<pasted_content id="${id}">\n${text}\n</pasted_content id="${id}">`;
    const records = [
      { type: "user", uuid: "wrapped", timestamp: "2026-07-06T00:00:04.000Z", message: { content: `\n\n${wrap(prompt)}\n` } },
      { type: "user", uuid: "mixed", timestamp: "2026-07-06T00:00:05.000Z", message: { content: [{ type: "text", text: `앞 글\n${wrap("붙인 글")}\n뒤 글` }] } },
      { type: "attachment", uuid: "queued-wrapped", timestamp: "2026-07-06T00:00:06.000Z", attachment: { type: "queued_command", prompt: wrap(prompt), commandMode: "prompt", origin: { kind: "human" } } },
      { type: "user", uuid: "mismatch", timestamp: "2026-07-06T00:00:07.000Z", message: { content: "<pasted_content id=\"a\">\n글\n</pasted_content id=\"b\">" } },
      { type: "user", uuid: "tool", timestamp: "2026-07-06T00:00:08.000Z", message: { content: [{ type: "tool_result", tool_use_id: "t", content: wrap("파일 내용") }] } },
    ];
    fs.appendFileSync(file, `\n${records.map((record) => JSON.stringify(record)).join("\n")}`);
    const messages = new ClaudeAdapter("", {}).parseHistoryFile(file)!.messages;
    const content = (id: string) => messages.find((message) => message.id === id)?.content;
    expect(content("wrapped")).toBe(prompt);
    expect(content("mixed")).toBe("앞 글\n붙인 글\n뒤 글");
    expect(content("queued-wrapped")).toBe(prompt);
    expect(content("mismatch")).toContain("<pasted_content id=\"a\">");
    expect(content("tool")).toContain("<pasted_content id=\"6f56\">");
  });

  // #239: 작업 중 입력은 user 레코드 없이 queue-operation과 queued_command 첨부로만 남는다(실측 레코드 형태).
  it("작업 중 사람이 보낸 입력은 보낸 시각의 user 메시지로 읽고 작업 알림·서브에이전트 보고는 제외한다", () => {
    const file = writeFixture();
    const prompt = "테스트 돌리는건 괜찮은데\n서버 사양 확인해서 돌리라고...";
    const midTurn = [
      { type: "queue-operation", operation: "enqueue", timestamp: "2026-07-06T00:00:01.500Z", content: prompt },
      { type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", timestamp: "2026-07-06T00:00:02.100Z", content: prompt },
      { type: "attachment", uuid: "queued-human", timestamp: "2026-07-06T00:00:01.500Z", attachment: { type: "queued_command", prompt, commandMode: "prompt", origin: { kind: "human" }, timestamp: "2026-07-06T00:00:01.500Z", humanTurn: true } },
      { type: "attachment", uuid: "queued-task", timestamp: "2026-07-06T00:00:02.200Z", attachment: { type: "queued_command", prompt: "<task-notification>\n<task-id>abc</task-id>\n</task-notification>", commandMode: "task-notification", origin: { kind: "task-notification" } } },
      { type: "attachment", uuid: "queued-peer", timestamp: "2026-07-06T00:00:02.300Z", isMeta: true, attachment: { type: "queued_command", prompt: "<agent-message from=\"a1\">\n[Subagent hand-back]\n</agent-message>", commandMode: "prompt", origin: { kind: "peer" } } },
      { type: "attachment", uuid: "queued-unclassified", timestamp: "2026-07-06T00:00:02.400Z", attachment: { type: "queued_command", prompt: "서브에이전트 검증 지시", origin: { kind: "unclassified" } } },
      { type: "attachment", uuid: "other-attachment", timestamp: "2026-07-06T00:00:02.500Z", attachment: { type: "edited_text_file", filename: "a.ts" } },
    ];
    const adapter = new ClaudeAdapter("", {});
    const previous = adapter.parseHistoryFile(file)!;
    const lines = midTurn.map((line) => JSON.stringify(line));
    fs.appendFileSync(file, `\n${lines.join("\n")}`);

    for (const session of [adapter.parseHistoryFile(file)!, adapter.appendHistoryLines(file, previous, lines)!]) {
      const added = session.messages.slice(previous.messages.length);
      expect(added).toEqual([{ id: "queued-human", role: "user", kind: "text", content: prompt, createdAt: "2026-07-06T00:00:01.500Z" }]);
    }
  });

  it("/exit 같은 로컬 명령 실행과 결과 출력은 user가 아닌 system 역할로 분류한다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-history-"));
    const file = path.join(dir, "session.jsonl");
    const lines = [
      { type: "user", sessionId: "s1", cwd: "/home/testuser/web-agent-manager", message: { content: "ㅎㅇ" }, timestamp: "2026-07-06T00:00:00.000Z" },
      { type: "user", content: "<command-name>/exit</command-name>\n<command-message>exit</command-message>\n<command-args></command-args>", timestamp: "2026-07-06T00:00:01.000Z" },
      { type: "user", content: "<local-command-stdout>Bye!</local-command-stdout>", timestamp: "2026-07-06T00:00:02.000Z" },
    ];
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
    const session = new ClaudeAdapter("", {}).parseHistoryFile(file);
    expect(session?.messages.map((message) => ({ role: message.role, kind: message.kind }))).toEqual([
      { role: "user", kind: "text" },
      { role: "system", kind: "local_command" },
      { role: "system", kind: "local_command" },
    ]);
  });

  it("CLI가 넣은 스킬 설명·안내는 system으로 빼고, 직접 입력한 스킬은 친 문장 그대로 user로 남긴다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-history-"));
    const file = path.join(dir, "session.jsonl");
    const user = (content: unknown, extra: Record<string, unknown> = {}) => ({ type: "user", sessionId: "s1", cwd: "/workspace/sample", message: { role: "user", content }, timestamp: "2026-12-22T12:49:00.000Z", ...extra });
    const lines = [
      user("<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>첫 줄\n둘째 줄</command-args>"),
      user([{ type: "text", text: "Base directory for this skill: /skills/review\n\n# 검토" }], { isMeta: true, turnCompanion: true }),
      user("<command-message>review</command-message>\n<command-name>/review</command-name>"),
      user("(Re-invocation of /review — the skill instructions were previously loaded)", { isMeta: true }),
      user("[Image: original 2808x3310, displayed at 1697x2000.]", { isMeta: true }),
      user("<local-command-caveat>The command below was run directly</local-command-caveat>", { isMeta: true }),
      user("Base directory for this skill: 이 문구가 무슨 뜻이야?"),
    ];
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
    const adapter = new ClaudeAdapter("", {});
    const messages = adapter.parseHistoryFile(file)!.messages;
    expect(messages.map((message) => [message.role, message.kind])).toEqual([
      ["user", "text"], ["system", "skill_instructions"], ["user", "text"], ["system", "skill_instructions"],
      ["system", "cli_note"], ["system", "local_command"], ["user", "text"],
    ]);
    expect(messages[0].content).toBe("/review 첫 줄\n둘째 줄");
    expect(messages[2].content).toBe("/review");
    // 직접 입력한 스킬도 새 작업의 시작으로 보고, 설명문만 추가된 것은 시작으로 보지 않는다.
    const decide = (newMessages: typeof messages) => adapter.evaluateHistorySync({ newMessages, last: newMessages.at(-1), isTurnEnd: false } as never).markBusy;
    expect(decide(messages.slice(0, 2))).toBe(true);
    expect(decide(messages.slice(1, 2))).toBe(false);
    expect(splitMessageContent(messages[1])).toMatchObject({ primary: "", detailLabel: "스킬 설명 보기(자동 입력)" });
  });

  it("서브에이전트(Task) 완료 알림은 user가 아니라 system 역할로 분류한다", () => {
    // 백그라운드 서브에이전트나 백그라운드 명령이 끝나면 그 결과가 tool_result가 아니라 순수 텍스트로
    // "user" 역할 턴에 주입된다(실제 사람이 입력한 게 아니라 하네스가 비동기로 알려주는 완료 통지).
    // 실제 chat_72 세션에서 재현·확인된 형태 그대로 고정한다.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-history-"));
    const file = path.join(dir, "session.jsonl");
    const lines = [
      { type: "user", sessionId: "s1", cwd: "/home/testuser/web-agent-manager", message: { content: "조사해줘" }, timestamp: "2026-07-06T00:00:00.000Z" },
      {
        type: "user",
        message: { content: "<task-notification>\n<task-id>abc123</task-id>\n<status>completed</status>\n<result>조사 결과입니다.</result>\n</task-notification>" },
        timestamp: "2026-07-06T00:00:01.000Z",
      },
    ];
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
    const session = new ClaudeAdapter("", {}).parseHistoryFile(file);
    expect(session?.messages.map((message) => ({ role: message.role, kind: message.kind }))).toEqual([
      { role: "user", kind: "text" },
      { role: "system", kind: "task_notification" },
    ]);
  });

  it("compact 자동 요약 턴은 user가 아니라 system 역할로 분류한다", () => {
    // /compact나 컨텍스트 한도 초과로 자동 압축이 실행되면, CLI가 그 요약 전체를 다음 턴을 잇기 위한
    // "user" 역할 턴으로 주입한다 — isCompactSummary 플래그가 없으면 실제 사람이 그 긴 요약문을 통째로
    // 직접 친 것처럼 채팅 말풍선에 보였다(실사용 보고로 확인, chat 125에서 재현).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-history-"));
    const file = path.join(dir, "session.jsonl");
    const lines = [
      { type: "user", sessionId: "s1", cwd: "/home/testuser/web-agent-manager", message: { content: "긴 대화 이어가자" }, timestamp: "2026-07-06T00:00:00.000Z" },
      {
        type: "user",
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
        message: { role: "user", content: "This session is being continued from a previous conversation that ran out of context. Summary: ..." },
        timestamp: "2026-07-06T00:00:01.000Z",
      },
    ];
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
    const session = new ClaudeAdapter("", {}).parseHistoryFile(file);
    expect(session?.messages.map((message) => ({ role: message.role, kind: message.kind }))).toEqual([
      { role: "user", kind: "text" },
      { role: "system", kind: "compact_summary" },
    ]);
  });

  it("assistant 응답에 기록된 모델 id를 세션의 현재 모델로 읽는다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-history-"));
    const file = path.join(dir, "session.jsonl");
    const lines = [
      { type: "user", sessionId: "s1", cwd: "/home/testuser/web-agent-manager", message: { content: "ㅎㅇ" }, timestamp: "2026-07-06T00:00:00.000Z" },
      { type: "assistant", message: { content: [{ type: "text", text: "안녕하세요" }], model: "claude-sonnet-5" }, timestamp: "2026-07-06T00:00:01.000Z" },
    ];
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
    const session = new ClaudeAdapter("", {}).parseHistoryFile(file);
    expect(session?.model).toBe("Sonnet 5");
  });

  it("assistant 응답의 입력·캐시·출력 토큰 사용량을 보존한다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-history-"));
    const file = path.join(dir, "session.jsonl");
    const lines = [
      { type: "user", sessionId: "s1", cwd: "/home/testuser/web-agent-manager", message: { content: "ㅎㅇ" }, timestamp: "2026-07-06T00:00:00.000Z" },
      {
        type: "assistant",
        message: {
          content: [{ type: "text", text: "1" }],
          usage: { input_tokens: 2, cache_creation_input_tokens: 6519, cache_read_input_tokens: 13740, output_tokens: 3 },
        },
        timestamp: "2026-07-06T00:00:01.000Z",
      },
    ];
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));

    expect(new ClaudeAdapter("", {}).parseHistoryFile(file)?.messages.at(-1)?.tokenUsage).toEqual({
      inputTokens: 2,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 6519,
      cacheReadInputTokens: 13740,
      outputTokens: 3,
      reasoningOutputTokens: 0,
      totalTokens: 20264,
    });
  });

  it("Claude assistant end_turn은 완료 판정용 kind로 표시한다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-history-"));
    const file = path.join(dir, "session.jsonl");
    const lines = [
      { type: "user", sessionId: "s1", cwd: "/home/testuser/web-agent-manager", message: { content: "ㅎㅇ" }, timestamp: "2026-07-06T00:00:00.000Z" },
      { type: "assistant", message: { content: [{ type: "text", text: "완료" }], stop_reason: "end_turn" }, timestamp: "2026-07-06T00:00:01.000Z" },
    ];
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
    const session = new ClaudeAdapter("", {}).parseHistoryFile(file);
    expect(session?.messages.at(-1)?.kind).toBe("turn_end");
  });

  it("Claude assistant 메시지에 도구 호출 블록이 있으면 end_turn이어도 완료로 보지 않는다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-history-"));
    const file = path.join(dir, "session.jsonl");
    const lines = [
      { type: "user", sessionId: "s1", cwd: "/home/testuser/web-agent-manager", message: { content: "확인해줘" }, timestamp: "2026-07-06T00:00:00.000Z" },
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Task", input: { description: "조사" } }], stop_reason: "end_turn" },
        timestamp: "2026-07-06T00:00:01.000Z",
      },
    ];
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
    const session = new ClaudeAdapter("", {}).parseHistoryFile(file);
    expect(session?.messages.at(-1)?.kind).toBe("tool_call");
  });

  it("Claude가 대화 중 계속 갱신하는 aiTitle 중 가장 최근 값을 displayTitle로 읽는다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-history-"));
    const file = path.join(dir, "session.jsonl");
    const lines = [
      { type: "user", sessionId: "s1", cwd: "/home/testuser/web-agent-manager", message: { content: "인터넷 검색으로 프로젝트 수요 좀 체크해봐" }, aiTitle: "프로젝트 수요 조사 준비", timestamp: "2026-07-06T00:00:00.000Z" },
      { type: "assistant", message: { content: [{ type: "text", text: "확인해볼게요" }] }, aiTitle: "프로젝트 시장 수요 조사", timestamp: "2026-07-06T00:00:01.000Z" },
    ];
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
    const session = new ClaudeAdapter("", {}).parseHistoryFile(file);
    expect(session?.displayTitle).toBe("프로젝트 시장 수요 조사");
    expect(session?.title).toBe("인터넷 검색으로 프로젝트 수요 좀 체크해봐");
  });

  it("aiTitle이 없는 세션은 displayTitle이 null이라 원래 첫 메시지 제목만 쓴다", () => {
    const session = new ClaudeAdapter("", {}).parseHistoryFile(writeFixture());
    expect(session?.displayTitle).toBeNull();
  });

  it("nameSource가 derived(자동 생성 기본값)인 CLI 표시 이름은 폴더명 반복이라 무시하고 aiTitle을 쓴다", () => {
    const file = writeFixture();
    withFakeClaudeSessionsDir([
      { sessionId: "s1", name: "web-agent-manager-50", nameSource: "derived", kind: "interactive", updatedAt: 1 },
    ]);
    fs.appendFileSync(file, `\n${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "네" }] }, aiTitle: "인사 나누기", timestamp: "2026-07-06T00:00:01.000Z" })}`);
    const session = new ClaudeAdapter("", {}).parseHistoryFile(file);
    expect(session?.displayTitle).toBe("인사 나누기");
  });

  it("실제로 /rename한 CLI 표시 이름(nameSource 없음)은 aiTitle보다 우선한다", () => {
    const file = writeFixture();
    withFakeClaudeSessionsDir([
      { sessionId: "s1", name: "test", kind: "interactive", updatedAt: 1 },
    ]);
    fs.appendFileSync(file, `\n${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "네" }] }, aiTitle: "인사 나누기", timestamp: "2026-07-06T00:00:01.000Z" })}`);
    const session = new ClaudeAdapter("", {}).parseHistoryFile(file);
    expect(session?.displayTitle).toBe("test");
  });

  it("백그라운드 작업(kind:bg)의 name은 세션 이름이 아니라 작업 설명이라 무시한다", () => {
    const file = writeFixture();
    withFakeClaudeSessionsDir([
      { sessionId: "s1", name: "14003으로 변경", kind: "bg", updatedAt: 1 },
    ]);
    const session = new ClaudeAdapter("", {}).parseHistoryFile(file);
    expect(session?.displayTitle).toBeNull();
  });

  it("사용자 대화가 없는 Claude 상태 조회용 JSONL은 세션으로 등록하지 않는다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-history-"));
    const file = path.join(dir, "session.jsonl");
    const lines = [
      { type: "summary", sessionId: "s1", cwd: "/home/testuser/web-agent-manager", summary: "web-agent-manager" },
      { type: "system", sessionId: "s1", cwd: "/home/testuser/web-agent-manager", content: "Claude Code" },
    ];
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
    expect(new ClaudeAdapter("", {}).parseHistoryFile(file)).toBeNull();
  });

  it("로컬 명령만 있는 Claude 기록은 빈 채팅으로 등록하지 않고 숨김 처리한다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-history-"));
    const file = path.join(dir, "session.jsonl");
    const lines = [
      { type: "mode", sessionId: "s1" },
      { type: "permission-mode", sessionId: "s1" },
      { type: "system", subtype: "local_command", sessionId: "s1", cwd: "/home/testuser/web-agent-manager", content: "<command-name>/status</command-name>\n<command-message>status</command-message>\n<command-args></command-args>" },
      { type: "system", subtype: "local_command", sessionId: "s1", cwd: "/home/testuser/web-agent-manager", content: "<local-command-stdout>web-agent-manager</local-command-stdout>" },
      { type: "last-prompt", sessionId: "s1" },
    ];
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
    const adapter = new ClaudeAdapter("", {});
    expect(adapter.parseHistoryFile(file)).toBeNull();
    expect(adapter.isHiddenHistoryFile(file)).toBe(true);
  });

  it("사용량 창 활성화 단답 기록은 일반 채팅으로 등록하지 않는다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-history-"));
    const file = path.join(dir, "session.jsonl");
    const lines = [
      { type: "user", sessionId: "usage-keepalive", cwd: "/home/testuser/web-agent-manager", message: { content: USAGE_KEEPALIVE_PROMPT } },
      { type: "assistant", sessionId: "usage-keepalive", cwd: "/home/testuser/web-agent-manager", message: { content: "1", stop_reason: "end_turn" } },
    ];
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));

    expect(new ClaudeAdapter("", {}).isHiddenHistoryFile(file)).toBe(true);
  });

  it("숨김 판정 캐시는 파일이 갱신되어 실제 대화가 생기면 다시 검사해 숨김을 푼다", () => {
    // 판정이 파일 내용 전체를 읽는 비싼 연산이라 mtime 기반으로 캐시하는데, 캐시 때문에 로컬 명령
    // 전용이던 기록이 나중에 실제 대화로 이어졌을 때 숨김이 안 풀리면 안 된다.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-history-"));
    const file = path.join(dir, "session.jsonl");
    fs.writeFileSync(file, JSON.stringify({ type: "system", subtype: "local_command", sessionId: "s1", content: "<command-name>/status</command-name>" }));
    const adapter = new ClaudeAdapter("", {});
    expect(adapter.isHiddenHistoryFile(file)).toBe(true);
    const userLine = JSON.stringify({ type: "user", sessionId: "s1", cwd: "/tmp", message: { content: "ㅎㅇ" }, timestamp: "2026-07-06T00:00:00.000Z" });
    fs.appendFileSync(file, `\n${userLine}`);
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5_000));
    expect(adapter.isHiddenHistoryFile(file)).toBe(false);
    // 실제 대화로 확정된 뒤에는 캐시가 영구 false를 반환한다(파일을 다시 읽지 않음).
    expect(adapter.isHiddenHistoryFile(file)).toBe(false);
  });

  it("선택 메뉴 없이 스크롤백에 남은 한도 문구만으로는 승인 요청으로 보지 않는다", () => {
    const stale = [
      "You've hit your session limit · resets 2:20pm (Asia/Seoul)",
      "Worked for 5m 32s",
      "auto mode on (shift+tab to cycle)",
      "~394k uncached · /clear to start fresh",
      "$",
    ].join("\n");
    expect(new ClaudeAdapter("", {}).detectApproval(stale)).toBeNull();
  });

  it("선택 메뉴 없는 최신 세션 리밋 배너는 유휴 프롬프트와 함께 감지한다", () => {
    const current = [
      "  ⎿  You've hit your session limit · resets 1:20am (Asia/Seoul)",
      "Worked for 5m 32s",
      "────────────────────────────────────────────────────────────────",
      "❯ Try \"continue\"",
      "⏵⏵ accept edits on (shift+tab to cycle)",
      "~394k uncached · /clear to start fresh",
    ].join("\n");
    const hint = new ClaudeAdapter("", {}).detectApproval(current);
    expect(hint?.requestType).toBe("session_limit_notice");
  });

  it("주간 한도 배너와 이어지는 안내 줄도 유휴 화면에서 감지한다(#172)", () => {
    const banner = ["  ⎿  You've hit your weekly limit · resets Dec 26, 1am (Asia/Seoul)", "     You have a limit reset to use by Dec 24: clau.de/reset"];
    const idle = ["────────", "❯ ", "────────", "⏵⏵ auto mode on (shift+tab to cycle)"];
    const adapter = new ClaudeAdapter("", {});
    expect(adapter.detectApproval([...banner, ...idle].join("\n"))?.requestType).toBe("session_limit_notice");
    expect(adapter.detectApproval([...banner, "● 이어서 작업했습니다.", ...idle].join("\n"))).toBeNull();
  });

  it("한도 오류로 끝난 턴도 끝난 것으로 보고, 알릴지는 기록을 맞추는 쪽이 정한다(#172, #400)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-claude-limit-"));
    const file = path.join(dir, "11111111-1111-4111-8111-111111111111.jsonl");
    const base = { sessionId: "11111111-1111-4111-8111-111111111111", cwd: "/tmp/p" };
    const record = (uuid: string, type: string, message: unknown, extra = {}) => JSON.stringify({ ...base, uuid, type, timestamp: "2026-12-23T14:24:45.000Z", message, ...extra });
    fs.writeFileSync(file, [
      record("u1", "user", { role: "user", content: "계속" }),
      record("a1", "assistant", { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] }),
      record("r1", "user", { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] }),
      record("e1", "assistant", { role: "assistant", model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text: "You've hit your weekly limit · resets Dec 26, 1am (Asia/Seoul)" }] }, { isApiErrorMessage: true, error: "rate_limit" }),
    ].join("\n") + "\n");
    const adapter = new ClaudeAdapter("", {});
    const session = adapter.parseHistoryFile(file)!;
    const last = session.messages.at(-1)!;
    expect(last).toMatchObject({ role: "assistant", kind: "turn_error" });
    expect(adapter.evaluateHistorySync({ session, last, newMessages: session.messages, isTurnEnd: false })).toMatchObject({ clearBusy: true, notifyCompletion: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("멈춘 뒤 CLI가 답처럼 넣은 글은 답이 아니다 (#339)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-synthetic-")); const file = path.join(dir, "22222222-2222-4222-8222-222222222222.jsonl");
    const record = (uuid: string, type: string, message: unknown) => JSON.stringify({ sessionId: "22222222-2222-4222-8222-222222222222", cwd: "/tmp/p", uuid, type, timestamp: "2026-12-23T14:24:45.000Z", message });
    const reply = (uuid: string, stop_reason: string) => record(uuid, "assistant", { role: "assistant", model: "<synthetic>", stop_reason, content: [{ type: "text", text: "No response requested." }] });
    fs.writeFileSync(file, [record("u1", "user", { role: "user", content: "계속" }), record("i1", "user", { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] }), reply("s1", "stop_sequence")].join("\n") + "\n");
    const { messages } = new ClaudeAdapter("", {}).parseHistoryFile(file)!;
    expect(messages.at(-1)).toMatchObject({ role: "system", kind: "cli_note" }); expect(recordedEnd(messages, null)).toMatchObject({ outcome: "stopped", at: "2026-12-23T14:24:45.000Z" });
    // 생각만 하고 끝난 턴에도 같은 글이 붙는다. 이것은 턴의 끝이다.
    fs.writeFileSync(file, [record("u1", "user", { role: "user", content: "계속" }), reply("s1", "end_turn")].join("\n") + "\n");
    expect(new ClaudeAdapter("", {}).parseHistoryFile(file)!.messages.at(-1)).toMatchObject({ role: "assistant", kind: "turn_end" });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("#190처럼 과거 세션 리밋 배너 뒤에 후속 대화가 있으면 다시 감지하지 않는다", () => {
    const resumed = [
      "  ⎿  You've hit your session limit · resets 1:20am (Asia/Seoul)",
      "you: 계속",
      "  ⎿  Ran javap to inspect the schema generator",
      "확인 결과 본문 스키마에는 넣을 수 없습니다.",
      "you: 계속",
      "────────────────────────────────────────────────────────────────",
      "$",
      "auto mode on (shift+tab to cycle)",
    ].join("\n");
    expect(new ClaudeAdapter("", {}).detectApproval(resumed)).toBeNull();
  });

  it("디렉터리 신뢰 확인(y/n) 화면은 한도 선택이 아니라 confirm_yn으로 감지한다", () => {
    // 실제 사용자가 보고한 화면 그대로(2026-07-08). "Enter to confirm · Esc to cancel" 푸터는
    // 세션 한도 화면 말고도 이 y/n 확인 화면에도 똑같이 떠서 예전 코드는 이걸 한도 선택(rate_limit_options)
    // 으로 오탐했다. 그 오탐을 막느라 아예 감지를 안 하게 좁혔더니, 이번엔 이 화면 자체에 웹으로
    // 응답할 방법이 없어져 세션이 막혔다 — confirm_yn으로 정확히 구분해 감지해야 한다.
    const trustPrompt = [
      "Permission Required: Accessing workspace:",
      "/home/testuser/web-agent-manager-verify-scratch8",
      "Quick safety check: Is this a project you created or one you trust?",
      "Claude Code'll be able to read, edit, and execute files here.",
      "y. Yes, I trust this folder",
      "n. No, exit",
      "Enter y/n:",
      "Enter to confirm · Esc to cancel",
    ].join("\n");
    const hint = new ClaudeAdapter("", {}).detectApproval(trustPrompt);
    expect(hint?.requestType).toBe("confirm_yn");
  });

  // 실제 운영 중 재현된 오탐: "Enter y/n:"이라는 문구 자체가 이 confirm_yn 기능을 설명하는 코드
  // 주석·문서에 리터럴로 들어있어서, 채팅 안에서 grep/cat으로 그 문서를 출력하거나 이 기능을 설명하는
  // assistant 텍스트를 쓰기만 해도 같은 tmux 화면에 그 문구가 찍혀 실제 프롬프트 없이 confirm_yn
  // 승인이 오탐 생성됐다. 도구 출력 뒤에 계속 응답 생성 중(esc to interrupt)이면 이미 지나간 문구로
  // 보고 오탐하지 않아야 한다.
  it("grep 등 도구 출력에 우연히 섞인 'Enter y/n:' 문구는 승인 요청으로 오탐하지 않는다", () => {
    const toolOutputMention = [
      "you: grep -n \"Enter y/n\" claude.ts",
      "308:  detectApproval(output: string): ApprovalHint | null {",
      "311:    if (/Enter y\\/n:/i.test(tailText)) return { requestType: \"confirm_yn\" };",
      "auto mode on (shift+tab to cycle)  ·  esc to interrupt",
    ].join("\n");
    expect(new ClaudeAdapter("", {}).detectApproval(toolOutputMention)).toBeNull();
  });

  // 실제 운영 중 재현된 두 번째 오탐(2026-07-11): 위 테스트처럼 뒤에 "esc to interrupt"가 이어지면
  // 안전한데, CODETREE.md 표의 한 줄(claude.ts 설명)이 원래 수천 자짜리라 git diff/cat으로 그 줄을
  // 띄우면 pane 안에서 여러 줄로 접혀 나온다. 그 안에 이 기능 자체를 설명하는 "Enter y/n:"이 포함돼
  // 있는데, 마침 그 직후에 다른 파일 diff 내용이 이어지고 아직 응답 생성 재개(esc to interrupt)
  // 표시가 안 뜬 순간의 스냅샷에서는 staleIndex보다 confirmIndex가 뒤로 밀려 그대로 오탐 승인이
  // 생성됐다. 실제 화면의 확인 문구는 그 줄에 단독으로만 찍히므로("Enter y/n:"만 있는 줄), 긴 문장
  // 중간에 인용부호로 낀 경우는 걸러내야 한다.
  it("긴 설명 문장 중간에 인용부호로 낀 'Enter y/n:'은 뒤에 다른 도구 출력이 더 와도 오탐하지 않는다", () => {
    const wrappedDocLine = [
      "  19  | `src/server/providers/claude.ts` | 디렉터리 신뢰 확인 등 y/n 확인 화면은",
      "\"Enter y/n:\"으로 별도 요청유형(confirm_yn) 감지 |",
      "  20  | `src/server/providers/usage-utils.ts` | 다른 파일 diff가 이어서 나오는 중 |",
    ].join("\n");
    expect(new ClaudeAdapter("", {}).detectApproval(wrappedDocLine)).toBeNull();
  });

  it("confirm_yn 화면의 결정을 실제 y/n 키 입력으로 매핑한다", () => {
    const adapter = new ClaudeAdapter("", {});
    expect(adapter.approvalInput("accept", "confirm_yn")).toBe("y\r");
    expect(adapter.approvalInput("acceptForSession", "confirm_yn")).toBe("y\r");
    expect(adapter.approvalInput("decline", "confirm_yn")).toBe("n\r");
    expect(adapter.approvalInput("cancel", "confirm_yn")).toBe("n\r");
  });

  it("실제 rate-limit 선택 메뉴가 떠 있으면 승인 요청으로 감지한다", () => {
    const prompt = [
      "you: /rate-limit-options",
      "What do you want to do?",
      "1. Stop and wait for limit to reset",
      "2. Upgrade your plan",
      "Enter selection [1-2]:",
      "Enter to confirm · Esc to cancel",
    ].join("\n");
    const hint = new ClaudeAdapter("", {}).detectApproval(prompt);
    expect(hint?.requestType).toBe("rate_limit_options");
  });

  it("Enter selection 줄이 없는 최신 rate-limit 선택 메뉴도 구조로 감지한다", () => {
    const prompt = [
      "10월분 진행 중입니다.",
      "────────────────────────────────────────────────────────────────",
      "What do you want to do?",
      "",
      "❯ 1. Stop and wait for limit to reset",
      "  2. Upgrade your plan",
      "",
      "Enter to confirm · Esc to cancel",
    ].join("\n");
    const hint = new ClaudeAdapter("", {}).detectApproval(prompt);
    expect(hint?.requestType).toBe("rate_limit_options");
  });

  it("최신 rate-limit 메뉴 문구가 지나간 뒤 idle 프롬프트가 나오면 감지하지 않는다", () => {
    const stale = [
      "What do you want to do?",
      "❯ 1. Stop and wait for limit to reset",
      "  2. Upgrade your plan",
      "Enter to confirm · Esc to cancel",
      "",
      "$",
    ].join("\n");
    expect(new ClaudeAdapter("", {}).detectApproval(stale)).toBeNull();
  });

  it("rate-limit 선택 화면의 두 선택지를 각각 다른 키 입력으로 매핑한다", () => {
    const adapter = new ClaudeAdapter("", {});
    expect(adapter.approvalInput("accept", "rate_limit_options")).toBe("1\r");
    expect(adapter.approvalInput("acceptForSession", "rate_limit_options")).toBe("2\r");
    expect(adapter.approvalInput("decline", "rate_limit_options")).toBe("\u001b");
  });

  it("resolveRateLimitInput은 고정 번호가 아니라 화면의 wait/upgrade 문구로 번호를 찾는다", () => {
    const adapter = new ClaudeAdapter("", {});
    const prompt = [
      "What do you want to do?",
      "1. Stop and wait for limit to reset",
      "2. Upgrade your plan",
      "Enter selection [1-2]:",
    ].join("\n");
    expect(adapter.resolveRateLimitInput("accept", prompt)).toBe("1\r");
    expect(adapter.resolveRateLimitInput("acceptForSession", prompt)).toBe("2\r");
    // 순서가 뒤집혀도(예: 미래 CLI 버전) 문구 기준으로 정확히 찾아야 한다.
    const swapped = [
      "What do you want to do?",
      "1. Upgrade your plan",
      "2. Stop and wait for limit to reset",
      "Enter selection [1-2]:",
    ].join("\n");
    expect(adapter.resolveRateLimitInput("accept", swapped)).toBe("2\r");
    expect(adapter.resolveRateLimitInput("acceptForSession", swapped)).toBe("1\r");
  });

  it("resolveRateLimitInput은 wait 옵션을 화면에서 못 찾으면 null을 반환해 아무 번호도 추측해 보내지 않는다", () => {
    const adapter = new ClaudeAdapter("", {});
    expect(adapter.resolveRateLimitInput("accept", "아무 메뉴도 없는 평범한 화면\n$ ")).toBeNull();
  });

  it("터미널 재시작 후 세션 재개 3지선다 화면을 resume_session_prompt으로 감지한다", () => {
    // 실제 사용자가 보고한 화면 그대로(2026-07-08). 저장된 대화가 커서 --resume 시 Claude가 요약/전체
    // 재개를 묻는데, rate_limit_options와 같은 "Enter selection [N-N]" 푸터를 써서 옵션 개수만으로
    // 구분하면 오탐 위험이 있어 "Resume from summary" 문구까지 함께 확인해 감지한다.
    const prompt = [
      "1. Resume from summary (recommended)",
      "2. Resume full session as-is",
      "3. Don't ask me again",
      "Enter selection [1-3]:",
    ].join("\n");
    const hint = new ClaudeAdapter("", {}).detectApproval(prompt);
    expect(hint?.requestType).toBe("resume_session_prompt");
  });

  it("최신 세션 재개 화면의 Enter 확인 푸터도 resume_session_prompt으로 감지한다", () => {
    const prompt = [
      "This session is 1d 20h old and 545k tokens.",
      "Resuming the full session will consume a substantial portion of your usage limits. We recommend resuming from a summary.",
      "",
      "❯ 1. Resume from summary (recommended)",
      "  2. Resume full session as-is",
      "  3. Don't ask me again",
      "",
      "Enter to confirm · Esc to cancel",
    ].join("\n");
    const hint = new ClaudeAdapter("", {}).detectApproval(prompt);
    expect(hint?.requestType).toBe("resume_session_prompt");
  });

  it("재개 프롬프트가 지나가고 응답 생성으로 넘어간 화면은 승인 요청으로 보지 않는다", () => {
    // 실제 사용자가 보고한 화면 그대로(2026-07-08). Claude가 재개 프롬프트를 화면 전체를 지우지 않고
    // 그 아래에 이어서 그려, 이미 답하고 응답 생성으로 넘어갔는데도 지나간 프롬프트 문구가 스냅샷에
    // 같이 남아 계속 승인 요청으로 오검출됐다(닫기도 "아직 응답을 기다리는 중"이라며 막혔다).
    const staleThenBusy = [
      "This session is 3h 3m old and 235.1k tokens. Resuming the full session will c",
      "1. Resume from summary (recommended)",
      "2. Resume full session as-is",
      "3. Don't ask me again",
      "Enter selection [1-3]:",
      "",
      "auto mode on (shift+tab to cycle)  ·  esc to interrupt",
      "$",
    ].join("\n");
    expect(new ClaudeAdapter("", {}).detectApproval(staleThenBusy)).toBeNull();
  });

  it("재개 프롬프트가 지나고 다시 대기(\"$\")로 넘어간 화면도 승인 요청으로 보지 않는다", () => {
    const staleThenIdle = [
      "1. Resume from summary (recommended)",
      "2. Resume full session as-is",
      "3. Don't ask me again",
      "Enter selection [1-3]:",
      "",
      "확인했습니다.",
      "$",
    ].join("\n");
    expect(new ClaudeAdapter("", {}).detectApproval(staleThenIdle)).toBeNull();
  });

  it("세션 재개 3지선다의 세 선택지를 각각 다른 키 입력으로 매핑한다", () => {
    const adapter = new ClaudeAdapter("", {});
    expect(adapter.approvalInput("accept", "resume_session_prompt")).toBe("1\r");
    expect(adapter.approvalInput("acceptForSession", "resume_session_prompt")).toBe("2\r");
    expect(adapter.approvalInput("decline", "resume_session_prompt")).toBe("3\r");
    expect(adapter.approvalInput("cancel", "resume_session_prompt")).toBe("3\r");
  });

  it("claude-in-chrome 등 스킬이 브라우저 확장을 요청하는 화면을 browser_permission_prompt로 감지한다", () => {
    // 실제 사용자가 보고한 화면 그대로(2026-07-23). "Permission Required:" 헤더가 없고 화살표 선택
    // 메뉴라 generic_permission_prompt/resume_session_prompt 어느 쪽에도 안 걸려 웹 승인 카드가
    // 안 떴던 화면.
    const prompt = [
      "Claude wants to use your browser",
      "",
      "This task could use your Chrome browser. The Claude in Chrome extension lets Claude navigate sites, click buttons, and fill forms in your existing session.",
      "",
      "❯ 1. Install extension  Opens the install page in Chrome",
      "  2. Not now            Continue without browser tools",
      "  3. Don't ask again    Revisit anytime with /chrome",
      "",
      "Enter to confirm · Esc to cancel",
    ].join("\n");
    const hint = new ClaudeAdapter("", {}).detectApproval(prompt);
    expect(hint?.requestType).toBe("browser_permission_prompt");
  });

  it("footer 없이 하단에 뜬 브라우저 확장 요청 화면도 browser_permission_prompt로 감지한다", () => {
    const prompt = [
      "Claude wants to use your browser",
      "",
      "This task could use your Chrome browser. The Claude in Chrome extension lets Claude navigate sites, click buttons, and fill forms in your existing session.",
      "",
      "❯ 1. Install extension  Opens the install page in Chrome",
      "  2. Not now            Continue without browser tools",
      "  3. Don't ask again    Revisit anytime with /chrome",
      "",
      "⏵⏵ auto mode on (shift+tab to cycle) · PR #11 · ← 1 agent",
    ].join("\n");
    const hint = new ClaudeAdapter("", {}).detectApproval(prompt);
    expect(hint?.requestType).toBe("browser_permission_prompt");
  });

  it("제목 문구가 달라도 같은 브라우저 확장 선택지 구조면 browser_permission_prompt로 감지한다", () => {
    const prompt = [
      "Browser access can help with this task",
      "",
      "The browser extension can navigate pages and fill forms in your existing session.",
      "",
      "❯ 1. Install extension  Opens the install page in Chrome",
      "  2. Not now            Continue without browser tools",
      "  3. Don't ask again    Revisit anytime with /chrome",
      "",
      "⏵⏵ auto mode on (shift+tab to cycle) · PR #11 · ← 1 agent",
    ].join("\n");
    const hint = new ClaudeAdapter("", {}).detectApproval(prompt);
    expect(hint?.requestType).toBe("browser_permission_prompt");
  });

  it("브라우저 확장 요청 화면이 지나고 응답 생성으로 넘어간 화면은 승인 요청으로 보지 않는다", () => {
    const staleThenBusy = [
      "Claude wants to use your browser",
      "❯ 1. Install extension  Opens the install page in Chrome",
      "  2. Not now            Continue without browser tools",
      "  3. Don't ask again    Revisit anytime with /chrome",
      "Enter to confirm · Esc to cancel",
      "",
      "auto mode on (shift+tab to cycle)  ·  esc to interrupt",
    ].join("\n");
    expect(new ClaudeAdapter("", {}).detectApproval(staleThenBusy)).toBeNull();
  });

  it("assistant 답변에 브라우저 확장 요청 문구가 있어도 실제 하단 메뉴가 아니면 오탐하지 않는다", () => {
    const explanation = [
      "왜 권한 확인으로 안 떴는지는 확인됐습니다.",
      "",
      "Claude wants to use your browser",
      "1. Install extension",
      "2. Not now",
      "3. Don't ask again",
      "",
      "위 텍스트는 답변 설명에 포함된 예시입니다.",
    ].join("\n");
    expect(new ClaudeAdapter("", {}).detectApproval(explanation)).toBeNull();
  });

  it("답변 끝이 브라우저 확장 선택지 목록이어도 선택 커서나 footer가 없으면 오탐하지 않는다", () => {
    const explanationAtBottom = [
      "실제 선택지는 다음과 같습니다.",
      "1. Install extension",
      "2. Not now",
      "3. Don't ask again",
    ].join("\n");
    expect(new ClaudeAdapter("", {}).detectApproval(explanationAtBottom)).toBeNull();
  });

  it("브라우저 확장 요청 화면 뒤에 일반 출력이 이어지면 지나간 메뉴로 보고 오탐하지 않는다", () => {
    const staleThenOutput = [
      "Claude wants to use your browser",
      "❯ 1. Install extension  Opens the install page in Chrome",
      "  2. Not now            Continue without browser tools",
      "  3. Don't ask again    Revisit anytime with /chrome",
      "",
      "● 브라우저 확장 없이는 제가 직접 화면을 열어볼 수 없습니다.",
    ].join("\n");
    expect(new ClaudeAdapter("", {}).detectApproval(staleThenOutput)).toBeNull();
  });

  it("브라우저 확장 요청 화면의 결정을 실제 선택지 번호로 매핑한다", () => {
    const adapter = new ClaudeAdapter("", {});
    expect(adapter.approvalInput("accept", "browser_permission_prompt")).toBe("1\r");
    expect(adapter.approvalInput("acceptForSession", "browser_permission_prompt")).toBe("3\r");
    expect(adapter.approvalInput("decline", "browser_permission_prompt")).toBe("2\r");
    expect(adapter.approvalInput("cancel", "browser_permission_prompt")).toBe("2\r");
  });

  it("시작 배너에서 모델명을 감지한다", () => {
    const banner = [
      "Claude Code v2.1.201",
      "Welcome back 테스터!",
      "Sonnet 5 · Claude Pro · user@example.com's Organization",
    ].join("\n");
    expect(new ClaudeAdapter("", {}).detectModel(banner)).toBe("Sonnet 5");
    // 2.1.358 배너는 로고 옆에 추론 강도 없이 모델만 적는다.
    const withLogo = " ▐▛███▛█   Claude Code v2.1.358\n▝▜██████▀  Opus 5.6 · Claude Pro\n ▝▝   ▝▝   /home/testuser/project";
    expect(new ClaudeAdapter("", {}).detectModel(withLogo)).toBe("Opus 5.6");
  });

  it("일반 TUI 시작 배너와 placeholder 프롬프트도 준비 상태와 모델명으로 읽는다", () => {
    const screen = [
      " ▐▛███▜▌   Claude Code v2.1.206",
      "▝▜█████▛▘  Sonnet 5 with low effort · Claude Pro",
      "  ▘▘ ▝▝    /home/testuser/web-agent-manager",
      "",
      "❯ Try \"refactor main.tsx\"",
      "",
      "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent",
    ].join("\n");
    const adapter = new ClaudeAdapter("", {});
    expect(adapter.isReady(screen)).toBe(true);
    expect(adapter.isBusy(screen)).toBe(false);
    expect(adapter.detectModel(screen)).toBe("Sonnet 5");
    expect(adapter.detectPermissionMode?.(screen)).toBe("auto mode on");
    expect(adapter.parseModelOptions?.(screen).currentEffort).toBe("low");
  });

  it("배너가 스크롤 밖으로 밀려났으면 /model 변경 확인 메시지에서 모델명을 감지하고, 여러 개면 가장 최근 것을 쓴다", () => {
    const scrolledScreen = [
      "you: /model",
      "Set model to Opus 4.8 and saved as your default for new sessions",
      "you: /model",
      "Set model to Sonnet 5 for this session only",
      "auto mode on (shift+tab to cycle)",
    ].join("\n");
    expect(new ClaudeAdapter("", {}).detectModel(scrolledScreen)).toBe("Sonnet 5");
  });

  it("하단 상태줄에서 현재 권한 모드를 감지한다", () => {
    const adapter = new ClaudeAdapter("", {});
    expect(adapter.detectPermissionMode?.("auto mode on (shift+tab to cycle)")).toBe("auto mode on");
    expect(adapter.detectPermissionMode?.("⏸ manual mode on · ? for shortcuts · ← for agents")).toBe("manual mode on");
    expect(adapter.detectPermissionMode?.("⏵⏵ accept edits on (shift+tab to cycle) · ← for agents")).toBe("accept edits on");
    expect(adapter.detectPermissionMode?.("⏸ plan mode on (shift+tab to cycle) · ← for agents")).toBe("plan mode on");
    expect(adapter.detectPermissionMode?.("그냥 대화 내용일 뿐입니다.")).toBeNull();
  });

  it("/model 화면에서 선택 모델과 effort 현재값을 읽는다", () => {
    const screen = [
      "Choose model",
      "1. Opus 5 — Most capable model",
      "2. (selected) Sonnet 5 — Balanced coding model",
      "3. Haiku 5 — Fast model",
      "",
      "Choose thinking effort",
      "1. Low effort",
      "2. Medium effort",
      "3. High effort (selected)",
      "4. Max effort",
    ].join("\n");
    const options = new ClaudeAdapter("", {}).parseModelOptions!(screen);
    expect(options.models.find((item) => item.current)?.label).toBe("Sonnet 5");
    expect(options.currentEffort).toBe("high");
    expect(options.efforts.find((item) => item.current)?.id).toBe("high");
  });

  it("일반 TUI /model 화면의 정렬형 모델 목록과 effort 게이지를 읽는다", () => {
    const screen = [
      "Select model",
      "Switch between Claude models. Your pick becomes the default for new sessions.",
      "",
      "  1. Default (recommended)  Sonnet 5 · Efficient for routine tasks",
      "❯ 2. Sonnet ✔               Sonnet 5 · Efficient for routine tasks",
      "  3. Fable                  Fable 5 · Most capable for your hardest and longest-running tasks",
      "  4. Opus                   Opus 4.8 · Best for everyday, complex tasks · ~2× usage vs Sonnet",
      "  5. Haiku                  Haiku 4.5 · Fastest for quick answers",
      "",
      "○ Low effort ←/→ to adjust",
    ].join("\n");
    const adapter = new ClaudeAdapter("", {});
    const options = adapter.parseModelOptions!(screen);
    expect(adapter.isModelMenu?.(screen, "models")).toBe(true);
    expect(adapter.isModelMenu?.(screen, "efforts")).toBe(true);
    expect(options.models).toHaveLength(5);
    expect(options.models.find((item) => item.current)?.label).toBe("Sonnet");
    expect(options.currentEffort).toBe("low");
  });

  it("캐시 번호가 달라도 실제 메뉴에서 같은 모델 ID의 현재 번호를 찾아 선택한다", async () => {
    const sentTexts: string[] = [];
    const screen = [
      "Select model",
      "  1. Default (recommended)  Sonnet 5 · Efficient for routine tasks",
      "  2. Sonnet                 Sonnet 5 · Efficient for routine tasks",
      "  3. Fable                  Fable 5 · Most capable for hard tasks",
      "❯ 4. Opus ✔                 Opus 5 · Best for complex tasks",
      "  5. Haiku                  Haiku 4.5 · Fastest for quick answers",
      "Enter to set as default · s to use this session only · Esc to cancel",
    ].join("\n");
    const io: TmuxIO = {
      tmuxName: "fake",
      sendText: (value) => sentTexts.push(value),
      sendEnter: () => undefined,
      sendLeft: () => undefined,
      sendDown: () => undefined,
      sendRight: () => undefined,
      wait: async () => undefined,
      snapshot: () => screen,
      waitForModelMenu: async () => true,
    };
    await new ClaudeAdapter("", {}).applyModelSelection(io, 2, "high", "opus-1m-context");
    expect(sentTexts).toEqual(["4"]);
  });

  it("동일 family의 최신 alias와 명시적 구버전을 선택 ID로 구분한다", async () => {
    const sentTexts: string[] = [];
    const screen = [
      "Select model",
      "  1. Default (recommended)  Opus 5.5 · Best for complex tasks",
      "  2. Opus                   Opus 5.5 · Best for complex tasks",
      "❯ 6. Opus 5 ✔               Newer version available · select Opus for Opus 5.5",
      "Enter to set as default · s to use this session only · Esc to cancel",
    ].join("\n");
    const io: TmuxIO = {
      tmuxName: "fake",
      sendText: (value) => sentTexts.push(value),
      sendEnter: () => undefined,
      sendLeft: () => undefined,
      sendDown: () => undefined,
      sendRight: () => undefined,
      wait: async () => undefined,
      snapshot: () => screen,
      waitForModelMenu: async () => true,
    };
    const adapter = new ClaudeAdapter("", {});
    await adapter.applyModelSelection(io, 2, "high", "alias:opus");
    await adapter.applyModelSelection(io, 3, "high", "exact:opus-5");
    expect(sentTexts).toEqual(["2", "6"]);
  });

  // Claude Code 2.1.353은 빠른 선택 항목을 짧은 이름 대신 전체 이름으로 보여준다(실측 화면, #236).
  it("메뉴가 alias를 전체 이름(Opus 5.6)으로 보여주면 실제 이름으로 정확히 같은 항목만 고른다", async () => {
    const sentTexts: string[] = [];
    const screen = [
      "Select model",
      "Your pick is the default for new sessions. For other models, use --model.",
      "",
      "  1. Default (recommended)  Opus 5.6 · For complex work and everyday tasks",
      "  2. Opus 5.6               For complex work and everyday tasks",
      "  3. Sonnet 5.6             Most efficient for simpler tasks",
      "  4. Fable 5.2              For your toughest challenges",
      "  5. Haiku 5.5              Fastest for quick answers",
      "❯ 6. Opus 5.5 ✓             For complex work and everyday tasks",
      "  ▸ More models",
      "",
      "● xHigh effort ←/→ to adjust",
    ].join("\n");
    const io: TmuxIO = {
      tmuxName: "fake",
      sendText: (value) => sentTexts.push(value),
      sendEnter: () => undefined,
      sendLeft: () => undefined,
      sendDown: () => undefined,
      sendRight: () => undefined,
      wait: async () => undefined,
      snapshot: () => screen,
      waitForModelMenu: async () => true,
    };
    const adapter = new ClaudeAdapter("", {});
    await adapter.applyModelSelection(io, 2, "high", "alias:opus", "Opus 5.6");
    await adapter.applyModelSelection(io, 3, "high", "alias:sonnet", "Sonnet 5.6");
    await adapter.applyModelSelection(io, 7, "high", "exact:opus-5-5", "Opus 5.5");
    await adapter.applyModelSelection(io, 1, "high", "default", "Opus 5.6");
    expect(sentTexts).toEqual(["2", "3", "6", "1"]);
    // 실제 이름이 없으면 같은 family 구버전(Opus 5.5)을 추측해 고르지 않고 실패한다.
    await expect(adapter.applyModelSelection(io, 2, "high", "alias:opus")).rejects.toThrow("선택 항목을 찾지 못했습니다");
    expect(sentTexts).toHaveLength(4);
  });

  // 답변의 번호 목록이 화면에 남아 있으면 메뉴로 잘못 보아, 진짜 메뉴가 뜨기 전에 실패했다(#310).
  it("대화의 번호 목록을 모델 메뉴로 보지 않고, 아래에 열린 메뉴에서만 고른다", async () => {
    const adapter = new ClaudeAdapter("", {});
    const talk = "⏺ 정리했습니다.\n\n  1. 결제 대사 — 금액이 다른 건만 찾습니다.\n  3. Opus 5.6 — 큰 작업에 씁니다.\n\n❯ ";
    const menu = [
      "  Select model",
      "  Your pick is the default for new sessions. For other models, use --model.",
      "",
      "  1. Default (recommended)  Opus 5.5 · For complex work and everyday tasks",
      "❯ 2. Opus 5.5 ✔             For complex work and everyday tasks",
      "  4. Opus 5.6               For complex work and everyday tasks",
      "",
      "● High effort ←/→ to adjust",
      "",
      "Enter to set as default · s to use this session only · Esc to cancel",
    ];
    expect(adapter.isModelMenu(talk, "models")).toBe(false);
    // 메뉴를 그리는 도중에는 아직 열린 것으로 보지 않는다.
    expect(adapter.isModelMenu(`${talk}\n${menu.slice(0, 5).join("\n")}`, "models")).toBe(false);
    // 답변에 메뉴 화면이 통째로 적혀 있어도 아래에 입력창이 있으면 열린 메뉴가 아니다(#308).
    for (const prompt of ["❯ ", "❯ 다음 질문", "│ > │", "› ", "❯ 1. 결제부터 고쳐 줘", "❯ 1. API  수정", "❯ 1. API  수정\n  2. UI  수정"]) expect(adapter.isModelMenu(`⏺ 이런 화면이 나옵니다.\n${menu.join("\n")}\n\n────\n${prompt}\n────\n  ? for shortcuts`, "models")).toBe(false);
    // 안내가 목록보다 위에 있으면 고른 모델의 줄이 그 아래에 온다.
    expect(adapter.isModelMenu("  Select model\n● High effort ←/→ to adjust\n  1) Default (recommended)  Opus 5.5\n❯ 2) Opus 5.6               For complex work", "models")).toBe(true);
    const sentTexts: string[] = [];
    const io = { tmuxName: "fake", sendText: (value: string) => sentTexts.push(value), sendEnter: () => undefined, wait: async () => undefined,
      snapshot: () => `${talk}\n${menu.join("\n")}`, waitForModelMenu: async () => true } as unknown as TmuxIO;
    await adapter.applyModelSelection(io, 3, null, "opus-5-6");
    expect(sentTexts).toEqual(["4"]);
    // 터미널이 낮아 제목이 잘려도 읽고, 없는 모델이면 보이는 이름을 알려준다.
    expect(adapter.isModelMenu(menu.slice(3).join("\n"), "models")).toBe(true);
    await expect(adapter.applyModelSelection(io, 9, null, "exact:opus-5", "Opus 5")).rejects.toThrow("메뉴에 보이는 모델: Default (recommended), Opus 5.5, Opus 5.6");
  });

  it("기존 세션 재개 후 /model 메뉴에서 현재 모델명과 중간 effort 게이지를 읽는다", () => {
    const screen = [
      "Select model",
      "Switch between Claude models. Your pick becomes the default for new sessions.",
      "",
      "  1. Default (recommended)  Sonnet 5 · Efficient for routine tasks",
      "❯ 2. Sonnet ✔               Sonnet 5 · Efficient for routine tasks",
      "  3. Fable                  Fable 5 · Most capable for your hardest and longest-running tasks",
      "  4. Opus                   Opus 4.8 · Best for everyday, complex tasks · ~2× usage vs Sonnet",
      "  5. Haiku                  Haiku 4.5 · Fastest for quick answers",
      "",
      "◐ Medium effort ←/→ to adjust",
      "",
      "Enter to set as default · s to use this session only · Esc to cancel",
    ].join("\n");
    const adapter = new ClaudeAdapter("", {});
    const options = adapter.parseModelOptions!(screen);
    expect(adapter.isModelMenu?.(screen, "efforts")).toBe(true);
    expect(options.currentModel).toBe("Sonnet 5");
    expect(options.currentEffort).toBe("medium");
  });

  it("최신 CLI의 게이지형 /model 화면(번호·selected 표시 없이 현재 단계 한 줄만 표시)에서도 effort를 읽고, xHigh와 Max를 구분한다", () => {
    const screen = [
      "1. Default (recommended) — Sonnet 5 · Efficient for routine tasks",
      "2. (selected) Sonnet — Sonnet 5 · Efficient for routine tasks",
      "3. Fable — Fable 5 · Most capable for your hardest and longest-running tasks",
      "4. Opus — Opus 4.8 · Best for everyday, complex tasks",
      "5. Haiku — Haiku 4.5 · Fastest for quick answers",
      "Enter selection [1-5], or Escape to cancel:",
      "◉ xHigh effort ←/→ to adjust",
      "Enter to set as default · s to use this session only · Esc to cancel",
    ].join("\n");
    const options = new ClaudeAdapter("", {}).parseModelOptions!(screen);
    expect(options.currentEffort).toBe("xhigh");
    expect(options.currentEffort).not.toBe("max");
  });

  it("/effort 명령 확인 메시지에서 현재 effort를 읽고 변경 명령을 만든다", () => {
    const screen = [
      "❯ /effort",
      "  ⎿  Set effort level to low (saved as your default for new sessions): Quick, straightforward implementation",
      "",
      "❯ /effort high",
      "  ⎿  Set effort level to high (saved as your default for new sessions): Comprehensive implementation",
      "",
      "◐ high · /effort",
    ].join("\n");
    const adapter = new ClaudeAdapter("", {});
    const options = adapter.parseModelOptions!(screen);
    expect(options.currentEffort).toBe("high");
    expect(adapter.effortCommand?.("high")).toBe("/effort high");
    expect(adapter.effortCommand?.("invalid")).toBeNull();
  });
});

describe("Claude 온보딩·작업공간 신뢰 사전 처리", () => {
  // OAuth 로그인만 끝내도(claude auth login/status는 인증됨을 보여줌) hasCompletedOnboarding이
  // 별개로 관리돼 대화형 실행마다 테마 선택 마법사가 다시 뜬다(실사용 보고로 재현·확인). 실행 전에
  // 이 플래그를 직접 채워 마법사를 건너뛴다.
  it("hasCompletedOnboarding이 없으면 채우고, 이미 있으면 다른 값을 건드리지 않는다", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-onboard-"));
    ensureClaudeOnboardingComplete(home);
    const first = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
    expect(first.hasCompletedOnboarding).toBe(true);

    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, userID: "keep-me" }));
    ensureClaudeOnboardingComplete(home);
    const second = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
    expect(second).toEqual({ hasCompletedOnboarding: true, userID: "keep-me" });
  });

  // 온보딩을 건너뛴 뒤에도 처음 여는 작업공간마다 "이 폴더를 신뢰합니까?" 확인이 한 번씩 더 뜬다
  // (projects[경로].hasTrustDialogAccepted로 저장됨, 실측 확인). 사용량 조회 전용 PTY는 앱 자신의
  // 고정 설치 경로만 열기 때문에 미리 신뢰 처리해도 안전하다.
  it("사용량 조회 작업공간만 hasTrustDialogAccepted를 채우고 다른 프로젝트는 건드리지 않는다", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-trust-"));
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({
      projects: { "/other/project": { hasTrustDialogAccepted: false, allowedTools: ["Bash"] } },
    }));
    ensureClaudeWorkspaceTrusted(home, "/opt/web-agent-manager");
    const config = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
    expect(config.projects["/opt/web-agent-manager"].hasTrustDialogAccepted).toBe(true);
    expect(config.projects["/other/project"]).toEqual({ hasTrustDialogAccepted: false, allowedTools: ["Bash"] });
  });

  // 추가 계정은 CLAUDE_CONFIG_DIR의 .claude.json을 읽어, 기본 계정만 처리하면 첫 화면에서 멈춘다(#125).
  it("추가 계정 폴더도 첫 실행을 처리하되, 폴더 신뢰는 조회용 실행에서만 한다", () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-account-"));
    const file = path.join(configDir, ".claude.json");
    fs.writeFileSync(file, JSON.stringify({ userID: "keep-me" }));
    const adapter = new ClaudeAdapter("/tmp/settings.json", {});
    adapter.prepareAccountConfig(configDir);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ userID: "keep-me", hasCompletedOnboarding: true });
    adapter.prepareAccountConfig(configDir, "/opt/web-agent-manager");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).projects["/opt/web-agent-manager"].hasTrustDialogAccepted).toBe(true);
  });
});
