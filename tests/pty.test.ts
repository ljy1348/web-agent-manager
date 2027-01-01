import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { leftoverHosts, spawnPty } from "../src/server/core/pty";

const windows = process.platform === "win32";
// 이 프로세스가 연 터미널의 콘솔 호스트 수
const hosts = (): number => Number(execFileSync("powershell.exe", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid} AND Name='conhost.exe'" | Measure-Object).Count`], { encoding: "utf8" }).trim());

describe("터미널 뒷정리 (#354)", () => {
  it("끝난 터미널을 여는 동안 만들어진 콘솔 호스트만 고르고, 열려 있는 터미널과 겹치면 남긴다", () => {
    const output = "11 100\r\n12 130\r\n13 150\r\n14 900\r\n";
    expect(leftoverHosts(output, [{ from: 98, to: 110 }, { from: 128, to: 150 }], [{ from: 150, to: 170 }])).toEqual([11, 12]);
    expect(leftoverHosts("", [{ from: 0, to: 999 }], [])).toEqual([]);
  });

  it.runIf(windows)("스스로 끝나거나 taskkill로 끝낸 터미널의 콘솔 호스트를 남기지 않고, 열려 있는 것은 그대로 쓴다", async () => {
    const options = { cols: 80, rows: 24, cwd: process.cwd(), env: process.env as Record<string, string> };
    const before = hosts(); const open = spawnPty("cmd.exe", ["/k"], options); let said = ""; open.onData((data) => { said += data; });
    const gone = [1, 2, 3].map(() => { const child = spawnPty("cmd.exe", ["/c", "ver"], options); child.onData(() => undefined); return new Promise((resolve) => child.onExit(resolve)); });
    const killed = spawnPty("cmd.exe", ["/k"], options); killed.onData(() => undefined); gone.push(new Promise((resolve) => killed.onExit(resolve)));
    await new Promise((resolve) => setTimeout(resolve, 1_000)); expect(hosts()).toBe(before + 5); execFileSync("taskkill", ["/pid", String(killed.pid), "/T", "/F"], { stdio: "ignore" });
    await Promise.all(gone); await vi.waitFor(() => expect(hosts()).toBe(before + 1), { timeout: 30_000, interval: 1_000 });
    said = ""; open.write("echo wam-%OS%\r"); await vi.waitFor(() => expect(said).toContain("wam-Windows_NT"), { timeout: 10_000 }); open.kill();
  }, 90_000);
});
