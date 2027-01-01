import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { errorBody } from "../src/server/core/text-error";
import { openDatabase } from "../src/server/core/database";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { createOperationsRouter } from "../src/server/routes/operations-routes";
import { CliPromptAutomation } from "../src/server/services/cli-prompt-automation";
import { CliUpdateService } from "../src/server/services/cli-updates";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// 서버처럼 화면의 업데이트 단추와 자동 업데이트를 한 서비스에 연결한다. 설치 명령은 finish를 부를 때 끝나는 가짜다.
async function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-cli-updates-"));
  cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const database = openDatabase({
    rootDir: dataDir, dataDir, homeDir: dataDir, host: "127.0.0.1", port: 0, publicUrl: "",
    allowedRoots: ["/"], sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" },
  } as never);
  cleanups.push(() => database.close());
  const adapters = ["codex", "claude"].map((id) => ({
    id, displayLabel: id === "codex" ? "Codex" : "Claude",
    cliVersionCommand: { command: id, args: ["--version"] }, cliUpdateCommand: { command: id, args: ["update"] },
  })) as unknown as ProviderAdapter[];
  const installed: Record<string, string> = { codex: "1.0.0", claude: "1.0.0" };
  const runs: string[] = []; const restarts: string[] = [];
  const notices: Array<{ type: string; text: string; title?: string }> = [];
  const pending = new Map<string, (error?: Error) => void>();
  const readVersion = async (command: string): Promise<string | null> => installed[command] ?? null;
  const usage = { list: () => [], restartProviderTerminals: (provider: string) => { restarts.push(provider); return 1; } };
  const updates = new CliUpdateService(adapters, usage, readVersion, (command) => {
    runs.push(command);
    return new Promise((resolve, reject) => pending.set(command, (error) => {
      if (error) return reject(error);
      installed[command] = "2.0.0";
      resolve();
    }));
  });
  const automation = new CliPromptAutomation(database, adapters, { notify: async (_id, type, text, presentation) => { notices.push({ type, text, title: presentation?.title }); } }, updates);
  const app = express();
  app.use((request: any, _response, next) => { request.authUser = { id: null, username: "admin", role: "admin" }; next(); });
  app.use(createOperationsRouter(database, {} as never, usage as never, {} as never, {} as never, {} as never, adapters, {} as never, readVersion, updates));
  app.use((error: any, _request: express.Request, response: express.Response, _next: express.NextFunction) => { response.status(error.statusCode ?? 400).json(errorBody(error)); });
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    automation, runs, restarts, notices,
    press: (provider: string) => fetch(`${url}/providers/${provider}/update`, { method: "POST" }),
    runtime: async () => (await fetch(`${url}/runtime`)).json(),
    started: (provider: string) => vi.waitFor(() => expect(pending.has(provider)).toBe(true)),
    finish: (provider: string, error?: Error) => { const done = pending.get(provider)!; pending.delete(provider); done(error); },
  };
}

describe("수동·자동 CLI 업데이트를 하나로 (#385)", () => {
  it("자동 업데이트 중에 단추를 누르면 같은 공급자는 다시 실행하지 않고, 다른 공급자는 막지 않는다", async () => {
    const { automation, press, runs, started, finish } = await setup();
    expect(automation.requestUpdate("codex")).toBe(true);
    const refused = await press("codex");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "이 공급자의 CLI 업데이트가 이미 진행 중입니다." });
    const claude = press("claude");
    await started("claude"); finish("claude");
    expect((await claude).status).toBe(200);
    await started("codex");
    expect([...runs].sort()).toEqual(["claude", "codex"]);
    finish("codex");
  });

  it("단추로 업데이트하는 중에는 자동 업데이트를 시작하지 않고, 끝나면 다시 할 수 있다", async () => {
    const { automation, press, runs, started, finish } = await setup();
    const manual = press("codex");
    await started("codex");
    expect(automation.requestUpdate("codex")).toBe(false);
    finish("codex");
    expect((await manual).status).toBe(200);
    expect(runs).toEqual(["codex"]);
    // 건너뛴 것은 시도로 세지 않아 한 시간을 기다리지 않는다.
    expect(automation.requestUpdate("codex")).toBe(true);
    await started("codex"); finish("codex");
  });

  it("자동 업데이트 뒤에도 새 버전을 보이고 조회 터미널을 다시 띄우며, 알림에 제목을 넣는다", async () => {
    const { automation, runtime, restarts, notices, started, finish } = await setup();
    expect(await runtime()).toMatchObject({ codex: "1.0.0" });
    automation.requestUpdate("codex");
    await started("codex"); finish("codex");
    await vi.waitFor(() => expect(notices).toHaveLength(1));
    expect(await runtime()).toMatchObject({ codex: "2.0.0", claude: "1.0.0" });
    expect(restarts).toEqual(["codex"]);
    expect(notices[0]).toMatchObject({ type: "cli_auto_update", title: "CLI 업데이트 완료" });
  });

  it("실패하면 두 길 모두 출력의 마지막 두 줄을 이유로 보이고, 버전과 조회 터미널은 그대로 두며 잠금을 푼다", async () => {
    const { automation, press, runtime, restarts, notices, started, finish } = await setup();
    const failure = new Error(`Command failed: codex update\n${"진행 상황 ".repeat(60)}\n설치 방법을 찾지 못했습니다.\n다시 설치해 주세요.\n`);
    const text = "Codex CLI 업데이트에 실패했습니다: 설치 방법을 찾지 못했습니다. 다시 설치해 주세요.";
    automation.requestUpdate("codex");
    await started("codex"); finish("codex", failure);
    await vi.waitFor(() => expect(notices).toEqual([{ type: "cli_auto_update_failed", text, title: "CLI 업데이트 실패" }]));
    const manual = press("codex");
    await started("codex"); finish("codex", failure);
    const response = await manual;
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: text });
    expect(restarts).toEqual([]);
    expect(await runtime()).toMatchObject({ codex: "1.0.0" });
  });
});
