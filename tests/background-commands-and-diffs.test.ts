import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseDiffFiles } from "../src/client/lib/diff-parse";
import { summarizeToolSteps, toolStepTitle } from "../src/client/message-display";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { fileChangeDiff } from "../src/server/providers/history-utils";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const run of cleanup.splice(0).reverse()) run(); });

// 임시 폴더에 JSONL 기록을 만들고 경로를 돌려준다.
function writeRecords(relative: string, records: unknown[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-background-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  return file;
}

const at = "2026-12-23T01:00:00.000Z";
const claude = (uuid: string, rest: Record<string, unknown>) => ({ uuid, sessionId: "s1", cwd: "/work/app", timestamp: at, ...rest });
const bash = (uuid: string, input: Record<string, string>) => claude(uuid, { type: "assistant", message: { stop_reason: "tool_use", content: [{ type: "tool_use", name: "Bash", id: `t-${uuid}`, input }] } });
const started = (uuid: string, call: string, id: string) => claude(uuid, { type: "user", sourceToolAssistantUUID: call, toolUseResult: { backgroundTaskId: id }, message: { content: [{ type: "tool_result", tool_use_id: `t-${call}`, content: `Command running in background with ID: ${id}.` }] } });

describe("뒤에서 도는 명령 (#137)", () => {
  it("Claude 명령의 이름을 찾고, 끝나거나 멈춘 것은 뺀다. 완료 알림이 기다리는 작업에는 넣지 않는다", () => {
    const file = writeRecords(".claude/projects/app/s1.jsonl", [
      claude("u1", { type: "user", message: { content: "테스트해 줘" } }),
      bash("a1", { command: "npm test", description: "모든 \"단위\" 테스트 실행" }), started("r1", "a1", "bg1"),
      bash("a2", { command: "npm run\n  dev" }), started("r2", "a2", "bg2"),
      bash("a3", { command: "sleep 9" }), started("r3", "a3", "bg3"),
      bash("a4", { command: "sleep 10" }), started("r4", "a4", "bg4"),
      { type: "queue-operation", operation: "enqueue", sessionId: "s1", timestamp: at, content: "<task-notification>\n<task-id>bg3</task-id>\n<status>completed</status>\n</task-notification>" },
      claude("r5", { type: "user", toolUseResult: { task_id: "bg4", message: "Successfully stopped task" }, message: { content: [{ type: "tool_result", content: "stopped" }] } }),
    ]);
    const session = new ClaudeAdapter("", {}).parseHistoryFile(file)!;
    expect(session.backgroundCommands).toEqual([{ id: "bg1", label: "모든 \"단위\" 테스트 실행", startedAt: at }, { id: "bg2", label: "npm run dev", startedAt: at }]);
    expect(session.backgroundTasks).toEqual([]);
  });

  it("종료를 먼저 적고 시작을 나중에 적은 명령과 서브 에이전트는 다시 도는 것으로 세지 않는다 (#259)", () => {
    const time = (minute: number): string => `2026-12-23T01:0${minute}:00.000Z`;
    const ended = (id: string, minute: number) => ({ type: "queue-operation", operation: "enqueue", sessionId: "s1", timestamp: time(minute), content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>` });
    const agent = (uuid: string, id: string, minute: number) => claude(uuid, { type: "user", timestamp: time(minute), toolUseResult: { isAsync: true, agentId: id }, message: { content: [{ type: "tool_result", content: "started" }] } });
    const file = writeRecords(".claude/projects/app/s1.jsonl", [claude("u1", { type: "user", message: { content: "테스트해 줘" } }), bash("a1", { command: "npm test" }), ended("bg1", 2), ended("agent1", 2)]);
    const adapter = new ClaudeAdapter("", {});
    adapter.parseHistoryFile(file);
    // 시작 기록이 다음 동기화에서 뒤늦게 들어와도 앞서 본 종료를 기억한다.
    const late = [{ ...started("r1", "a1", "bg1"), timestamp: time(1) }, agent("r2", "agent1", 1)];
    fs.appendFileSync(file, `${late.map((record) => JSON.stringify(record)).join("\n")}\n`);
    for (const session of [adapter.parseHistoryFile(file)!, new ClaudeAdapter("", {}).parseHistoryFile(file)!]) expect(session).toMatchObject({ backgroundCommands: [], backgroundTasks: [] });
    // 끝난 서브 에이전트에게 일을 더 시킨 것은 새로 도는 것으로 센다.
    fs.appendFileSync(file, `${JSON.stringify(agent("r3", "agent1", 5))}\n`);
    for (const session of [adapter.parseHistoryFile(file)!, new ClaudeAdapter("", {}).parseHistoryFile(file)!]) expect(session.backgroundTasks).toEqual([{ id: "agent1", startedAt: time(5) }]);
  });

  it("Claude CLI가 켜진 시각은 같은 세션의 가장 최근 값을 쓴다", () => {
    const file = writeRecords(".claude/projects/app/s1.jsonl", []);
    const config = path.resolve(file, "../../..");
    fs.mkdirSync(path.join(config, "sessions"));
    [["1", "s1", 100], ["2", "s1", 300], ["3", "other", 900]].forEach(([pid, sessionId, startedAt]) => fs.writeFileSync(path.join(config, "sessions", `${pid}.json`), JSON.stringify({ sessionId, startedAt })));
    expect(new ClaudeAdapter("", {}).cliStartedAt(file, "s1")).toBe(300);
    expect(new ClaudeAdapter("", {}).cliStartedAt(file, "none")).toBeNull();
  });
});

describe("파일 변경 diff (#138)", () => {
  it("Claude의 수정과 새 파일을 상대 경로 diff로 보여준다", () => {
    const edit = (uuid: string, toolUseResult: Record<string, unknown>) => claude(uuid, { type: "user", toolUseResult, message: { content: [{ type: "tool_result", content: "The file has been updated." }] } });
    const session = new ClaudeAdapter("", {}).parseHistoryFile(writeRecords(".claude/projects/app/s1.jsonl", [
      claude("u1", { type: "user", message: { content: "고쳐 줘" } }),
      edit("r1", { filePath: "/work/app/src/a b.ts", structuredPatch: [{ oldStart: 3, oldLines: 2, newStart: 3, newLines: 3, lines: [" x", "-y", "+z", "+w"] }] }),
      edit("r2", { type: "create", filePath: "/tmp/new.txt", content: "하나\n둘\n", structuredPatch: [] }),
      edit("r3", { filePath: "/work/app/same.ts", structuredPatch: [] }),
    ]))!;
    const [changed, created, same] = session.messages.slice(1).map((message) => message.content);
    expect(toolStepTitle(changed)).toBe("변경 내용 · src/a b.ts +2 −1");
    expect(toolStepTitle(created)).toBe("변경 내용 · /tmp/new.txt +2 −0");
    expect(parseDiffFiles(created)[0].status).toBe("added");
    expect(same).toContain("The file has been updated.");
    // 수정 도구 호출(절대 경로)과 그 결과(상대 경로)는 같은 파일 하나로 센다.
    expect(summarizeToolSteps(["[도구: Edit]\n{\n  \"file_path\": \"/work/app/src/a b.ts\"\n}", changed])).toBe("파일 1개 수정");
  });

  it("Claude가 명령으로 고친 파일도 명령 결과 뒤에 diff로 보여준다 (#218)", () => {
    const hunk = (lines: string[]) => [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines }];
    const result = (uuid: string, bashEditDiff?: unknown) => claude(uuid, { type: "user", toolUseResult: { stdout: "끝", stderr: "", bashEditDiff }, message: { content: [{ type: "tool_result", content: "끝" }] } });
    const session = new ClaudeAdapter("", {}).parseHistoryFile(writeRecords(".claude/projects/app/s1.jsonl", [
      claude("u1", { type: "user", message: { content: "고쳐 줘" } }),
      result("r1", { files: [
        { filePath: "/work/app/a.ts", hunks: hunk([" x", "-y", "+z", "+w"]) }, { filePath: "/work/app/new.ts", hunks: hunk(["+1", "+2"]), created: true },
        { filePath: "/work/app/old.ts", hunks: hunk(["-1"]), deleted: true }, { filePath: "/work/app/empty.ts", hunks: [], created: true },
      ], moreFiles: 1, changedFiles: ["/work/app/a.ts", "/work/app/new.ts", "/work/app/old.ts", "/work/app/empty.ts", "/tmp/more.ts"] }),
      result("r2"), result("r3", { files: [], moreFiles: 0, changedFiles: [] }),
    ]))!;
    expect(session.messages.map((message) => `${message.id} ${message.kind}`)).toEqual(["u1 text", "r1 tool_result", "r1:diff file_change", "r2 tool_result", "r3 tool_result"]);
    expect(session.messages[1].content).toContain("끝");
    expect(parseDiffFiles(session.messages[2].content).map((file) => [file.path, file.status, file.additions, file.deletions])).toEqual([["a.ts", "modified", 2, 1], ["new.ts", "added", 2, 0], ["old.ts", "deleted", 0, 1], ["empty.ts", "added", 0, 0], ["/tmp/more.ts", "modified", 0, 0]]);
    expect(toolStepTitle(session.messages[2].content)).toBe("변경 내용 · 파일 5개 +4 −2");
  });

  it("Codex의 추가·수정·삭제·이름 변경을 한 항목으로 보여주고 실패한 변경은 뺀다", () => {
    const change = (id: string, status: string, changes: Record<string, unknown>) => ({ type: "event_msg", timestamp: at, payload: { type: "item_completed", turn_id: "turn1", item: { type: "FileChange", id, status, changes } } });
    const session = new CodexAdapter().parseHistoryFile(writeRecords("sessions/2026/12/23/rollout-2026-12-23T01-00-00-11111111-1111-4111-8111-111111111111.jsonl", [
      { type: "session_meta", timestamp: at, payload: { id: "11111111-1111-4111-8111-111111111111", cwd: "/work/app", timestamp: at } },
      { type: "response_item", timestamp: at, payload: { type: "message", role: "user", id: "m1", content: [{ type: "input_text", text: "고쳐 줘" }] } },
      change("c1", "completed", { "/work/app/a.ts": { type: "add", content: "1\n2\n" }, "/work/app/b.ts": { type: "update", unified_diff: "@@ -1,1 +1,1 @@\n-1\n+2\n", move_path: "/work/app/c.ts" }, "/work/app/d.ts": { type: "delete", content: "x\n" } }),
      change("c2", "failed", { "/work/app/a.ts": { type: "add", content: "1\n" } }),
    ]))!;
    const diffs = session.messages.filter((message) => message.kind === "file_change");
    expect(diffs).toHaveLength(1);
    expect(parseDiffFiles(diffs[0].content).map((file) => [file.path, file.status, file.additions, file.deletions])).toEqual([["a.ts", "added", 2, 0], ["c.ts", "renamed", 1, 1], ["d.ts", "deleted", 0, 1]]);
    expect(toolStepTitle(diffs[0].content)).toBe("변경 내용 · 파일 3개 +3 −2");
  });

  it("아주 긴 새 파일은 앞부분만 담는다", () => {
    const diff = fileChangeDiff("/work/app/big.txt", "/work/app", { added: "줄\n".repeat(5_000) });
    expect(diff.split("\n").length).toBeLessThan(1_010);
    expect(diff).toContain("4000줄 생략");
  });
});
