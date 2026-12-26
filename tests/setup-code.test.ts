import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { SetupCode } from "../src/server/core/setup-code";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

describe("첫 관리자 설정 코드 (#254)", () => {
  it("관리자가 없을 때만 코드를 만들고, 다시 켜도 같은 코드를 알려 주며, 관리자가 생기면 지운다", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-setup-")); cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const database = openDatabase({ dataDir: root, homeDir: root } as AppConfig); cleanups.push(() => database.close());
    const shown: string[] = []; const open = (): SetupCode => new SetupCode(database, root, (text) => { shown.push(text); });
    const first = open(); const code = fs.readFileSync(path.join(root, "setup-code"), "utf8").trim();
    expect(code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/); expect(shown[0]).toContain(code);
    open(); expect(shown[1]).toContain(code);
    expect(first.matches(code)).toBe(true); expect(first.matches(`${code}X`)).toBe(false); expect(first.matches("")).toBe(false);
    // 파일이 지워지거나 깨지면 새 코드를 만들고, 빈 코드로 통과시키지 않는다.
    fs.writeFileSync(path.join(root, "setup-code"), ""); expect(first.matches("")).toBe(false);
    expect(shown[2]).not.toContain(code); expect(first.matches(fs.readFileSync(path.join(root, "setup-code"), "utf8"))).toBe(true);
    database.prepare("INSERT INTO users(username, password_hash, role) VALUES ('admin', 'x', 'admin')").run();
    expect(open().required()).toBe(false); expect(fs.existsSync(path.join(root, "setup-code"))).toBe(false); expect(shown).toHaveLength(3);
  });
});
