import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type AppDatabase } from "../src/server/core/database";

const roots: string[] = [];
const databases: AppDatabase[] = [];

// 실제 스키마가 적용된 임시 데이터베이스를 연다.
function open(dataDir: string): AppDatabase {
  const database = openDatabase({
    rootDir: dataDir, dataDir, homeDir: dataDir,
    host: "127.0.0.1", port: 0, publicUrl: "", allowedRoots: ["/"],
    sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" },
  });
  databases.push(database);
  return database;
}

const CURRENT_LIST = "IN ('codex', 'claude', 'grok', 'antigravity')";
const GROK_ERA_LIST = "IN ('codex', 'claude', 'grok')";

// 공급자 CHECK가 있는 테이블을 모두 antigravity 추가 이전(grok까지) 제약으로 되돌린다. 행·인덱스·트리거는 그대로 옮긴다.
function downgradeToGrokEra(database: AppDatabase): string[] {
  database.prepare("DELETE FROM agent_accounts WHERE provider = 'antigravity'").run();
  const tables = database.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql LIKE ?").all(`%${CURRENT_LIST}%`) as Array<{ name: string; sql: string }>;
  database.pragma("foreign_keys = OFF");
  database.pragma("legacy_alter_table = ON");
  for (const table of tables) {
    const extras = database.prepare("SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND tbl_name = ? AND sql IS NOT NULL").all(table.name) as Array<{ sql: string }>;
    database.exec(`ALTER TABLE ${table.name} RENAME TO ${table.name}_downgrade`);
    database.exec(table.sql.replaceAll(CURRENT_LIST, GROK_ERA_LIST));
    database.exec(`INSERT INTO ${table.name} SELECT * FROM ${table.name}_downgrade`);
    database.exec(`DROP TABLE ${table.name}_downgrade`);
    for (const extra of extras) database.exec(extra.sql);
  }
  database.pragma("legacy_alter_table = OFF");
  database.pragma("foreign_keys = ON");
  return tables.map((table) => table.name);
}

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("Antigravity 공급자 제약 마이그레이션 (#195)", () => {
  it("grok까지만 허용하던 DB를 다시 열면 모든 공급자 제약이 넓혀지고 행·인덱스·트리거·기본 계정이 보존된다", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-provider-migration-"));
    roots.push(dataDir);
    const first = open(dataDir);
    first.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', '/tmp/sample')").run();
    first.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, title) VALUES (7, 1, 'grok', 'wam-grok-7', '기존 Grok 채팅')").run();
    const tables = downgradeToGrokEra(first);
    // 고정 목록이던 예전 마이그레이션 대상 밖의 테이블도 포함돼야 한다(빠뜨리면 그 테이블에 새 공급자 행을 넣을 때 CHECK 오류).
    expect(tables).toEqual(expect.arrayContaining(["chats", "agent_accounts", "token_usage_events", "credential_vault_mcp_bindings", "prompt_schedules", "provider_update_runs"]));
    expect(() => first.prepare("INSERT INTO chats(project_id, provider, tmux_name, title) VALUES (1, 'antigravity', 'wam-agy-x', 'x')").run()).toThrow(/CHECK/);
    first.close();
    databases.splice(databases.indexOf(first), 1);

    const reopened = open(dataDir);
    for (const table of tables) {
      const row = reopened.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string };
      expect(row.sql, table).toContain("'antigravity'");
    }
    expect(reopened.prepare("SELECT title FROM chats WHERE id = 7").get()).toEqual({ title: "기존 Grok 채팅" });
    expect(reopened.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'cleanup_orphaned_mcp_credential'").get()).toBeTruthy();
    expect(reopened.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_credential_vault_mcp_project'").get()).toBeTruthy();
    expect(reopened.prepare("SELECT label, config_dir FROM agent_accounts WHERE provider = 'antigravity' AND is_default = 1").get()).toEqual({ label: "기본 Antigravity 계정", config_dir: null });
    expect(() => reopened.prepare("INSERT INTO chats(project_id, provider, tmux_name, title) VALUES (1, 'antigravity', 'wam-agy-1', 'Antigravity 채팅')").run()).not.toThrow();
    expect(reopened.pragma("foreign_key_check")).toEqual([]);
  });
});
