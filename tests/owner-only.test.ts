import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig, loadServerEnv } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { openToOthers, restrictWindowsDirectory } from "../src/server/core/owner-only";
import { CredentialVault } from "../src/server/services/credential-vault";

// Windows 설치 파일을 만들 때 실제 Windows에서도 돌린다(release-desktop.yml).
const cleanup: Array<() => void> = [];
afterEach(() => { vi.unstubAllEnvs(); for (const item of cleanup.splice(0).reverse()) item(); });

function temporary(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wam-owner-"));
  cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

describe("소유자 전용 폴더 (#245)", () => {
  it("윈도우에서는 유닉스 권한 값으로 막지 않고, 다른 곳에서는 그대로 막는다", () => {
    expect(openToOthers({ mode: 0o40777 }, "win32")).toBe(false);
    expect(openToOthers({ mode: 0o40777 }, "linux")).toBe(true);
    expect(openToOthers({ mode: 0o100640 }, "darwin")).toBe(true);
    expect(openToOthers({ mode: 0o40700 }, "linux")).toBe(false);
  });

  it("윈도우에서는 상속을 끊고 현재 사용자·SYSTEM·관리자만 허용하며 한 번만 실행한다", () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const run = (file: string, args: string[]): string => { calls.push({ file, args }); return file.endsWith("whoami.exe") ? '"pc\\me","S-1-5-21-1-2-3-1001"\r\n' : ""; };
    const directory = `C:\\wam-test\\${Date.now()}\\secrets`;
    restrictWindowsDirectory(directory, "win32", run);
    restrictWindowsDirectory(directory.toUpperCase(), "win32", run);
    expect(calls).toHaveLength(2);
    expect(calls[1].file).toMatch(/System32\\icacls\.exe$/);
    expect(calls[1].args).toEqual([directory, "/inheritance:r", "/grant:r", "*S-1-5-21-1-2-3-1001:(OI)(CI)F", "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F", "/q"]);
  });

  it("권한을 제한하지 못하면 열쇠를 만들지 않도록 알리고, 다음에 다시 시도한다", () => {
    const directory = `E:\\wam-test\\${Date.now()}\\secrets`;
    const run = vi.fn((file: string): string => { if (file.endsWith("icacls.exe")) throw new Error("FAT32"); return "S-1-5-21-9"; });
    expect(() => restrictWindowsDirectory(directory, "win32", run)).toThrow(/NTFS/);
    expect(() => restrictWindowsDirectory(directory, "win32", run)).toThrow(/NTFS/);
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("지금 운영체제에서 비밀값을 저장하고 다시 읽는다", async () => {
    const dataDir = temporary();
    const database = openDatabase({ ...loadConfig(), dataDir });
    cleanup.push(() => database.close());
    const id = new CredentialVault(database, dataDir).put("system", "test", "federation", "token", "값-1");
    let observed = "";
    await new CredentialVault(database, dataDir).withSecret(id, "test", async (value) => { observed = value; });
    expect(observed).toBe("값-1");
    if (process.platform === "win32") {
      for (const target of ["secrets", "secrets\\credential-vault.key"]) {
        const acl = execFileSync("icacls.exe", [path.join(dataDir, target)], { encoding: "latin1" });
        // Everyone, Authenticated Users, Users 그룹에는 권한이 없어야 한다.
        expect(acl).not.toMatch(/Everyone|Authenticated Users|BUILTIN\\Users/);
        expect(acl).toMatch(/NT AUTHORITY\\SYSTEM/);
      }
    }
  });

  it("지금 운영체제에서 서버 환경 파일을 읽는다", () => {
    const dataDir = temporary();
    fs.writeFileSync(path.join(dataDir, "server.env"), "WAM_OWNER_ONLY_TEST=1\n", { mode: 0o600 });
    vi.stubEnv("WEB_AGENT_MANAGER_DATA_DIR", dataDir);
    cleanup.push(() => { delete process.env.WAM_OWNER_ONLY_TEST; });
    expect(loadServerEnv()).toBe(true);
    expect(process.env.WAM_OWNER_ONLY_TEST).toBe("1");
  });
});
