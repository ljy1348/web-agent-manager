// 완성된 Windows·macOS 앱을 사용자처럼 켜서 가입부터 다른 WAM 연결, 채팅, 재시작까지 확인한다(#246).
// GitHub 빌드 컴퓨터 전용이다. 앱의 실제 설정 폴더를 쓰므로 실제 쓰는 컴퓨터에서는 실행하지 않는다.
// 한 단계가 실패해도 다음 단계를 이어 가고, 마지막에 실패를 모두 알린다. 사용: npx tsx scripts/check-desktop-app.ts <앱 실행 파일>
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { _electron as electron, type ElectronApplication, type Page } from "@playwright/test";
import { totpCode } from "../src/server/core/mfa";
import { checkChatContext } from "./check-chat-context";
import { FILE_REQUEST, startFakeAi } from "./fake-ai-api";

if (process.env.GITHUB_ACTIONS !== "true") throw new Error("GitHub Actions에서만 실행합니다.");
const executablePath = path.resolve(process.argv[2] ?? "");
const windows = process.platform === "win32";
const work = path.join(os.homedir(), "WAM 시험");
const project = path.join(work, "한글 프로젝트 1");
const userData = windows ? path.join(process.env.APPDATA!, "web-agent-manager") : path.join(os.homedir(), "Library/Application Support/web-agent-manager");
const shots = path.resolve("desktop-check");
const port = 4317;
const mainPort = 4399;
// 연결 링크는 자기 컴퓨터 전용 주소로 만들 수 없어 실제 랜 주소를 쓴다.
const lan = Object.values(os.networkInterfaces()).flat().find((item) => item?.family === "IPv4" && !item.internal && !item.address.startsWith("169.254."))?.address ?? "127.0.0.1";
const mainBase = `http://${lan}:${mainPort}`;
const base = `http://127.0.0.1:${port}`;
const username = "관리자";
const password = `시험-${crypto.randomBytes(12).toString("hex")}`;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
for (const directory of [project, shots]) fs.mkdirSync(directory, { recursive: true });
// 작업 기록을 결과 파일로도 남긴다. 다른 컴퓨터의 시험이 끝나기 전에도 받아 볼 수 있다.
const report = fs.createWriteStream(path.join(shots, "result.log"));
const say = (line: string): void => { console.log(line); report.write(`${line}\n`); };

let app: ElectronApplication;
let page: Page;
let main: ChildProcess | undefined;
let shot = 0;
const failures: string[] = [];
const problems: string[] = [];

async function step(name: string, run: () => Promise<string | void>): Promise<boolean> {
  const startedAt = Date.now();
  try {
    const detail = await run();
    say(`✓ ${name} (${Date.now() - startedAt}ms)${detail ? ` — ${detail}` : ""}`);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(`${name}: ${message.slice(0, 600)}`);
    say(`✗ ${name} (${Date.now() - startedAt}ms)\n    ${message.slice(0, 1500).replaceAll("\n", "\n    ")}`);
    return false;
  } finally {
    await page?.screenshot({ path: path.join(shots, `${String(++shot).padStart(2, "0")}-${name.replace(/[^가-힣\w]+/g, "-")}.png`), timeout: 5_000 }).catch(() => undefined);
  }
}

// 조건이 맞을 때까지 되풀이하고, 끝내 안 맞으면 마지막 값을 알린다.
async function until<T>(what: string, read: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 20_000): Promise<T> {
  let last: unknown;
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(300)) {
    try { const value = await read(); last = value; if (accept(value)) return value; } catch (error) { last = error; }
  }
  throw new Error(`${what}: ${timeoutMs / 1000}초 안에 되지 않았습니다. 마지막: ${last instanceof Error ? last.message : JSON.stringify(last)?.slice(0, 700)}`);
}

async function launch(): Promise<void> {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !/^(GITHUB_|RUNNER_|ACTIONS_|npm_|NODE_)/i.test(key))) as Record<string, string>, ANTHROPIC_BASE_URL: ai.url, XAI_API_KEY: "fake-key", GROK_MODELS_BASE_URL: `${ai.url}/v1`, GROK_XAI_API_BASE_URL: `${ai.url}/v1`, GEMINI_API_KEY: "fake-key", GOOGLE_GEMINI_BASE_URL: ai.url, ANTHROPIC_AUTH_TOKEN: "fake-token" };
  app = await electron.launch({ executablePath, env, timeout: 60_000 });
  page = await app.firstWindow({ timeout: 60_000 });
  page.on("pageerror", (error) => problems.push(`화면 오류: ${error.message}`));
  page.on("response", (response) => { if (response.status() >= 500) problems.push(`서버 오류 ${response.status()}: ${response.request().method()} ${new URL(response.url()).pathname}`); });
}

type Reply = { status: number; body: any };
// 앱 창 안에서 로그인한 상태 그대로 API를 부른다.
async function call(method: string, route: string, body?: unknown): Promise<Reply> {
  return page.evaluate(async ({ method: verb, route: url, body: data }) => {
    const me = await (await fetch("/api/auth/me")).json();
    const response = await fetch(`/api${url}`, { method: verb, headers: { "content-type": "application/json", "x-csrf-token": me.csrfToken ?? "" }, body: data === undefined ? undefined : JSON.stringify(data) });
    const text = await response.text();
    try { return { status: response.status, body: JSON.parse(text) }; } catch { return { status: response.status, body: text }; }
  }, { method, route, body });
}
async function ok(method: string, route: string, body?: unknown): Promise<any> {
  const reply = await call(method, route, body);
  assert.ok(reply.status < 300, `${method} ${route} → ${reply.status} ${JSON.stringify(reply.body).slice(0, 500)}`);
  return reply.body;
}

