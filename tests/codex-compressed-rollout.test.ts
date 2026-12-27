import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/server/core/database";
import { showsExternalChatsByDefault, type AppConfig } from "../src/server/core/config";
import { CodexAdapter } from "../src/server/providers/codex";
import { currentRolloutFile, rolloutWrittenAt } from "../src/server/providers/codex-rollout-file";
import { AgentAccountService } from "../src/server/services/agent-accounts";
import { ApprovalService } from "../src/server/services/approval";
import { HistoryCache } from "../src/server/services/history-cache";
import { HistorySynchronizer } from "../src/server/services/history-sync";
import { SessionBackupService } from "../src/server/services/session-backups";
import type { Notifier } from "../src/server/services/notifier";
import type { RealtimeHub } from "../src/server/services/realtime";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

// 임시 홈에 Codex 기록 폴더와 동기화·백업 서비스를 갖춘다.
function setup(showExternalChats = true) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam-zst-")));
  roots.push(root);
  const project = path.join(root, "project");
  const sessions = path.join(root, ".codex/sessions/2026/12/01");
  for (const dir of [project, sessions, path.join(root, "data")]) fs.mkdirSync(dir, { recursive: true });
  const config = { rootDir: root, homeDir: root, dataDir: path.join(root, "data"), projectsDir: path.join(root, "Projects"), allowedRoots: [root], showExternalChats } as unknown as AppConfig;
  const database = openDatabase(config);
  const realtime = { broadcast: () => undefined } as unknown as RealtimeHub;
  const notifications: Notifier = { notify: async () => undefined };
  const adapter = new CodexAdapter();
  const cache = new HistoryCache();
  const accounts = new AgentAccountService(config, database);
  // 서버를 다시 켠 것처럼 새 동기화를 만든다.
  const createSync = () => new HistorySynchronizer(config, database, [adapter], realtime, notifications, cache, new ApprovalService(config, database, realtime, notifications), accounts);
  const chats = () => database.prepare("SELECT id, provider_session_id AS session, history_file AS file, origin FROM chats ORDER BY id").all() as Array<{ id: number; session: string; file: string; origin: string }>;
  return { project, sessions, database, adapter, cache, createSync, chats, backups: new SessionBackupService(config, database, [adapter], cache, accounts) };
}

const rollout = (id: string, cwd: string, texts: string[], meta: Record<string, unknown> = {}): string => [
  { type: "session_meta", timestamp: "2026-12-01T00:00:00.000Z", payload: { id, cwd, timestamp: "2026-12-01T00:00:00.000Z", ...meta } },
  ...texts.map((text, index) => ({ type: "response_item", timestamp: `2026-12-01T00:00:0${index + 1}.000Z`, payload: { type: "message", id: `${id}-m${index}`, role: index % 2 ? "assistant" : "user", content: [{ type: index % 2 ? "output_text" : "input_text", text }] } })),
].map((record) => `${JSON.stringify(record)}\n`).join("");

// Codex처럼 압축본을 만들고 원본을 지운다. 수정 시각은 유지한다.
function compress(file: string): string {
  const { atime, mtime } = fs.statSync(file);
  fs.writeFileSync(`${file}.zst`, zlib.zstdCompressSync(fs.readFileSync(file)));
  fs.utimesSync(`${file}.zst`, atime, mtime);
  fs.rmSync(file);
  return `${file}.zst`;
}

