import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { assertNoLoop, runningLoop } from "../src/server/services/chat-loops";

it("취약점 고치기는 이 채팅에 글을 보내는 동안만 반복으로 보고, 다른 채팅이 하는 검사는 막지 않는다 (#403)", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-loops-")); const database = openDatabase({ dataDir } as AppConfig);
  try {
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'p', ?)").run(dataDir);
    database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (1, 1, 'claude', 'a', 'running', 'a'), (2, 1, 'claude', 'b', 'running', 'b')").run();
    expect(runningLoop(database, 1)).toBeNull(); expect(() => assertNoLoop(database, 1)).not.toThrow();
    database.prepare("INSERT INTO security_scans(id, chat_id, settings_json, created_at) VALUES ('s', 1, '{}', 'x')").run();
    for (const [phase, repeat, status, loop] of [["map", 0, "running", null], ["confirm", 0, "running", null], ["fix", 0, "running", "fix"], ["retest", 0, "running", null], ["retest", 1, "running", "fix"], ["fix", 1, "done", null]] as const) {
      database.prepare("UPDATE security_scans SET phase = ?, repeat = ?, status = ?").run(phase, repeat, status);
      expect(runningLoop(database, 1), `${phase} ${repeat} ${status}`).toBe(loop); expect(runningLoop(database, 2)).toBeNull();
    }
  } finally { database.close(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});
