import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { formatClaudeModelId, normalizeClaudeModelLabel } from "../src/shared/model-label";

const roots: string[] = [];
afterEach(() => { while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true }); });

describe("Claude 모델 표시 이름", () => {
  it("버전 숫자는 점으로 잇고 날짜 접미사는 뺀다", () => {
    expect(formatClaudeModelId("claude-opus-5-5")).toBe("Opus 5.5");
    expect(formatClaudeModelId("claude-sonnet-5")).toBe("Sonnet 5");
    expect(formatClaudeModelId("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(formatClaudeModelId("claude-fable-5-2")).toBe("Fable 5.2");
    expect(formatClaudeModelId("claude-3-5-sonnet-20241022")).toBe("3.5 Sonnet");
  });

  it("예전 형식으로 저장된 이름만 새 형식으로 바꾸고 나머지는 그대로 둔다", () => {
    expect(normalizeClaudeModelLabel("Opus 5 5")).toBe("Opus 5.5");
    expect(normalizeClaudeModelLabel("Haiku 4 5 20251001")).toBe("Haiku 4.5");
    expect(normalizeClaudeModelLabel("Opus 5")).toBe("Opus 5");
    expect(normalizeClaudeModelLabel("Opus 5.5")).toBe("Opus 5.5");
    expect(normalizeClaudeModelLabel("gpt-5.6-sol high")).toBe("gpt-5.6-sol high");
  });

  it("DB를 열 때 Claude 토큰 기록·채팅의 예전 모델 이름을 정규화하고 다른 공급자는 건드리지 않는다", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-model-label-"));
    roots.push(dataDir);
    const first = openDatabase({ dataDir } as unknown as AppConfig);
    const projectId = Number(first.prepare("INSERT INTO projects(name, path, source) VALUES ('p', ?, 'discovered')").run(dataDir).lastInsertRowid);
    const insertChat = first.prepare("INSERT INTO chats(project_id, provider, tmux_name, title, status, model) VALUES (?, ?, ?, 't', 'stopped', ?)");
    insertChat.run(projectId, "claude", "c1", "Opus 5 5");
    insertChat.run(projectId, "codex", "c2", "gpt 5 5");
    const insertEvent = first.prepare("INSERT INTO token_usage_events(provider, session_id, message_id, occurred_at, model) VALUES (?, 's', ?, '2026-12-19T00:00:00Z', ?)");
    insertEvent.run("claude", "m1", "Opus 5 5");
    insertEvent.run("claude", "m2", "Haiku 4 5 20251001");
    insertEvent.run("claude", "m3", "Sonnet 5");
    first.close();

    const reopened = openDatabase({ dataDir } as unknown as AppConfig);
    expect(reopened.prepare("SELECT provider, model FROM chats ORDER BY tmux_name").all()).toEqual([
      { provider: "claude", model: "Opus 5.5" },
      { provider: "codex", model: "gpt 5 5" },
    ]);
    expect(reopened.prepare("SELECT model FROM token_usage_events ORDER BY message_id").all()).toEqual([
      { model: "Opus 5.5" }, { model: "Haiku 4.5" }, { model: "Sonnet 5" },
    ]);
    reopened.close();
  });
});
