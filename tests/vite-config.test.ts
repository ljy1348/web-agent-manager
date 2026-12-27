import { describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "vite";
import { parseAllowedHosts, VITE_POLLING_INTERVAL_MS } from "../vite.config";

describe("Vite 추가 허용 호스트", () => {
  it("로그인 없이 화면 코드만 내주고 설정·데이터·서버 코드는 주소로 읽지 못하게 한다", async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-vite-"));
    const vite = await createServer({ server: { middlewareMode: true, ws: false }, appType: "spa", cacheDir, optimizeDeps: { noDiscovery: true, include: [] }, logLevel: "silent" });
    const server = http.createServer(vite.middlewares);
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const status = async (file: string, query = "") => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${file}${query}`)).status;
      const root = `/${process.cwd().replaceAll("\\", "/").replace(/^\//, "")}`; // 윈도우에서는 /D:/… 모양이 된다.
      for (const file of ["package.json", "src/server/index.ts", "docs/security-model.md"]) {
        for (const query of ["", "?raw", "?url", "?import&raw"]) expect(await status(`/@fs${root}/${file}`, query), `${file}${query}`).toBe(403);
      }
      expect(await status("/main.tsx")).toBe(200);
      expect(await status(`/@fs${root}/src/shared/providers.ts`)).toBe(200);
    } finally {
      server.close(); await vite.close(); fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("쉼표 목록의 공백과 중복을 제거한다", () => {
    expect(parseAllowedHosts("dev.example.com, .example.net,dev.example.com"))
      .toEqual(["dev.example.com", ".example.net"]);
  });

  it("설정이 없으면 호스트를 추가하지 않는다", () => {
    expect(parseAllowedHosts(undefined)).toEqual([]);
  });

  it("Docker 개발 HMR 폴링을 1초 간격으로 제한한다", () => {
    expect(VITE_POLLING_INTERVAL_MS).toBe(1_000);
  });
});
