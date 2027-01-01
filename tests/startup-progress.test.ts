import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { restMs, StartupProgress } from "../src/server/core/startup-progress";

const folder = fs.mkdtempSync(path.join(os.tmpdir(), "wam-startup-progress-"));
afterEach(() => { vi.restoreAllMocks(); });

it("시작 단계마다 걸린 시간을 남기고 지금 단계를 파일에 적는다 (#205)", async () => {
  const lines: string[] = [];
  for (const level of ["log", "info", "error"] as const) vi.spyOn(console, level).mockImplementation((line: string) => { lines.push(line); });
  const file = path.join(folder, "server.startup"); let now = 100;
  const startup = new StartupProgress(file, () => now);
  startup.step("database"); expect(fs.readFileSync(file, "utf8")).toBe("1 database");
  now = 350; startup.step("services"); expect(fs.readFileSync(file, "utf8")).toBe("2 services");
  now = 400; startup.done(); expect(fs.readFileSync(file, "utf8")).toBe("ready");
  // 뒤로 옮긴 일은 실패해도 서버를 멈추지 않는다.
  await startup.background("cli-auth", () => Promise.reject(new Error("없음")));
  // 적을 곳이 없거나 쓸 수 없어도 서버 시작을 막지 않는다.
  new StartupProgress(undefined).step("database"); new StartupProgress(path.join(folder, "없는 폴더/x")).step("database");
  fs.rmSync(folder, { recursive: true, force: true });
});

it("오래 붙잡은 뒤에는 그만큼 쉰다 (#205)", () => {
  expect([0, 40, 300, 5_000].map(restMs)).toEqual([15, 15, 300, 1_000]);
});