const mainWam = { cookie: "", csrf: "" };
// 메인 WAM(이 저장소에서 빌드한 서버)을 부른다.
async function mainCall(method: string, route: string, body?: unknown): Promise<Reply> {
  const response = await fetch(`${mainBase}/api${route}`, { method, headers: { "content-type": "application/json", cookie: mainWam.cookie, "x-csrf-token": mainWam.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  const cookie = response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
  if (cookie && route === "/auth/login") mainWam.cookie = cookie;
  const text = await response.text();
  try { return { status: response.status, body: JSON.parse(text) }; } catch { return { status: response.status, body: text }; }
}

async function login(): Promise<void> {
  await page.getByLabel("아이디").fill(username);
  await page.getByLabel("비밀번호", { exact: true }).fill(password);
  await page.locator("form button.primary").click();
  await page.getByRole("button", { name: "대시보드" }).first().waitFor({ timeout: 30_000 });
}
// 이름으로 화면을 바꾼다.
const openTab = (name: string): Promise<void> => page.locator("nav button, aside button, header button").filter({ hasText: new RegExp(`^\\s*${name}`) }).first().click({ timeout: 10_000 });
// 설정 항목 하나를 연다. 좁은 창에서는 목록으로 돌아간 뒤 고른다.
async function openSetting(title: string): Promise<void> {
  const item = page.locator(".settings-menu-item").filter({ hasText: title }).first();
  if (!await item.isVisible()) await openTab("설정");
  await item.click({ timeout: 10_000 });
}
// 로그인하지 않은 CLI가 있으면 화면을 새로 열 때마다 뜨는 인증 창을 닫는다.
async function closeAuthDialog(): Promise<void> {
  const dialog = page.getByRole("dialog", { name: "CLI 인증 관리" });
  if (!await dialog.waitFor({ timeout: 4_000 }).then(() => true, () => false)) return;
  await dialog.getByRole("button", { name: "닫기" }).click(); await dialog.waitFor({ state: "detached", timeout: 5_000 });
}
// 설정 항목이 띄운 창을 닫아 다음 항목을 누를 수 있게 한다.
async function closeDialogs(): Promise<void> {
  const dialogs = page.getByRole("dialog");
  for (let left = 4; left && await dialogs.count(); left -= 1) {
    const close = dialogs.last().getByRole("button", { name: "닫기" }).first();
    if (await close.count()) await close.click({ timeout: 5_000 }); else await page.keyboard.press("Escape");
    await sleep(300);
  }
}
const PROVIDERS = ["codex", "claude", "grok", "antigravity"];
const messages = async (provider: string): Promise<string> => JSON.stringify(await ok("GET", `/chats/${chats[provider]}/messages`));
const chatRow = async (id: number): Promise<any> => (await ok("GET", `/chats/${id}`)).chat;
// 터미널을 잠깐 구독해 화면 내용을 읽고, 필요하면 글자를 친다.
async function terminal(id: number, input = ""): Promise<{ status: string; transport: string; text: string }> {
  const row = await chatRow(id);
  const text = await page.evaluate(({ id: chatId, input: data }) => new Promise<string>((resolve) => {
    const socket = new WebSocket(`${location.origin.replace("http", "ws")}/ws`); let received = "";
    socket.onopen = () => { socket.send(JSON.stringify({ type: "subscribe_terminal", chatId, rows: 40 })); if (data) setTimeout(() => socket.send(JSON.stringify({ type: "terminal_input", chatId, data })), 800); };
    socket.onmessage = (event) => { try { const message = JSON.parse(String(event.data)); if (String(message.type).startsWith("terminal")) received += JSON.stringify(message.payload ?? message); } catch { /* 다른 형식 */ } };
    setTimeout(() => { socket.close(); resolve(received); }, 3_000);
  }), { id, input });
  return { status: row.status, transport: row.interactive_transport, text };
}
// 설치된 설정 그대로 MCP 서버를 띄워 도구 하나를 부른다.
async function askMcp(server: { command: string; args: string[]; env: Record<string, string> }, name: string, args: object = {}, timeoutMs = 30_000): Promise<string> {
  const child = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; }); child.stderr.on("data", (chunk) => { out += chunk; }); child.on("error", (error) => { out += error.message; });
  const send = (id: number, method: string, params: object): void => { child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); };
  try {
    send(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "1" } });
    await until("MCP 시작", async () => out, (value) => value.includes('"id":1'), 20_000);
    send(2, "tools/call", { name, arguments: args });
    return await until("MCP 응답", async () => out, (value) => value.includes('"id":2'), timeoutMs);
  } finally { child.kill(); }
}
const alive = async (address: string): Promise<boolean> => fetch(`${address}/health`, { signal: AbortSignal.timeout(1_500) }).then((response) => response.ok, () => false);
const git = (...args: string[]): string => execFileSync("git", ["-C", project, ...args], { encoding: "utf8" });

