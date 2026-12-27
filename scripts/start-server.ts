import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { readProductEnv, serverEnv } from "../src/server/core/config";
import { finishSwap, hasUnfinishedSwap, readPending, swapBack, swapIn, UPDATE_EXIT_CODE, writeUpdateResult, type PendingUpdate } from "../src/server/core/update-swap";

// 서버를 띄우고, 서버가 업데이트를 준비해 종료하면 파일을 바꿔 다시 띄우는 실행기(#118).
// 새 버전이 제한 시간 안에 정상 응답하지 않으면 이전 버전으로 되돌린다.
const rootDir = process.cwd();
const entry = path.join(rootDir, "dist", "server", "src", "server", "index.js");
const HEALTH_TIMEOUT_MS = Number(process.env.WEB_AGENT_MANAGER_UPDATE_HEALTH_TIMEOUT_MS) || 180_000;
let child: ChildProcess | null = null;
let stopping = false;

const log = (message: string): void => { process.stdout.write(`[web-agent-manager:launcher] ${message}\n`); };

// 서버를 실행하고 종료 코드를 돌려주는 약속을 함께 만든다.
function start(): { process: ChildProcess; exited: Promise<number> } {
  const server = spawn(process.execPath, [entry], { cwd: rootDir, stdio: "inherit", env: { ...process.env, WEB_AGENT_MANAGER_LAUNCHER: "1" } });
  child = server;
  const exited = new Promise<number>((resolve) => {
    server.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    server.once("error", (error) => { log(`서버를 실행하지 못했습니다: ${error.message}`); resolve(1); });
  });
  return { process: server, exited };
}

// 서버가 정상 응답하는지 한 번 확인한다. 예전 이름의 설정과 server.env도 서버와 똑같이 읽어야 엉뚱한 포트를 보고 되돌리지 않는다.
function healthy(env: NodeJS.ProcessEnv): Promise<boolean> {
  const host = readProductEnv("HOST", env);
  return new Promise((resolve) => {
    const request = http.get({
      hostname: !host || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host,
      port: readProductEnv("PORT", env) || "4317", path: "/health", timeout: 3_000,
    }, (response) => { response.resume(); resolve(response.statusCode === 200); });
    request.on("error", () => resolve(false));
    request.on("timeout", () => { request.destroy(); resolve(false); });
  });
}

// 새 버전이 살아 있는 채로 정상 응답할 때까지 기다린다. 실패하면 이유를 돌려준다.
async function waitHealthy(exited: Promise<number>): Promise<string | null> {
  let code: number | null = null;
  void exited.then((value) => { code = value; });
  let env = process.env; try { env = serverEnv(); } catch { /* 읽을 수 없는 파일이면 서버가 이유를 남기고 스스로 끝난다. */ }
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (code !== null) return `새 버전이 바로 종료됐습니다(코드 ${code}).`;
    if (await healthy(env)) return null;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return "새 버전이 제한 시간 안에 응답하지 않았습니다.";
}

// 띄운 서버를 끝내고, 버티면 강제로 끝낸다.
async function stop(server: ChildProcess, exited: Promise<number>): Promise<void> {
  server.kill();
  const force = setTimeout(() => server.kill("SIGKILL"), 15_000);
  await exited;
  clearTimeout(force);
}

// 준비된 새 버전으로 바꿔 띄운다. 실패하면 이전 버전을 띄운다.
async function applyUpdate(pending: PendingUpdate): Promise<ReturnType<typeof start>> {
  log(`v${pending.from} → v${pending.to} 업데이트를 적용합니다.`);
  try {
    swapIn(rootDir);
  } catch (error) {
    const message = `파일을 바꾸지 못했습니다: ${error instanceof Error ? error.message : String(error)}`;
    log(message);
    writeUpdateResult(rootDir, pending, message);
    return start();
  }
  const server = start();
  const failure = await waitHealthy(server.exited);
  if (stopping) return server;
  if (failure === null) {
    finishSwap(rootDir);
    writeUpdateResult(rootDir, pending, null);
    log(`v${pending.to} 업데이트를 마쳤습니다.`);
    return server;
  }
  log(`${failure} v${pending.from}으로 되돌립니다.`);
  await stop(server.process, server.exited);
  swapBack(rootDir);
  writeUpdateResult(rootDir, pending, `${failure} 이전 버전으로 되돌렸습니다.`);
  return start();
}

async function main(): Promise<void> {
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { stopping = true; child?.kill(signal); });
  // 교체한 뒤 확인을 마치기 전에 컴퓨터가 꺼졌으면, 검증하지 못한 새 버전 대신 이전 버전으로 시작한다.
  if (hasUnfinishedSwap(rootDir)) {
    const pending = readPending(rootDir);
    swapBack(rootDir);
    if (pending) writeUpdateResult(rootDir, pending, "업데이트 도중 중단되어 이전 버전으로 되돌렸습니다.");
  }
  let server = start();
  while (true) {
    const code = await server.exited;
    const pending = code === UPDATE_EXIT_CODE && !stopping ? readPending(rootDir) : null;
    if (!pending) { process.exitCode = stopping ? 0 : code; return; }
    server = await applyUpdate(pending);
  }
}

void main();
