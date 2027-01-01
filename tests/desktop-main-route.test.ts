import { createRequire } from "node:module";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { createTemporaryCertificate } from "../src/server/services/temporary-certificate";
import { X509Certificate } from "node:crypto";

const require = createRequire(import.meta.url);
const { applyMainRoutes, pacScript, routeKey, validRoutes } = require("../electron/main-route.cjs");
const fingerprint = createTemporaryCertificate("wam.example").fingerprint;
const route = { origin: "https://wam.example", port: 4321, fingerprint };

describe("앱에서 메인으로 가는 길 바꾸기 (#334)", () => {
  it("메인 주소만 이 컴퓨터로 보내고 나머지는 그대로 둔다", () => {
    const find = vm.runInNewContext(`${pacScript(validRoutes([route]))}; FindProxyForURL`) as (url: string) => string;
    expect(find("https://wam.example/api/chats")).toBe("PROXY 127.0.0.1:4321; DIRECT");
    expect(find("wss://WAM.example/ws")).toBe("PROXY 127.0.0.1:4321; DIRECT");
    for (const url of ["https://wam.example:8443/", "http://wam.example/", "https://wam.example.evil.test/", "https://evil.test/?wam.example", "ws://127.0.0.1:1/ws/direct"]) expect(find(url)).toBe("DIRECT");
  });

  it("지문이 같은 인증서만 믿고, 길이 없어지면 원래 설정으로 돌린다", async () => {
    let verify: ((request: object, done: (result: number) => void) => void) | null = null; let proxy: { mode: string } | undefined;
    const session = { setCertificateVerifyProc: (next: typeof verify) => { verify = next; }, setProxy: async (next: { mode: string }) => { proxy = next; } };
    const judge = (hostname: string, print: string): number => { let result = 1; verify!({ hostname, certificate: { fingerprint: print } }, (value) => { result = value; }); return result; };
    await applyMainRoutes(session, [route]);
    expect(proxy!.mode).toBe("pac_script");
    expect(judge("wam.example", fingerprint)).toBe(0);
    expect(judge("wam.example", createTemporaryCertificate("wam.example").fingerprint)).toBe(-3);
    expect(judge("other.example", fingerprint)).toBe(-3);
    await applyMainRoutes(session, [{ ...route, origin: "http://wam.example" }, { ...route, port: 0 }, { ...route, fingerprint: "x" }, null]);
    expect(verify).toBeNull();
    expect(proxy).toEqual({ mode: "system" });
  });

  it("보고 있는 메인의 길이 바뀐 때만 알아챈다", () => {
    const other = { ...route, origin: "https://other.example" };
    expect(routeKey([route, other], "https://wam.example/chat")).toBe(routeKey([route], "https://wam.example/"));
    expect(routeKey([{ ...route, port: 5 }], "https://wam.example/")).not.toBe(routeKey([route], "https://wam.example/"));
    for (const [routes, url] of [[[other], "https://wam.example/"], [[route], "http://wam.example/"], [[], "https://wam.example/"], [[route], "주소 아님"]] as const) expect(routeKey(routes, url)).toBe("");
  });

  it("켤 때마다 새 인증서를 만든다", () => {
    const { cert, key } = createTemporaryCertificate("wam.example"); const parsed = new X509Certificate(cert);
    expect(parsed.checkHost("wam.example")).toBe("wam.example");
    expect(parsed.verify(parsed.publicKey)).toBe(true);
    expect(key).toContain("PRIVATE KEY");
  });
});