// 실제 CLI가 가짜 응답 서버를 쓰고, 첫 실행 질문 없이 바로 대화하게 한다. 빌드 컴퓨터의 새 계정에만 쓴다.
const madeFile = path.join(project, "AI가 만든 파일.txt");
const ai = await startFakeAi(madeFile);
fs.writeFileSync(path.join(os.homedir(), ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, projects: Object.fromEntries([project, project.replaceAll("\\", "/")].map((key) => [key, { hasTrustDialogAccepted: true }])) }));
fs.mkdirSync(path.join(os.homedir(), ".codex"), { recursive: true });
fs.writeFileSync(path.join(os.homedir(), ".codex/config.toml"), `model_provider = "fake"\n[model_providers.fake]\nname = "fake"\nbase_url = "${ai.url}/v1"\nwire_api = "responses"\n[projects.'${project}']\ntrust_level = "trusted"\n`);

// agy는 이 설정이 있어야 로그인 없이 API 키로 돈다.
fs.mkdirSync(path.join(os.homedir(), ".gemini/antigravity-cli/cache"), { recursive: true });
fs.writeFileSync(path.join(os.homedir(), ".gemini/antigravity-cli/settings.json"), JSON.stringify({ modelProvider: "gemini", trustedWorkspaces: [project] }));
// 처음 켤 때 한 번 나오는 색상 선택 화면을 이미 지난 상태로 둔다.
fs.writeFileSync(path.join(os.homedir(), ".gemini/antigravity-cli/cache/onboarding.json"), JSON.stringify({ consumerOnboardingComplete: true, enterpriseOnboardingComplete: false, onboardingComplete: true }));

