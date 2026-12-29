import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { CredentialVault } from "../src/server/services/credential-vault";
import { MainHeartbeat } from "../src/server/services/main-heartbeat";
import { createSecureWebhookTransport, defaultPinnedDispatch } from "../src/server/services/webhook";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const SECRET = "https://monitor.example/ping/very-secret-token";

// 실제 HTTP로 신호를 받는 감시 서비스. 주소 검사는 그대로 거치고 마지막 접속만 이 컴퓨터로 돌린다.
async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-beat-")); const dataDir = path.join(root, "data"); fs.mkdirSync(dataDir);
  const database = openDatabase({ rootDir: root, homeDir: root, dataDir, host: "127.0.0.1", port: 0, publicUrl: "http://127.0.0.1", allowedRoots: [root], sessionTtlHours: 1 } as unknown as AppConfig);
  const seen: string[] = []; const reply = { status: 200, body: "OK" };
  const server = http.createServer((request, response) => { seen.push(`${request.method} ${request.url} ${request.headers["user-agent"]}`); response.writeHead(reply.status).end(reply.body); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const transport = createSecureWebhookTransport(async (host) => [{ address: host === "inside.example" ? "10.0.0.5" : "93.184.216.34", family: 4 }],
    (input) => defaultPinnedDispatch({ ...input, url: input.url.replace(/^https:\/\/[^/]+/, `http://monitor.example:${port}`) }, { address: "127.0.0.1", family: 4 }));
  const vault = new CredentialVault(database, dataDir); const create = (): MainHeartbeat => { const item = new MainHeartbeat(database, vault, transport); cleanups.push(() => item.stop()); return item; };
  cleanups.push(() => { server.closeAllConnections(); server.close(); database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { database, seen, reply, create, dataDir };
}

describe("메인이 꺼졌을 때 외부에서 알리기 (#274)", () => {
  it("받아들여진 주소만 암호화해 저장하고, 다시 켜면 이어서 신호를 보낸다", async () => {
    const { database, seen, create } = await setup(); const beat = create();
    expect(beat.status()).toEqual({ configured: false, host: null, lastSuccessAt: null, error: null });
    const status = await beat.configure(` ${SECRET} `);
    expect(status).toMatchObject({ configured: true, host: "monitor.example", error: null });
    expect(seen).toEqual(["GET /ping/very-secret-token web-agent-manager-heartbeat/1"]);
    const stored = ["heartbeat_settings", "credential_vault_entries", "credential_vault_leases"].map((table) => JSON.stringify(database.prepare(`SELECT * FROM ${table}`).all())).join();
    expect(stored + JSON.stringify(status)).not.toContain("very-secret");
    beat.stop();
    const again = create(); await again.start(); await again.beat();
    expect(seen).toHaveLength(3);
    // 매분 보내도 비밀 사용 기록은 켤 때 한 번만 남는다.
    expect(database.prepare("SELECT count(*) AS n FROM credential_vault_leases").get()).toEqual({ n: 1 });
    expect(again.remove()).toMatchObject({ configured: false });
    await again.beat();
    expect(seen).toHaveLength(3);
    expect(database.prepare("SELECT count(*) AS n FROM credential_vault_entries").get()).toEqual({ n: 0 });
  });

  it("없는 주소에 200으로 답하는 서비스, 거절, 내부 주소를 구분하고 저장하지 않는다", async () => {
    const { reply, create, seen } = await setup(); const beat = create();
    reply.body = "OK (not found)";
    await expect(beat.configure(SECRET)).rejects.toThrow("감시 서비스에 없는 주소입니다");
    reply.status = 404; await expect(beat.configure(SECRET)).rejects.toThrow("거절했습니다");
    reply.status = 302; await expect(beat.configure(SECRET)).rejects.toThrow("연결하지 못했습니다");
    const before = seen.length;
    await expect(beat.configure("https://inside.example/x")).rejects.toThrow("공개된 주소만");
    await expect(beat.configure("https://127.0.0.1/x")).rejects.toThrow("공개된 주소만");
    for (const bad of ["http://monitor.example/x", "monitor.example", "", null]) await expect(beat.configure(bad)).rejects.toThrow("https로 시작하는");
    expect(seen).toHaveLength(before);
    expect(beat.status().configured).toBe(false);
  });

  it("새 주소를 확인하는 사이 연결을 끊거나 다시 바꾸면 앞선 저장이 되살아나지 않는다", async () => {
    const { create, database } = await setup(); const beat = create(); await beat.configure(SECRET);
    const late = beat.configure(`${SECRET}-2`);
    beat.remove();
    await expect(late).rejects.toThrow("저장하지 않았습니다");
    expect(beat.status().configured).toBe(false);
    const [first, second] = [beat.configure(`${SECRET}-3`), beat.configure(`${SECRET}-4`)];
    await expect(first).rejects.toThrow("저장하지 않았습니다");
    expect(await second).toMatchObject({ configured: true });
    expect(database.prepare("SELECT count(*) AS n FROM credential_vault_entries").get()).toEqual({ n: 1 });
  });

  it("새 주소를 확인하는 사이 옛 주소로 보낸 신호의 결과는 새 설정에 적지 않는다", async () => {
    const { database, dataDir } = await setup(); const answers: Array<{ url: string; done: (error?: Error) => void }> = [];
    const beat = new MainHeartbeat(database, new CredentialVault(database, dataDir), { send: ({ url }: { url: string }) => new Promise((resolve, reject) => { answers.push({ url, done: (error) => error ? reject(error) : resolve({ status: 200, text: "OK" }) }); }) } as never);
    cleanups.push(() => beat.stop());
    const first = beat.configure(SECRET); answers[0].done(); await first;
    const next = beat.configure(`${SECRET}-2`); const old = beat.beat();
    expect(answers.map(({ url }) => url)).toEqual([SECRET, `${SECRET}-2`, SECRET]);
    answers[1].done(); await next; answers[2].done(new Error("http_status_500")); await old;
    expect(beat.status()).toMatchObject({ configured: true, error: null });
  });

  it("나중에 실패하면 이유를 알리고, 나아지면 지운다", async () => {
    const { reply, create } = await setup(); const beat = create(); await beat.configure(SECRET);
    const { lastSuccessAt } = beat.status();
    reply.status = 503; await beat.beat();
    expect(beat.status()).toMatchObject({ configured: true, lastSuccessAt, error: { text: "감시 서비스에 문제가 있습니다. 잠시 뒤 다시 시도합니다." } });
    reply.status = 200; await beat.beat();
    expect(beat.status().error).toBeNull();
  });
});
