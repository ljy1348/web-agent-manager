import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { buildReport, issueUrl, logDates, pickProblems, redact } from "../electron/problem-report.cjs";
import type { AuthenticatedRequest } from "../src/server/core/auth";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { createProblemReportRouter } from "../src/server/routes/problem-report-routes";

const { appendCapped, createAppLog, readTail } = createRequire(import.meta.url)("../electron/app-log.cjs");
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function temporary(): string { const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-report-")); cleanups.push(() => fs.rmSync(root, { recursive: true, force: true })); return root; }

describe("앱 기록 #180", () => {
  it("크기를 넘으면 이전 파일 하나만 남기고, 같은 내용은 반복해 쌓지 않는다", () => {
    const root = temporary(); const file = path.join(root, "app.log");
    let now = Date.parse("2026-12-24T00:00:00Z");
    const log = createAppLog(root, { now: () => now, maxBytes: 200 });
    for (let index = 0; index < 50; index += 1) log("error", "start", "포트가 사용 중입니다");
    expect(fs.readFileSync(file, "utf8")).toBe("2026-12-24T00:00:00.000Z ERROR [start] 포트가 사용 중입니다\n");
    now += 11 * 60_000; log("error", "start", "포트가 사용 중입니다");
    expect(fs.readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2);
    for (let index = 0; index < 50; index += 1) log("warn", "connect", `실패 ${index}`);
    expect(fs.statSync(file).size).toBeLessThanOrEqual(200); expect(fs.statSync(`${file}.1`).size).toBeLessThanOrEqual(200);
    expect(fs.readdirSync(root).sort()).toEqual(["app.log", "app.log.1"]);
    expect(readTail(file, 20).length).toBeLessThanOrEqual(20); expect(readTail(path.join(root, "none"))).toBe("");
    // 쓸 수 없는 곳이어도 앱을 멈추지 않는다.
    expect(() => appendCapped(path.join(root, "없는 폴더", "app.log"), "x")).not.toThrow();
  });
});

describe("개인정보 가리기 #181", () => {
  const hidden: Array<[string, string[]]> = [
    ["Authorization: Bearer abc.def-ghi", ["abc.def"]], ['{"password":"p w d","csrfToken":"zz9"}', ["p w d", "zz9"]], ["ghp_abcdefghijklmnop1234 sk-ant-api03-xxxxxxxx xoxb-1234567890", ["ghp_", "sk-ant", "xoxb"]],
    ["-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----", ["MIIabc"]], ["https://user:pw@my.example.org:8443/a?token=abc wss://host.example/ws", ["my.example", "pw", "abc", "host.example"]],
    ["보낸 사람 a.b+c@mail.example.co.kr", ["a.b", "mail.example"]], ["192.168.0.4 fe80::1ff:fe23:4567:890a", ["192.168", "fe80"]], ["/home/kim/secret-project/a.ts", ["kim", "secret-project"]],
    ["/Users/kim lee/내 사업/a.ts", ["kim", "lee", "사업"]], [String.raw`C:\Users\John Doe\My Project\a.ts`, ["John", "Doe", "My Project"]], [String.raw`{"cwd":"C:\\Users\\kim\\work"}`, ["kim", "work"]],
    ["key AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", ["AbCdEf"]],
  ];
  it.each(hidden)("%s", (line, secrets) => { const result = redact(line); for (const secret of secrets) expect(result).not.toContain(secret); });

  it("이름은 넘겨받은 것만 가리고, 원인을 찾는 데 필요한 내용은 남긴다", () => {
    expect(redact("kim이 비밀사업을 열지 못함, kimchi", ["kim", "비밀사업", "a", "server"])).toBe("<이름>이 <이름>을 열지 못함, kimchi");
    const kept = "2026-12-24T09:12:33.123Z ERROR [server] EADDRINUSE 127.0.0.1:4317 v0.9.0-preview.32 http://127.0.0.1:4317/api/chats/12";
    expect(redact(kept, ["server"])).toBe(kept);
    // 주소 바로 뒤에 괄호가 붙은 안내문에서도 이 컴퓨터의 포트는 남긴다.
    expect(redact("http://127.0.0.1:4317(포트 4317)를 이미 다른 프로그램이 씁니다")).toBe("http://127.0.0.1:4317/(포트 4317)를 이미 다른 프로그램이 씁니다");
    expect(redact("https://my.example.org(내 서버) https://my.example.org/a(b/secret")).toBe("https://<주소>(내 서버) https://<주소>");
    expect(redact("at file:///Applications/web-agent-manager.app/Contents/Resources/app/dist/server/a.js:12:34")).toContain("/dist/server/a.js:12:34");
  });

  it("경고와 오류만 스택과 함께 고르고, GitHub 주소는 길이를 넘기지 않는다", () => {
    const text = ["2026-12-24T00:00:00Z INFO  [a] 평범", "2026-12-24T00:00:01Z ERROR [a] 실패", "    at run (a.js:1)", "2026-12-24T00:00:02Z INFO  [a] 평범"].join("\n");
    expect(pickProblems(text)).toEqual(["2026-12-24T00:00:01Z ERROR [a] 실패", "    at run (a.js:1)"]);
    expect(pickProblems("하나\n둘", 1)).toEqual(["둘"]);
    const long = Array.from({ length: 100 }, (_, index) => `2026-12-24T00:00:01Z ERROR [a] 한국어로 적힌 긴 오류 ${index}`).join("\n");
    const report = buildReport({ version: "0.9.0", installKind: "desktop", logs: [{ title: "앱 기록", text: long }, { title: "서버 기록", text: long }] });
    const url = issueUrl(`${report}\n끝말`);
    expect(url.length).toBeLessThanOrEqual(8_000);
    const body = new URL(url).searchParams.get("body")!;
    expect(body).toContain("v0.9.0"); expect(body).toContain("오류 99"); expect(body).toContain("끝말"); expect(body).toContain("오래된 기록은 뺐습니다");
    expect((body.match(/```/g) ?? []).length % 2).toBe(0);
    expect(issueUrl("가".repeat(50_000)).length).toBeLessThanOrEqual(8_000);
  });
});

describe("이름 목록을 모를 때 #385", () => {
  const build = (kind: string | undefined, text: string) => buildReport({ version: "0.9.0", installKind: "desktop", logs: [{ title: "기록", kind, text }], namesKnown: false });
  const at = "2026-12-24T00:00:01.000Z";

  it("서버 기록은 문구와 숫자, 오류 코드, 프로그램 안의 위치만 남기고 이름이 들어갈 수 있는 값은 뺀다", () => {
    const report = build("server", [
      `${at} ERROR [chat-deletion] 채팅을 삭제하지 못했습니다 ${JSON.stringify({ chatId: 12, title: "월급표 정리", provider: "claude", error: { name: "TypeError", message: "비밀사업 없음", stack: "TypeError: 비밀사업 없음\n    at remove (/work/moonbase/dist/server/src/server/index.js:12:34)\n    at node:net:19:4" } })}`,
      `${at} WARN  [http] 요청 거부 ${JSON.stringify({ method: "GET", path: "/api/projects/moonbase?name=moonbase", status: 404, user: "someone" })}`,
      `${at} WARN  [console] [web-agent-manager:git] instruction-copy-failed ${JSON.stringify({ name: "moonbase.md", error: "ENOENT: no such file, open '/work/moonbase/a'" })}`,
      `${at} ERROR [console] moonbase 폴더를 열지 못함`,
      `${at} ERROR [a] 잘린 상세 {"title":"월급표 정리`,
      "Error: moonbase", "    at start (/work/moonbase/dist/server/src/server/index.js:56:7)", "    at other (/work/moonbase/run.js:1:2)",
    ].join("\n"));
    for (const secret of ["월급표", "비밀사업", "moonbase", "someone"]) expect(report).not.toContain(secret);
    for (const kept of ["채팅을 삭제하지 못했습니다", '"chatId":12', '"provider":"claude"', "TypeError", "at dist/server/src/server/index.js:12:34", "at node:net:19:4", '"path":"/api/projects/…"', '"status":404', "[web-agent-manager:git] instruction-copy-failed", "ENOENT", "at dist/server/src/server/index.js:56:7"]) expect(report).toContain(kept);
    // 뺀 것을 글에 밝힌다.
    expect(report).toContain("이름 목록을 읽지 못해");
  });

  it("화면 기록과 종류를 모르는 기록은 문구까지 빼고, 앱 기록은 어느 폴더의 경로든 가린다", () => {
    const line = `${at} ERROR [window] (someone) TypeError: moonbase 채팅 실패\n    at x (https://wam.example/assets/index-a1.js:1:234)`;
    for (const kind of ["client", undefined]) {
      const report = build(kind, line);
      for (const secret of ["someone", "moonbase", "wam.example"]) expect(report).not.toContain(secret);
      expect(report).toContain("[window] TypeError <뺀 값>"); expect(report).toContain("at assets/index-a1.js:1:234");
    }
    const app = build("app", `${at} ERROR [window] 화면이 꺼졌습니다: oom(5)\n${at} ERROR [start] ENOENT: open '/work/달 기지/a.db' http://127.0.0.1:4317/a`);
    expect(app).not.toContain("달 기지"); expect(app).toContain("oom(5)"); expect(app).toContain("ENOENT: open '<경로>' http://127.0.0.1:4317/a");
  });

  it("이름을 모두 알면 값을 빼지 않고, 날짜별 기록은 종류마다 최신순으로 고른다", () => {
    const report = buildReport({ version: "0.9.0", installKind: "desktop", logs: [{ title: "기록", text: `${at} ERROR [a] 실패 {"title":"월급표 정리","detail":"그대로"}` }], names: ["월급표 정리"] });
    expect(report).toContain('{"title":"<이름>","detail":"그대로"}'); expect(report).not.toContain("뺀 값");
    expect(logDates(["server-2026-12-23.log", "client-2026-12-25.log", "server-2026-12-24.log", "server-old.log"], "server")).toEqual(["2026-12-24", "2026-12-23"]);
  });
});

describe("문제 신고 API #181", () => {
  it("관리자에게만 주고 프로젝트·채팅·컴퓨터 이름을 가린다", async () => {
    const root = temporary(); const appDir = path.join(root, "app"); fs.mkdirSync(appDir);
    fs.writeFileSync(path.join(appDir, "app.log"), `2026-12-24T00:00:01Z ERROR [a] 비밀사업 채팅 월급표 정리 실패 (작업용맥)\n`);
    const saved = process.env.WEB_AGENT_MANAGER_APP_LOG_DIR; process.env.WEB_AGENT_MANAGER_APP_LOG_DIR = appDir;
    cleanups.push(() => { if (saved === undefined) delete process.env.WEB_AGENT_MANAGER_APP_LOG_DIR; else process.env.WEB_AGENT_MANAGER_APP_LOG_DIR = saved; });
    const database = openDatabase({ rootDir: root, homeDir: root, dataDir: root, host: "127.0.0.1", port: 0, publicUrl: "http://127.0.0.1", allowedRoots: [root], sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" } } as AppConfig);
    cleanups.push(() => database.close());
    database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
    const { lastInsertRowid } = database.prepare("INSERT INTO projects(name, path) VALUES ('비밀사업', ?)").run(root);
    database.prepare("INSERT INTO chats(project_id, provider, tmux_name, title) VALUES (?, 'claude', 't1', '월급표 정리')").run(lastInsertRowid);
    let role = "admin";
    const app = express(); app.use(express.json());
    app.use((request: AuthenticatedRequest, _response, next) => { request.authUser = { id: 1, username: "admin", role } as AuthenticatedRequest["authUser"]; request.authSession = { id: 1, csrfToken: "", expiresAt: "", temporary: false, reauthenticatedAt: null }; next(); });
    app.use("/api", createProblemReportRouter(database, { version: "0.9.0", installKind: "desktop" }));
    const server = http.createServer(app); await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); cleanups.push(() => { server.closeAllConnections(); server.close(); });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/problem-report`;
    const { report } = await (await fetch(base)).json() as { report: string };
    expect(report).toContain("<이름> 채팅 <이름> 실패");
    for (const secret of ["비밀사업", "월급표"]) expect(report).not.toContain(secret);
    const post = (body: unknown) => fetch(`${base}/issue-url`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await (await post({ report })).json() as { url: string }).url).toMatch(/^https:\/\/github\.com\/ljy1348\/web-agent-manager\/issues\/new\?/);
    expect((await post({ report: "" })).status).toBe(400);
    role = "member";
    expect((await fetch(base)).status).toBe(403); expect((await post({ report })).status).toBe(403);
  });
});