const chats: Record<string, number> = {};
let projectId = 0;
let nodeId = "";
try {
  await step("첫 실행에서 시작 방식 화면이 나온다", async () => { await launch(); await page.waitForSelector("#local-form", { timeout: 30_000 }); });
  await step("이 PC에서 시작하고 한글 아이디로 관리자를 만든다", async () => {
    await page.click("#local-submit");
    await page.waitForSelector("#setup-form", { timeout: 90_000 });
    await page.fill("#username", username); await page.fill("#password", password); await page.fill("#confirm-password", password);
    await page.click("#submit");
    await page.waitForURL(`${base}/**`, { timeout: 60_000 });
    await page.getByLabel("아이디").waitFor({ timeout: 30_000 });
  });
  const loggedIn = await step("로그인한다", login);
  if (!loggedIn) throw new Error("로그인하지 못해 나머지를 진행할 수 없습니다.");

  // 처음 로그인하면 CLI 인증 창이 저절로 뜬다. 사용자처럼 닫는다.
  await step("첫 로그인에 뜨는 CLI 인증 창을 닫는다", async () => {
    await page.getByRole("dialog", { name: "CLI 인증 관리" }).waitFor({ timeout: 20_000 });
    await closeAuthDialog();
  });
  await step("한글과 공백이 있는 폴더를 프로젝트로 등록한다", async () => {
    fs.writeFileSync(path.join(project, "설명 문서.md"), "# 한글 내용\n본문입니다.\n");
    fs.writeFileSync(path.join(project, "README.md"), "# 시험\n");
    execFileSync("git", ["init", "-q", "-b", "main", project]);
    git("config", "user.name", "tester"); git("config", "user.email", "tester@example.com"); git("add", "."); git("commit", "-qm", "첫 커밋");
    projectId = (await ok("POST", "/projects", { path: project, name: "한글 프로젝트" })).project.id;
    const { projects } = await ok("GET", "/projects");
    assert.ok(projects.some((item: any) => item.id === projectId && item.path === project), JSON.stringify(projects).slice(0, 400));
    await page.reload(); await closeAuthDialog();
  });
  await step("모든 화면이 오류 없이 열린다", async () => {
    const opened: string[] = [];
    for (const name of ["대시보드", "채팅", "파일", "지침", "GitHub", "예약", "도구", "설정"]) {
      const tab = page.locator("nav button, aside button, header button").filter({ hasText: new RegExp(`^\\s*${name}`) }).first();
      await tab.click({ timeout: 10_000 }); await sleep(1_500);
      assert.equal(await page.getByText("화면을 표시하지 못했습니다").count(), 0, `${name} 화면이 멈췄습니다.`);
      await page.screenshot({ path: path.join(shots, `화면-${name}.png`) }); opened.push(name);
    }
    for (const title of await page.locator(".settings-menu-text b").allInnerTexts()) {
      await openSetting(title); await sleep(600);
      assert.equal(await page.getByText("화면을 표시하지 못했습니다").count(), 0, `설정 ${title}이 멈췄습니다.`); opened.push(`설정/${title}`);
      await closeDialogs();
    }
    return opened.join(", ");
  });
  await step("한글 이름 파일을 올리고 그대로 내려받는다", async () => {
    const result = await page.evaluate(async (id) => {
      const me = await (await fetch("/api/auth/me")).json();
      const form = new FormData(); form.append("files", new File([new Uint8Array(300_000).fill(65)], "보고서 (최종) 1.txt"));
      const uploaded = await fetch(`/api/projects/${id}/files/upload?path=`, { method: "POST", headers: { "x-csrf-token": me.csrfToken }, body: form });
      const list = await (await fetch(`/api/projects/${id}/files`)).text();
      const read = await fetch(`/api/projects/${id}/files/content/${encodeURIComponent("보고서 (최종) 1.txt")}?path=${encodeURIComponent("보고서 (최종) 1.txt")}`);
      return { uploaded: uploaded.status, reply: await uploaded.text(), list, read: read.status, size: (await read.arrayBuffer()).byteLength };
    }, projectId);
    assert.equal(result.uploaded, 201, result.reply);
    assert.ok(result.list.includes("보고서 (최종) 1.txt"), result.list.slice(0, 300));
    assert.deepEqual([result.read, result.size], [200, 300_000]);
    assert.equal(fs.statSync(path.join(project, "보고서 (최종) 1.txt")).size, 300_000);
  });
  await step("Git 변경과 비교 내용을 읽는다", async () => {
    fs.appendFileSync(path.join(project, "설명 문서.md"), "추가한 줄\n");
    const changes = await ok("GET", `/projects/${projectId}/git/changes?refresh=1`);
    assert.ok(JSON.stringify(changes).includes("설명 문서.md"), JSON.stringify(changes).slice(0, 500));
    const diff = await ok("GET", `/projects/${projectId}/git/diff?path=${encodeURIComponent("설명 문서.md")}`);
    assert.ok(JSON.stringify(diff).includes("추가한 줄"), JSON.stringify(diff).slice(0, 500));
  });
  await step("설치한 CLI를 모두 찾는다", async () => {
    const reply = await until("공급자 확인", () => ok("GET", "/providers/capabilities"), (value) => PROVIDERS.every((name) => value.providers.some((item: any) => item.provider === name && item.cliVersion)), 60_000);
    await ok("PUT", "/admin/cli-prompt-settings", { autoUpdate: false, autoTrust: true });
    return JSON.stringify(reply).slice(0, 700);
  });

  for (const provider of (process.env.WAM_CHECK_PROVIDERS ?? "claude,codex,grok,antigravity").split(",").filter(Boolean)) {
    await step(`${provider} 새 채팅이 켜지고 화면이 나온다`, async () => {
      const { chat } = await ok("POST", "/chats", { projectId, provider }); chats[provider] = chat.id;
      const seen = await until("터미널 내용", () => terminal(chat.id), (value) => value.status === "running" && value.text.length > 200, 45_000);
      assert.notEqual(seen.transport, "app_server", "CLI 터미널 없이 켜졌습니다.");
      return JSON.stringify(seen).slice(0, 700);
    });
    await step(`${provider}에 보낸 메시지의 답이 채팅에 나온다`, async () => {
      const sentence = `${provider} 첫 메시지`;
      await sleep(3_000);
      const sentAt = Date.now(); await ok("POST", `/chats/${chats[provider]}/messages`, { text: sentence });
      await until("AI에 도착", async () => ai.prompts.some((text) => text.includes(sentence)), Boolean, 90_000).catch(async (error) => { throw new Error(`${error.message}\n터미널: ${JSON.stringify(await terminal(chats[provider])).slice(-1200)}`); });
      const arrived = Date.now() - sentAt;
      await until("답변", () => messages(provider), (value) => value.includes(`가짜 응답입니다: ${sentence}`), 90_000)
        .catch(async (error) => { throw new Error(`${error.message}\n터미널: ${JSON.stringify(await terminal(chats[provider])).slice(-900)}\n요청: ${[...new Set(ai.requests)].join(", ")}`); });
      await until("작업 끝 표시", () => chatRow(chats[provider]), (row) => row && !row.busy, 30_000);
      return `AI까지 ${arrived}ms`;
    });
    // Windows 콘솔이 붙여넣기 표시를 없애면 줄마다 따로 전송될 수 있어 실제 CLI로 본다.
    await step(`${provider}에 보낸 여러 줄 메시지가 한 번에 들어간다`, async () => {
      const lines = [`${provider} 첫째 줄`, "", "- 둘째 줄: 따옴표 \"와 \\ 표시", "네", "마지막 줄"]; const from = ai.prompts.length;
      await ok("POST", `/chats/${chats[provider]}/messages`, { text: lines.join("\n") });
      const got = await until("여러 줄 도착", async () => ai.prompts.slice(from).filter((text) => lines.some((line) => line.length > 2 && text.includes(line))), (value) => value.length > 0, 60_000);
      await sleep(3_000);
      const all = ai.prompts.slice(from).filter((text) => lines.some((line) => line.length > 2 && text.includes(line)));
      assert.ok(all.every((text) => text.includes(lines.join("\n"))), `나뉘거나 줄이 붙어 도착: ${JSON.stringify(got).slice(0, 500)}`);
    });
    await step(`${provider}에 파일 이름으로 끝나는 메시지를 보낸다`, async () => {
      const text = `${provider} 파일을 봐줘 @README.md`; const from = ai.prompts.length;
      await ok("POST", `/chats/${chats[provider]}/messages`, { text });
      await until("도착", async () => ai.prompts.slice(from).some((value) => value.includes(text)), (value) => value, 30_000);
    });
    await step(`${provider} 채팅을 화면에서 열어 이어서 보낸다`, async () => {
      await page.goto(`${base}/?tab=chat&project=${projectId}&chat=${chats[provider]}`); await closeAuthDialog();
      const box = page.locator(".composer textarea"); await box.waitFor({ timeout: 15_000 });
      await box.fill(`${provider} 화면에서 보냄`); await page.getByRole("button", { name: "전송", exact: true }).click();
      await until("두 번째 답변", () => messages(provider), (value) => value.includes(`가짜 응답입니다: ${provider} 화면에서 보냄`), 60_000);
    });
  }
  for (const provider of Object.keys(chats)) {
    await step(`${provider}의 파일 수정을 승인하면 실제로 만들어진다`, async () => {
      fs.rmSync(madeFile, { force: true });
      const before = (await messages(provider)).split("파일을 만들었습니다").length;
      await ok("POST", `/chats/${chats[provider]}/messages`, { text: `${FILE_REQUEST} 만들어줘` });
      let approved = "승인 없이 진행";
      await until("파일 생성", async () => {
        const { approvals } = await ok("GET", "/approvals");
        const pending = approvals.find((item: any) => item.status === "pending");
        if (pending) { await ok("POST", `/approvals/${pending.id}/decision`, { decision: "accept" }); approved = "승인함"; }
        return fs.existsSync(madeFile);
      }, Boolean, 60_000).catch(async (error) => { throw new Error(`${error.message}\n터미널: ${JSON.stringify(await terminal(chats[provider])).slice(-1200)}`); });
      assert.equal(fs.readFileSync(madeFile, "utf8"), "승인된 내용\n");
      await until("마무리 답변", () => messages(provider), (value) => value.split("파일을 만들었습니다").length > before, 40_000);
      return approved;
    });
    await step(`${provider} 터미널에 직접 친 글자가 들어간다`, async () => {
      await until("입력 표시", async () => (await terminal(chats[provider], "직접입력abc")).text, (value) => value.includes("abc"), 20_000);
      await terminal(chats[provider], "\u0015");
    });
    await step(`${provider} 터미널 화면이 앱에서 보인다`, async () => {
      await page.goto(`${base}/?tab=chat&project=${projectId}&chat=${chats[provider]}`); await closeAuthDialog();
      const button = page.getByRole("button", { name: "터미널 모드" }); await button.click({ timeout: 10_000 });
      await until("터미널 글자", async () => page.locator(".xterm-rows, .xterm-screen").first().isVisible(), Boolean, 15_000); await sleep(1_500);
      await page.screenshot({ path: path.join(shots, `터미널-${provider}.png`) });
      await page.getByRole("button", { name: "채팅 모드" }).click(); await page.locator(".composer textarea").waitFor({ timeout: 10_000 });
    });
    // 가끔 생기는 실패를 찾을 때는 WAM_CHECK_RESTARTS로 여러 번 되풀이한다.
    for (let turn = 1; turn <= Number(process.env.WAM_CHECK_RESTARTS || 1); turn += 1) await step(`${provider} 채팅을 껐다 켜도 같은 대화가 이어진다${turn > 1 ? ` ${turn}` : ""}`, async () => {
      const id = chats[provider]; const sentence = `${provider} 다시 켠 뒤 ${turn}번째`;
      await ok("POST", `/chats/${id}/stop`); await until("중지", () => chatRow(id), (row) => row.status === "stopped");
      await ok("POST", `/chats/${id}/start`); await until("다시 시작", () => terminal(id), (value) => value.status === "running" && value.text.length > 200, 45_000);
      try {
        await sleep(3_000); await ok("POST", `/chats/${id}/messages`, { text: sentence });
        await until("이어진 답변", () => messages(provider), (value) => value.includes(`가짜 응답입니다: ${sentence}`) && value.includes(`${provider} 첫 메시지`), 60_000);
        await sleep(1_500); await until("작업 끝 표시", () => chatRow(id), (row) => !row.busy, 30_000);
      } catch (error) { throw new Error(`${(error as Error).message}\n터미널: ${JSON.stringify(await terminal(id)).slice(-2500)}`); }
    });
  }
  await step("채팅 이름 변경과 대화 검색이 된다", async () => {
    await ok("POST", `/chats/${chats.claude}/rename`, { name: "이름 바꾼 채팅" });
    assert.ok(JSON.stringify(await ok("GET", `/chats/${chats.claude}`)).includes("이름 바꾼 채팅"));
    await until("대화 검색", () => ok("GET", `/chats/search?q=${encodeURIComponent("첫 메시지")}`), (value) => JSON.stringify(value).includes("첫 메시지"), 60_000);
  });
  await step("채팅을 백업하며 지우고 되살린다", async () => {
    await ok("POST", `/chats/${chats.codex}/stop`);
    await call("DELETE", `/chats/${chats.codex}`);
    const { backups } = await until("삭제 백업", () => ok("GET", `/projects/${projectId}/session-backups`), (value) => value.backups.length > 0, 60_000);
    await ok("POST", `/session-backups/${encodeURIComponent(backups[0].id ?? backups[0].backupId)}/restore`);
    assert.ok(JSON.stringify(await ok("GET", `/chats?projectId=${projectId}`)).includes("codex"));
  });
  await checkChatContext({ ok, step, ai, projectId, providers: PROVIDERS });
  await step("파일을 고치고 지우고 찾는다", async () => {
    await ok("PUT", `/projects/${projectId}/files/content`, { path: "설명 문서.md", content: "# 고친 내용\n" });
    assert.equal(fs.readFileSync(path.join(project, "설명 문서.md"), "utf8"), "# 고친 내용\n");
    fs.writeFileSync(path.join(project, "지울 파일.txt"), "지움");
    await ok("DELETE", `/projects/${projectId}/files?path=${encodeURIComponent("지울 파일.txt")}`);
    assert.ok(!fs.existsSync(path.join(project, "지울 파일.txt")));
    assert.ok(JSON.stringify(await ok("GET", `/projects/${projectId}/files/search?q=${encodeURIComponent("보고서")}`)).includes("보고서 (최종) 1.txt"));
  });
  await step("커밋하고 되돌리고 브랜치와 작업공간을 만든다", async () => {
    await ok("POST", `/projects/${projectId}/git/commit`, { files: ["설명 문서.md"], message: "한글 커밋" });
    assert.ok(git("log", "-1", "--format=%s").includes("한글 커밋"));
    fs.appendFileSync(path.join(project, "설명 문서.md"), "버릴 줄\n");
    await ok("POST", `/projects/${projectId}/git/discard`, { files: ["설명 문서.md"] });
    assert.equal(git("status", "--porcelain", "--", "설명 문서.md").trim(), "");
    const { chat } = await ok("POST", "/chats/worktree", { projectId, provider: "claude", branch: "feat/worktree-check" });
    const { workspaces } = await ok("GET", `/projects/${projectId}/git/workspaces`);
    const tree = workspaces.find((item: any) => JSON.stringify(item).includes("feat/worktree-check"));
    assert.ok(tree, JSON.stringify(workspaces).slice(0, 500));
    await ok("POST", `/chats/${chat.id}/stop`); // 대화가 없는 채팅은 중지하면 목록에서 사라진다.
    await until("작업공간 채팅 정리", () => call("GET", `/chats/${chat.id}`), (reply) => reply.status === 400);
    await ok("DELETE", `/projects/${projectId}/git/worktree?force=1&path=${encodeURIComponent(tree.path)}`);
    assert.ok(!fs.existsSync(tree.path), "작업공간 폴더가 남았습니다.");
  });
  await step("예약을 만들고 바로 실행하고 지운다", async () => {
    const { schedule } = await ok("POST", "/prompt-schedules", { name: "시험 예약", projectId, mode: "existing_chat", chatId: chats.claude, prompt: "예약으로 보낸 글", dailyTime: "03:00", timezone: "Asia/Seoul" });
    await ok("POST", `/prompt-schedules/${schedule.id}/run`);
    await until("예약 답변", () => messages("claude"), (value) => value.includes("가짜 응답입니다: 예약으로 보낸 글"), 90_000);
    await ok("POST", `/prompt-schedules/${schedule.id}/enabled`, { enabled: false }); await ok("DELETE", `/prompt-schedules/${schedule.id}`);
  });
  await step("지침·공용 기억·자주 쓰는 문장을 저장한다", async () => {
    await ok("PUT", "/instructions", { scope: "project", name: "AGENTS.md", projectId, content: "# 지침\n한국어로 답한다.\n" });
    assert.ok((await ok("GET", `/instructions?scope=project&name=AGENTS.md&projectId=${projectId}`)).content.includes("한국어로 답한다."));
    const { memory } = await ok("POST", "/instructions/memories", { text: "시험 규칙", scope: "project", projectId });
    await ok("PATCH", `/instructions/memories/${memory.id}`, { text: "고친 규칙", projectId }); await ok("DELETE", `/instructions/memories/${memory.id}`);
    const { prompt } = await ok("POST", "/quick-prompts", { text: "계속해줘" });
    await ok("PUT", `/quick-prompts/${prompt.id}`, { text: "이어서 해줘" }); await ok("DELETE", `/quick-prompts/${prompt.id}`);
  });
  await step("네 공급자의 MCP를 추가하고 끄고 지운다", async () => {
    for (const provider of PROVIDERS) {
      await ok("POST", "/tools/mcp", { provider, projectId, name: "check-mcp", transport: "stdio", command: process.execPath, args: ["--version"] });
      assert.ok(JSON.stringify(await ok("GET", `/tools/catalog?projectId=${projectId}&fresh=1`)).includes("check-mcp"), provider);
      // Claude는 공식 설정에 끄기가 없어 WAM도 막는다.
      if (provider !== "claude") for (const enabled of [false, true]) await ok("POST", `/tools/mcp/${provider}/project/check-mcp/toggle`, { projectId, enabled });
      await ok("DELETE", `/tools/mcp/${provider}/project/check-mcp?projectId=${projectId}`);
    }
  });
  await step("다른 AI에게 맡기는 도구가 설치되고 실제로 대답한다", async () => {
    for (const provider of PROVIDERS) await ok("POST", `/agent-integrations/${provider}/install`);
    const server = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude.json"), "utf8")).mcpServers["web-agent-manager"];
    const answer = await askMcp(server, "web_agent_manager_list_projects");
    assert.ok(answer.includes("한글 프로젝트"), answer.slice(0, 600));
  });
  await step("맡긴 일을 자식 채팅이 끝내고 결과를 돌려준다", async () => {
    const server = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude.json"), "utf8")).mcpServers["web-agent-manager"];
    // 맡기기는 WAM이 켠 채팅만 할 수 있어, 그 채팅이 받은 확인값으로 부른다.
    const refFile = path.join(os.tmpdir(), "wam-check-chat-ref").replaceAll("\\", "/");
    await ok("POST", `/chats/${chats.claude}/messages`, { text: `!node -e "require('fs').writeFileSync('${refFile}', process.env.WEB_AGENT_MANAGER_CHAT_REF)"` });
    server.env = { ...server.env, WEB_AGENT_MANAGER_CHAT_REF: await until("채팅 확인값", async () => fs.existsSync(refFile) ? fs.readFileSync(refFile, "utf8") : "", Boolean, 30_000) };
    fs.rmSync(refFile);
    for (const provider of PROVIDERS) {
      const answer = await askMcp(server, "web_agent_manager_delegate_and_wait", { sourceChatId: chats.claude, projectId, provider, createNew: true, prompt: `${provider}에게 맡긴 일`, timeoutSeconds: 120 }, 150_000);
      assert.ok(answer.includes("가짜 응답입니다"), `${provider}: ${answer.slice(0, 900)}`);
    }
  });
  await step("계정·설정·설정 백업을 저장하고 되돌린다", async () => {
    for (const provider of PROVIDERS.filter((item) => item !== "antigravity")) {
      const { account } = await ok("POST", "/agent-accounts", { provider, label: "시험 계정" });
      await ok("PATCH", `/agent-accounts/${account.id}`, { label: "바꾼 계정" }); await ok("DELETE", `/agent-accounts/${account.id}?removeFiles=1`);
    }
    await ok("PUT", "/admin/idle-chat-settings", { enabled: true, timeoutHours: 12 });
    await ok("PUT", "/admin/cli-prompt-settings", { autoUpdate: false, autoTrust: true });
    const { backup } = await ok("POST", "/provider-settings/backups", { providers: ["claude", "codex"] });
    await ok("POST", `/provider-settings/backups/${encodeURIComponent(backup.id)}/restore`); await ok("DELETE", `/provider-settings/backups/${encodeURIComponent(backup.id)}`);
  });
  await step("모든 조회 기능이 서버 오류 없이 답한다", async () => {
    // 새 조회 API가 생기면 저절로 포함되도록 소스에서 경로를 모은다. 채울 수 없는 번호가 든 경로는 뺀다.
    const routes = fs.readdirSync("src/server/routes").flatMap((name) => [...fs.readFileSync(path.join("src/server/routes", name), "utf8").matchAll(/router\.get\("([^"]+)"/g)].map((match) => match[1]));
    const file = encodeURIComponent("설명 문서.md"); const failed: string[] = []; let count = 0;
    for (const route of [...new Set(routes)]) {
      const target = route.replace("/projects/:id", `/projects/${projectId}`).replace("/chats/:id", `/chats/${chats.claude}`).replace(/\/(models|usage)\/:provider/, "/$1/claude");
      if (/[:{]/.test(target)) continue;
      const reply = await call("GET", `${target}?projectId=${projectId}&path=${file}&q=a&scope=project&name=AGENTS.md`); count += 1;
      if (reply.status >= 500 || (reply.status === 404 && typeof reply.body === "string")) failed.push(`${reply.status} ${target} ${JSON.stringify(reply.body).slice(0, 160)}`);
    }
    assert.deepEqual(failed, []); return `${count}개`;
  });

  await step("메인 WAM을 켜고 연결 링크를 만든다", async () => {
    const data = path.join(work, "메인 데이터"); fs.mkdirSync(data, { recursive: true });
    const log = fs.openSync(path.join(shots, "main-server.log"), "a");
    main = spawn(process.execPath, ["dist/server/src/server/index.js"], { env: { ...process.env, NODE_ENV: "production", WEB_AGENT_MANAGER_PORT: String(mainPort), WEB_AGENT_MANAGER_HOST: "0.0.0.0", WEB_AGENT_MANAGER_PUBLIC_URL: mainBase, WEB_AGENT_MANAGER_DATA_DIR: data }, stdio: ["ignore", log, log] });
    await until("메인 서버", () => alive(mainBase), Boolean, 60_000);
    assert.equal((await mainCall("POST", "/auth/setup", { username, password, setupCode: fs.readFileSync(path.join(data, "setup-code"), "utf8") })).status, 201);
    assert.equal((await mainCall("POST", "/auth/login", { username, password })).status, 200);
    mainWam.csrf = (await mainCall("GET", "/auth/me")).body.csrfToken;
  });
  await step("받은 링크를 화면에 붙여넣어 메인에 연결한다", async () => {
    const pairing = await mainCall("POST", "/federation/pairings");
    assert.equal(pairing.status, 201, JSON.stringify(pairing.body));
    await openTab("설정"); await openSetting("컴퓨터 연결");
    await page.getByLabel("받은 링크").fill(pairing.body.link);
    await page.getByLabel("메인에 보일 이름").fill("시험용 노트북");
    await page.getByRole("button", { name: "연결", exact: true }).first().click();
    const state = await until("연결 상태", () => ok("GET", "/federation/uplinks"), (value) => value.uplinks?.[0]?.state === "connected", 30_000)
      .catch(async (error) => { throw new Error(`${error.message}\n화면: ${(await page.locator(".federation-settings-card").innerText()).slice(-400)}`); });
    return JSON.stringify(state.uplinks[0]).slice(0, 200);
  });
  await step("메인에서 이 컴퓨터의 프로젝트와 파일, 채팅을 본다", async () => {
    const nodes = await until("메인의 컴퓨터 목록", () => mainCall("GET", "/federation/nodes"), (reply) => reply.body?.nodes?.length > 0);
    nodeId = nodes.body.nodes[0].id;
    const remote = await mainCall("GET", `/federation/nodes/${nodeId}/api/projects`);
    assert.ok(remote.body.projects?.some((item: any) => item.path === project), `${remote.status} ${JSON.stringify(remote.body).slice(0, 400)}`);
    const files = await mainCall("GET", `/federation/nodes/${nodeId}/api/projects/${projectId}/files`);
    assert.ok(JSON.stringify(files.body).includes("보고서 (최종) 1.txt"), JSON.stringify(files.body).slice(0, 400));
    const chats = await mainCall("GET", `/federation/nodes/${nodeId}/api/chats?projectId=${projectId}`);
    assert.equal(chats.status, 200, JSON.stringify(chats.body).slice(0, 300));
  });
  await step("메인에서 이 컴퓨터의 채팅에 보내고 답을 받는다", async () => {
    const sent = await mainCall("POST", `/federation/nodes/${nodeId}/api/chats/${chats.claude}/messages`, { text: "메인에서 보낸 글" });
    assert.ok(sent.status < 300, JSON.stringify(sent.body));
    await until("메인에서 본 답변", () => mainCall("GET", `/federation/nodes/${nodeId}/api/chats/${chats.claude}/messages`), (reply) => JSON.stringify(reply.body).includes("가짜 응답입니다: 메인에서 보낸 글"), 60_000);
  });
  await step("메인의 프로젝트를 이 컴퓨터로 보낸다", async () => {
    const source = path.join(work, "메인 프로젝트"); fs.mkdirSync(source, { recursive: true }); fs.writeFileSync(path.join(source, "보낼 파일.txt"), "보낸 내용\n"); fs.mkdirSync(path.join(source, "하위 폴더")); fs.writeFileSync(path.join(source, "하위 폴더", "a.txt"), "a");
    const created = await mainCall("POST", "/projects", { path: source, name: "보낼 프로젝트" }); assert.equal(created.status, 201, JSON.stringify(created.body));
    const started = await mainCall("POST", `/projects/${created.body.project.id}/transfer`, { nodeId, destinationPath: path.join(work, "받은 프로젝트") });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await until("보내기", async () => fs.existsSync(path.join(work, "받은 프로젝트", "보낼 파일.txt")), Boolean, 60_000);
    assert.equal(fs.readFileSync(path.join(work, "받은 프로젝트", "하위 폴더", "a.txt"), "utf8"), "a");
  });
  await step("두 컴퓨터가 직접 통신으로 바뀐다", async () => {
    await until("직접 통신", () => ok("GET", "/federation/uplinks"), (value) => value.uplinks?.[0]?.direct === true, 40_000);
  });
  await step("2단계 인증을 켜고 끈다", async () => {
    const setup = await ok("POST", "/auth/mfa/setup", { currentPassword: password });
    const enabled = await ok("POST", "/auth/mfa/confirm", { code: totpCode(setup.secret).code });
    assert.equal(enabled.enabled, true);
    await ok("POST", "/auth/mfa/disable", { currentPassword: password, code: enabled.recoveryCodes[0] });
    await page.reload(); await page.getByLabel("아이디").or(page.getByRole("button", { name: "대시보드" })).first().waitFor({ timeout: 20_000 });
    if (await page.getByLabel("아이디").count()) await login(); await closeAuthDialog();
  });
  await step("전체 백업을 만들고 내려받는다", async () => {
    const { backup } = await ok("POST", "/admin/full-backups", { passphrase: "시험용 백업 암호 문장입니다 아주 길게" });
    const size = await page.evaluate(async (id) => (await (await fetch(`/api/admin/full-backups/${encodeURIComponent(id)}/download`)).arrayBuffer()).byteLength, backup.id);
    assert.equal(size, backup.sizeBytes);
  });

  await step("앱을 끄면 서버도 꺼지고 다시 켜면 로그인과 연결이 이어진다", async () => {
    await app.close();
    await until("서버 종료", () => alive(base), (value) => !value, 20_000);
    fs.writeFileSync(path.join(userData, "data", "server.env"), "WAM_DESKTOP_CHECK=1\n", { mode: 0o600 });
    await launch();
    await page.waitForURL(`${base}/**`, { timeout: 90_000 });
    await page.getByRole("button", { name: "대시보드" }).first().waitFor({ timeout: 30_000 });
    await until("메인 재연결", () => ok("GET", "/federation/uplinks"), (value) => value.uplinks?.[0]?.state === "connected", 60_000);
    const again = await until("메인에서 다시 조회", () => mainCall("GET", `/federation/nodes/${nodeId}/api/projects`), (reply) => reply.status === 200, 30_000);
    assert.ok(again.body.projects.some((item: any) => item.path === project));
  });
  await step("화면 오류와 서버 오류가 없었다", async () => { assert.deepEqual([...new Set(problems)], []); });
  await step("앱을 끝내면 남는 프로그램이 없다", async () => { await app.close(); await until("서버 종료", () => alive(base), (value) => !value, 20_000); });
} catch (error) {
  failures.push(`중단: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  main?.kill(); ai.close();
  await Promise.race([app!?.close().catch(() => undefined), sleep(10_000)]);
  for (const name of ["server.log", "app.log"]) {
    const file = path.join(userData, name);
    if (!fs.existsSync(file)) continue;
    fs.copyFileSync(file, path.join(shots, name));
    const lines = fs.readFileSync(file, "utf8").replace(/\u001b\[[0-9;]*m/g, "").split("\n").filter((line) => /\b(ERROR|WARN)\b|Error:|Unhandled/.test(line));
    say(`\n--- ${name}의 경고·오류 ${lines.length}줄`); for (const line of [...new Set(lines.map((value) => value.replace(/^\S+\s/, "").slice(0, 400)))].slice(0, 40)) say(line);
  }
}
if (failures.length) { say(`\n실패 ${failures.length}개\n- ${failures.join("\n- ")}`); process.exit(1); }
say("\n완성된 앱 확인을 모두 통과했습니다.");
process.exit(0);
