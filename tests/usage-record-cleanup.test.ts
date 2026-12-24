import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { isUsageOnlyRecord, removeUsageOnlyRecords } from "../src/server/services/usage-record-cleanup";

const command = (name: string, args = "") => ({ type: "system", subtype: "local_command", content: `<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args>${args}</command-args>` });
const output = (text: string) => ({ type: "system", subtype: "local_command", content: `<local-command-stdout>${text}</local-command-stdout>` });
const DISMISSED = output("Settings dialog dismissed");
const HEAD = [{ type: "mode", mode: "normal" }, { type: "permission-mode", permissionMode: "auto" }, { type: "session-owner", via: "login" }];
const TAIL = [{ type: "data-flow-records", v: 1, records: [] }];
const USAGE = [...HEAD, command("usage"), DISMISSED, ...TAIL];
const jsonl = (entries: object[]) => `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;

describe("사용량 조회만 남은 Claude 기록 정리(#185)", () => {
  let dir: string;
  let database: AppDatabase;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-records-"));
    fs.mkdirSync(path.join(dir, "projects", "-work-shop"), { recursive: true });
    database = openDatabase({ dataDir: dir } as AppConfig);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'shop', ?)").run(dir);
  });
  afterEach(() => { database.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  // 두 시간 전에 쓰인 기록을 만든다.
  function write(name: string, content: string, ageMs = 2 * 60 * 60_000): string {
    const file = path.join(dir, "projects", "-work-shop", `${name}.jsonl`);
    fs.writeFileSync(file, content);
    const at = new Date(Date.now() - ageMs);
    fs.utimesSync(file, at, at);
    return file;
  }

  it("/usage를 열고 닫은 내용만 있을 때만 정리 대상으로 본다", () => {
    expect(isUsageOnlyRecord(jsonl(USAGE))).toBe(true);
    expect(isUsageOnlyRecord(jsonl([...USAGE, command("usage"), DISMISSED]))).toBe(true);
    expect(isUsageOnlyRecord(jsonl([...USAGE, { type: "last-prompt", leafUuid: "a", sessionId: "b" }, { type: "cost-state", totalCostUSD: 0 }]))).toBe(true);
    for (const extra of [
      { type: "user", message: { role: "user", content: "안녕" } },
      { type: "assistant", message: { role: "assistant", content: [] } },
      command("context"), command("usage", "week"), output("Session renamed to: 시험"),
      { type: "custom-title", customTitle: "내가 붙인 이름" }, { type: "처음 보는 항목" },
      { type: "queue-operation", operation: "enqueue", content: "할 일" },
      { type: "last-prompt", lastPrompt: "사람이 쓴 글" }, { type: "data-flow-records", records: [{ id: 1 }] },
    ]) expect(isUsageOnlyRecord(jsonl([...USAGE, extra])), JSON.stringify(extra)).toBe(false);
    expect(isUsageOnlyRecord("")).toBe(false);
    expect(isUsageOnlyRecord(jsonl(HEAD))).toBe(false);
    expect(isUsageOnlyRecord(jsonl([...HEAD, command("usage")]))).toBe(false);
    expect(isUsageOnlyRecord(`${jsonl(USAGE)}{"type":"us`)).toBe(false);
  });

  it("대화가 있는 기록, 방금 쓰인 기록, 채팅에 연결된 기록은 남긴다", async () => {
    const usage = write("usage", jsonl(USAGE));
    const talk = write("talk", jsonl([...USAGE, { type: "user", message: { role: "user", content: "안녕" } }]));
    const fresh = write("fresh", jsonl(USAGE), 60_000);
    const linked = write("linked", jsonl(USAGE));
    const byFile = write("by-file", jsonl(USAGE));
    const other = path.join(dir, "projects", "-work-shop", "notes.txt");
    fs.writeFileSync(other, jsonl(USAGE));
    database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title, provider_session_id) VALUES (1, 'claude', 'c1', 'stopped', '연결된 채팅', 'linked')").run();
    database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title, history_file) VALUES (1, 'claude', 'c2', 'stopped', '파일로 연결된 채팅', ?)").run(byFile);

    const root = path.join(dir, "projects");
    expect(await removeUsageOnlyRecords(database, [root, root, path.join(dir, "없는 폴더")])).toBe(1);
    expect(fs.existsSync(usage)).toBe(false);
    for (const file of [talk, fresh, linked, byFile, other]) expect(fs.existsSync(file), file).toBe(true);
    expect(await removeUsageOnlyRecords(database, [root])).toBe(0);
  });
});
