import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const folder = "android/app/src/main/java/com/webagentmanager/android";
const hasJava = spawnSync("javac", ["-version"]).status === 0;

// 앱에 들어가는 SyncSchedule을 그대로 컴파일해, 적은 순서대로 부른 결과를 받는다. 시각은 초로 적는다.
function run(steps: string[]): string[] {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wam-sync-"));
  try {
    const driver = path.join(directory, "Driver.java");
    fs.writeFileSync(driver, `package com.webagentmanager.android;
class Driver { public static void main(String[] steps) { SyncSchedule s = new SyncSchedule(); int last = 0; for (String step : steps) { String[] p = step.split(" "); long now = Long.parseLong(p[1]) * 1000;
  switch (p[0]) { case "start": { int got = s.start(p[2], now); if (got != 0) last = got; System.out.println(got != 0); break; } case "ok": s.finish(last, true, now); break; case "fail": s.finish(last, false, now); break; case "late-ok": s.finish(last - 1, true, now); break; case "reset": s.reset(); break; default: System.out.println((s.unfinished() ? "again " : "rest ") + s.dueIn(now) / 1000); } } } }`);
    execFileSync("javac", ["-encoding", "UTF-8", "-d", directory, path.resolve(folder, "SyncSchedule.java"), driver]);
    return execFileSync("java", ["-cp", directory, "com.webagentmanager.android.Driver", ...steps], { encoding: "utf8" }).trim().split(/\r?\n/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

describe.skipIf(!hasJava)("안드로이드 기기 등록을 다시 할 때 (#379)", () => {
  it("끝낸 일은 로그인이 바뀌거나 새 문서를 열거나 30분이 지나야 다시 한다", () => {
    expect(run(["start 0 a", "ok 1", "start 2 a", "look 2", "start 3 b", "ok 4", "start 5 b", "reset 6", "start 6 b", "ok 7", "start 1000 b", "start 1807 b"]))
      .toEqual(["true", "false", "rest 1799", "true", "false", "true", "false", "true"]);
  }, 30_000);

  it("실패하면 15초부터 두 배씩 늘려 30분까지 기다리고, 성공하면 멈춘다", () => {
    const waits: string[] = []; const steps: string[] = ["start 0 a"]; let now = 0;
    for (let turn = 0; turn < 9; turn += 1) { steps.push(`fail ${now}`, `look ${now}`); const wait = Math.min(15 * 2 ** turn, 1800); waits.push(`again ${wait}`); steps.push(`start ${now + wait - 1} a`, `start ${now + wait} a`); now += wait; }
    steps.push(`ok ${now}`, `look ${now}`, `start ${now + 60} a`);
    expect(run(steps)).toEqual(["true", ...waits.flatMap((wait) => [wait, "false", "true"]), "rest 1800", "false"]);
  }, 30_000);

  it("답이 끝내 오지 않은 시도는 2분 뒤에 다시 하고, 끝난 줄 알았던 일이 뒤늦게 실패해도 다시 한다", () => {
    expect(run(["start 0 a", "look 1", "start 119 a", "start 120 a", "ok 121", "fail 125", "look 125", "start 140 a"])).toEqual(["true", "again 119", "false", "true", "again 15", "true"]);
  }, 30_000);
});

describe.skipIf(!hasJava)("앞선 시도의 늦은 답 (#379)", () => {
  it("다시 시작한 시도가 실패한 뒤 앞선 시도의 성공이 와도 다시 한다", () => {
    expect(run(["start 0 a", "reset 1", "start 1 b", "fail 2", "late-ok 3", "look 3", "start 17 b"])).toEqual(["true", "true", "again 14", "true"]);
  }, 30_000);
});

describe("안드로이드 기기 등록의 연결 (#379)", () => {
  const read = (name: string): string => fs.readFileSync(path.resolve(folder, name), "utf8");
  it("인증과 푸시를 따로 기억하고, 화면으로 돌아왔을 때와 실패한 뒤에 다시 본다", () => {
    const main = read("MainActivity.java");
    expect(main).toMatch(/int trust = trustSync\.start\(cookies, now\);\s+if \(trust != 0\) AppTrustManager\.sync/); expect(main).toMatch(/int push = pushSync\.start\(cookies, now\);\s+if \(push != 0\)/);
    expect(main).toMatch(/passedInitialResume = true;[^}]*planSync\(\);\s+return;/);
    expect(main).toMatch(/evaluateJavascript\(FOREGROUND_RESUME_SCRIPT, null\);\s+syncDevice\(\);/); expect(main).toMatch(/schedule\.finish\(attempt, ok, [^;]+;\s+planSync\(\);/);
  });
  it("로그인하지 않은 것과 서버에 닿지 못한 것을 나눈다", () => {
    expect(read("AuthenticatedApiClient.java")).toContain("if (response.status == 401) throw new SignedOutException();");
    expect(read("AppTrustManager.java")).toMatch(/catch \(AuthenticatedApiClient\.SignedOutException signedOut\) \{\s+if \(bootstrapAttempted\(context\)\) return;/);
  });
});