describe("Codex가 압축한 대화 기록 (#146)", () => {
  it("압축되거나 다시 풀려도 같은 채팅의 내용을 계속 읽는다", () => {
    const { project, sessions, adapter, cache, createSync, chats } = setup();
    const file = path.join(sessions, "rollout-2026-12-01T00-00-00-s1.jsonl");
    fs.writeFileSync(file, rollout("s1", project, ["질문", "답변"]));
    const sync = createSync();
    sync.syncAll(false);
    const [chat] = chats();
    const contents = (target: string) => cache.get(adapter, target)?.messages.map((message) => message.content);
    expect(chat.file).toBe(file);

    const packed = compress(file);
    // 다음 스캔 전이라 채팅이 아직 옛 경로를 가리켜도 읽힌다.
    expect(contents(file)).toEqual(["질문", "답변"]);
    sync.syncAll(false);
    expect(chats()).toEqual([{ ...chat, file: packed }]);

    fs.rmSync(packed);
    fs.writeFileSync(file, rollout("s1", project, ["질문", "답변", "추가 질문"]));
    expect(currentRolloutFile(packed)).toBe(file);
    expect(contents(packed)).toEqual(["질문", "답변", "추가 질문"]);
    sync.syncAll(false);
    expect(chats()).toEqual([chat]);
  });

  it("압축본만 있는 대화를 찾고, 원본이 함께 있으면 원본만 쓴다", () => {
    const { project, sessions, createSync, chats } = setup();
    const only = path.join(sessions, "rollout-a.jsonl");
    const both = path.join(sessions, "rollout-b.jsonl");
    fs.writeFileSync(only, rollout("a", project, ["압축본만"]));
    fs.writeFileSync(both, rollout("b", project, ["둘 다"]));
    compress(only);
    fs.writeFileSync(`${both}.zst`, zlib.zstdCompressSync(fs.readFileSync(both)));
    fs.writeFileSync(path.join(sessions, "rollout-c.jsonl.zst"), "깨진 파일");
    createSync().syncAll(false);
    expect(chats().map(({ session, file }) => [session, file]).sort()).toEqual([["a", `${only}.zst`], ["b", both]]);
  });

  it("압축된 부모 대화에서 갈라진 채팅도 부모 내용을 이어 읽는다", () => {
    const { project, sessions, adapter, cache } = setup();
    const parent = path.join(sessions, "rollout-parent.jsonl");
    const shared = rollout("parent", project, ["부모 질문", "부모 답변"]);
    fs.writeFileSync(parent, shared + rollout("parent", project, ["갈라진 뒤 질문"]).split("\n")[1] + "\n");
    const child = path.join(sessions, "rollout-child.jsonl");
    fs.writeFileSync(child, rollout("child", project, ["자식 질문"], { history_base: { thread_id: "parent", end_byte_offset: Buffer.byteLength(shared) } }));
    compress(parent);
    expect(cache.get(adapter, child)?.messages.map((message) => message.content)).toEqual(["부모 질문", "부모 답변", "자식 질문"]);
  });

  it("압축된 대화도 백업하고 지운 뒤 읽을 수 있는 원본 형식으로 복원한다", () => {
    const { project, sessions, database, adapter, cache, createSync, chats, backups } = setup();
    database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'tester', 'hash', 'admin')").run();
    const file = path.join(sessions, "rollout-2026-12-01T00-00-00-s1.jsonl");
    const content = rollout("s1", project, ["질문", "답변"]);
    fs.writeFileSync(file, content);
    createSync().syncAll(false);
    // 채팅이 옛 경로를 가리키는 사이에 압축돼도 백업 없이 지우지 않는다.
    const packed = compress(file);
    const [chat] = chats();
    const backup = backups.backupForDeletion(chat.id, 1);
    expect(backup).not.toBeNull();
    backups.deleteChat(chat.id, 1);
    expect(fs.existsSync(packed)).toBe(false);
    backups.restoreBackup(backup!.id, 1);
    expect(fs.readFileSync(file, "utf8")).toBe(content);
    expect(cache.get(adapter, chats()[0].file)?.messages).toHaveLength(2);
  });
});

describe("WAM 밖에서 한 대화 보이기 (#145)", () => {
  it("Windows와 macOS에서만 기본으로 보인다", () => {
    expect((["win32", "darwin", "linux"] as const).map((platform) => showsExternalChatsByDefault(platform))).toEqual([true, true, false]);
  });

  for (const show of [true, false]) {
    it(`이미 숨긴 외부 대화는 설정이 ${show ? "켜지면 다시 보이고" : "꺼져 있으면 그대로 숨기고"} 위임 채팅은 계속 숨긴다`, () => {
      const { project, sessions, database, createSync, chats } = setup(show);
      fs.writeFileSync(path.join(sessions, "rollout-x.jsonl"), rollout("x", project, ["외부"]));
      createSync().syncAll(false);
      database.prepare("UPDATE chats SET origin = 'delegation'").run();
      database.prepare("INSERT INTO chats(project_id, provider, provider_session_id, history_file, tmux_name, status, title, origin) SELECT id, 'codex', 'delegated', '/기록', 'web_agent_manager_chat_99', 'stopped', '위임', 'delegation' FROM projects LIMIT 1").run();
      const sync = createSync();
      sync.start();
      sync.stop();
      expect(chats().map(({ session, origin }) => [session, origin])).toEqual([["x", show ? "user" : "delegation"], ["delegated", "delegation"]]);
    });
  }

  it("윈도우에서는 수정 시각이 멈춰 있어도 기록 끝의 시각으로 마지막 쓰기를 안다(#246)", () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "wam-rollout-written-"));
    try {
      const file = path.join(folder, "rollout-a.jsonl");
      const line = (timestamp: string) => `${JSON.stringify({ timestamp, type: "event_msg", payload: { text: "가".repeat(100) } })}\n`;
      fs.writeFileSync(file, line("2026-12-26T01:00:00.000Z").repeat(500) + line("2026-12-26T01:10:00.000Z"));
      const opened = new Date("2026-12-26T01:00:00.000Z");
      fs.utimesSync(file, opened, opened);
      expect(rolloutWrittenAt(file, "win32")).toBe(Date.parse("2026-12-26T01:10:00.000Z"));
      expect(rolloutWrittenAt(file, "linux")).toBe(opened.getTime());
      const later = new Date("2026-12-26T02:00:00.000Z");
      fs.utimesSync(file, later, later);
      expect(rolloutWrittenAt(file, "win32")).toBe(later.getTime());
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  });
});
