import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type BrowserContext, type Page } from "@playwright/test";

// 실제 접속 주소로 WAM 화면을 시험하는 쪽(#371). 비밀값을 여기서 만들고 지문만 보여 준 뒤, 시험 계정이 열리기를 기다린다.
// 사용: npx tsx scripts/device-test.ts <WAM 주소> <시험 파일> [--desktop] [--wait=초]
export interface DeviceTest { page: Page; context: BrowserContext; log: (name: string, value: unknown) => void; shot: (name: string) => Promise<void> }

// 시험 하나를 돌리고 끝냄 값을 돌려준다. 시험이 끝나면 바로 나가 계정을 없앤다.
async function main(): Promise<number> {
  const [base, scenario, ...options] = process.argv.slice(2);
  if (!base || !scenario) { console.error("사용: npx tsx scripts/device-test.ts <WAM 주소> <시험 파일> [--desktop] [--wait=초]"); return 2; }
  const wait = Number(options.find((item) => item.startsWith("--wait="))?.slice(7) ?? 120);
  const output = process.env.SHOTS ?? path.resolve("artifacts"); fs.mkdirSync(output, { recursive: true });
  const log: DeviceTest["log"] = (name, value) => console.log(`[시험] ${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  const browser = await chromium.launch(process.env.DEVICE_TEST_CHANNEL ? { channel: process.env.DEVICE_TEST_CHANNEL } : {});
  // 안드로이드 휴대폰과 같은 폭, 터치, 배율로 연다.
  const context = await browser.newContext(options.includes("--desktop") ? { viewport: { width: 1440, height: 900 }, locale: "ko-KR" } : {
    viewport: { width: 384, height: 733 }, deviceScaleFactor: 2.8125, isMobile: true, hasTouch: true, locale: "ko-KR",
    userAgent: `Mozilla/5.0 (Linux; Android 16; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version().split(".")[0]}.0.0.0 Mobile Safari/537.36`,
  });
  try {
    const page = await context.newPage(); const refused = new Set<string>();
    page.on("response", (response) => { if (response.status() >= 400 && response.url().includes("/api/")) refused.add(`${response.status()} ${response.request().method()} ${new URL(response.url()).pathname}`); });
    page.on("pageerror", (error) => log("화면 오류", error.message));
    await page.goto(base, { waitUntil: "domcontentloaded" });
    const secret = crypto.randomBytes(32).toString("base64url");
    log("지문", crypto.createHash("sha256").update(secret).digest("hex"));
    // 만든 뒤 5초 안에 들어가야 하므로 그보다 자주 두드린다.
    const enter = (): Promise<boolean> => page.evaluate(async (value) => (await fetch("/api/test-access/enter", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: value }), signal: AbortSignal.timeout(10_000) })).ok, secret).catch(() => false);
    const until = Date.now() + wait * 1_000; let entered = false;
    while (!entered && Date.now() < until) { entered = await enter(); if (!entered) await new Promise((resolve) => setTimeout(resolve, 800)); }
    if (!entered) throw new Error("시험 계정이 열리지 않았습니다.");
    log("접속", "됨"); refused.clear();
    const shot = async (name: string): Promise<void> => { await page.screenshot({ path: path.join(output, `${name}.png`) }); };
    let ended = false;
    try {
      await page.reload({ waitUntil: "domcontentloaded" });
      const run = (await import(pathToFileURL(path.resolve(scenario)).href)).default as (test: DeviceTest) => Promise<void>;
      await run({ page, context, log, shot });
    } finally {
      log("거절된 요청", [...refused]); await shot("last").catch(() => undefined);
      ended = await page.evaluate(async () => { const { csrfToken } = await (await fetch("/api/auth/me")).json(); return (await fetch("/api/auth/logout", { method: "POST", headers: { "x-csrf-token": csrfToken } })).ok; }).catch(() => false);
      log("끝내기", ended ? "계정과 브라우저를 모두 지움" : "확인하지 못함");
    }
    return ended ? 0 : 1;
  } catch (error) { log("실패", error instanceof Error ? error.message : String(error)); return 1; } finally { await browser.close(); }
}
void main().then((code) => { process.exitCode = code; });
