import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { _android, chromium, type AndroidDevice, type BrowserContext, type Page } from "@playwright/test";

// 실제 접속 주소로 WAM 화면을 시험하는 쪽(#371). 비밀값을 여기서 만들고 지문만 보여 준 뒤, 시험 계정이 열리기를 기다린다.
// 사용: npx tsx scripts/device-test.ts <WAM 주소> <시험 파일> [--desktop | --android | --android-app] [--wait=초]
// --android는 연결된 안드로이드 기기의 크롬으로, --android-app은 그 기기에 깔린 WAM 앱의 화면으로 들어간다. 기기는 ANDROID_SERIAL로 고른다.
export interface DeviceTest { page: Page; context: BrowserContext; device?: AndroidDevice; log: (name: string, value: unknown) => void; shot: (name: string) => Promise<void> }

interface Opened { page: Page; context: BrowserContext; device?: AndroidDevice; close: () => Promise<void> }

// 이 컴퓨터의 크로미움을 휴대폰이나 PC 크기로 연다.
async function openChromium(desktop: boolean): Promise<Opened> {
  const channel = process.env.DEVICE_TEST_CHANNEL ? { channel: process.env.DEVICE_TEST_CHANNEL } : {};
  // 화면마다 바꾼 식별 문구는 화면을 떠날 때 보내는 기록(sendBeacon)에 쓰이지 않는다. 서버가 다른 기기로 보고 끊지 않게 브라우저 전체에 같은 문구를 준다.
  const probe = await chromium.launch(channel); const major = probe.version().split(".")[0]; await probe.close();
  const userAgent = `Mozilla/5.0 (${desktop ? "X11; Linux x86_64" : "Linux; Android 16; K"}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 ${desktop ? "" : "Mobile "}Safari/537.36`;
  const browser = await chromium.launch({ ...channel, args: [`--user-agent=${userAgent}`] });
  // 안드로이드 휴대폰과 같은 폭, 터치, 배율로 연다.
  const context = await browser.newContext(desktop ? { viewport: { width: 1440, height: 900 }, locale: "ko-KR", userAgent } : {
    viewport: { width: 384, height: 733 }, deviceScaleFactor: 2.8125, isMobile: true, hasTouch: true, locale: "ko-KR",
    userAgent,
  });
  return { context, page: await context.newPage(), close: () => browser.close() };
}

// 연결된 안드로이드 기기의 크롬이나 WAM 앱을 연다. 앱에는 서버 주소를 앱의 설정으로 미리 넣어 둔다.
async function openAndroid(base: string, app: boolean): Promise<Opened> {
  const serial = process.env.ANDROID_SERIAL; const device = (await _android.devices()).find((item) => !serial || item.serial() === serial);
  if (!device) throw new Error("연결된 안드로이드 기기가 없습니다.");
  if (!app) { const context = await device.launchBrowser(); const [page = await context.newPage(), ...others] = context.pages(); for (const other of others) await other.close(); return { context, page, device, close: async () => { await context.close(); await device.close(); } }; }
  // 앱이 뒤에 있으면 화면이 멈춰 있어 답하지 않는다.
  await device.shell("am start -W -n com.webagentmanager.android/.MainActivity");
  try {
    const view = await device.webView({ pkg: "com.webagentmanager.android" }, { timeout: 30_000 }); const page = await view.page();
    await page.waitForURL((url) => url.origin === new URL(base).origin, { timeout: 30_000 });
    return { context: page.context(), page, device, close: () => device.close() };
  } catch (error) { await device.close(); throw error; }
}

// 시험 하나를 돌리고 끝냄 값을 돌려준다. 시험이 끝나면 바로 나가 계정을 없앤다.
async function main(): Promise<number> {
  const [base, scenario, ...options] = process.argv.slice(2);
  if (!base || !scenario) { console.error("사용: npx tsx scripts/device-test.ts <WAM 주소> <시험 파일> [--desktop | --android | --android-app] [--wait=초]"); return 2; }
  const wait = Number(options.find((item) => item.startsWith("--wait="))?.slice(7) ?? 120);
  const output = process.env.SHOTS ?? path.resolve("artifacts"); fs.mkdirSync(output, { recursive: true });
  const log: DeviceTest["log"] = (name, value) => console.log(`[시험] ${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  const { context, page, device, close } = await (options.some((item) => item.startsWith("--android")) ? openAndroid(base, options.includes("--android-app")) : openChromium(options.includes("--desktop")));
  try {
    const refused = new Set<string>();
    page.on("response", (response) => { if (response.status() >= 400 && response.url().includes("/api/")) refused.add(`${response.status()} ${response.request().method()} ${new URL(response.url()).pathname}`); });
    page.on("pageerror", (error) => log("화면 오류", error.message));
    if (!options.includes("--android-app")) await page.goto(base, { waitUntil: "domcontentloaded" });
    // 앞단의 로그인 화면이나 다른 사이트로 넘어갔으면 접속 값을 보내지 않는다.
    const { origin } = new URL(base); const reply = await page.evaluate(async () => { const health = await fetch("/health", { redirect: "error" }); return { ok: health.ok, body: await health.json() }; }).catch(() => null);
    if (new URL(page.url()).origin !== origin || !reply?.ok || reply.body?.ok !== true) throw new Error("그 주소에서 WAM이 열리지 않았습니다.");
    const secret = crypto.randomBytes(32).toString("base64url");
    log("지문", crypto.createHash("sha256").update(secret).digest("hex"));
    // 만든 뒤 5초 안에 들어가야 하므로 그보다 자주 두드린다.
    const enter = (): Promise<boolean> => page.evaluate(async ({ value, url }) => (await fetch(url, { redirect: "error", method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: value }), signal: AbortSignal.timeout(10_000) })).ok, { value: secret, url: `${origin}/api/test-access/enter` }).catch(() => false);
    const until = Date.now() + wait * 1_000; let entered = false;
    while (!entered && Date.now() < until) { entered = await enter(); if (!entered) await new Promise((resolve) => setTimeout(resolve, 800)); }
    if (!entered) throw new Error("시험 계정이 열리지 않았습니다.");
    log("접속", "됨"); refused.clear();
    const shot = async (name: string): Promise<void> => { const file = path.join(output, `${name}.png`); await (device ? device.screenshot({ path: file }) : page.screenshot({ path: file })); };
    let ended = false;
    try {
      // 뒤에 있는 탭은 느리게 돌아 잰 값이 틀린다.
      await page.bringToFront(); if (await page.evaluate("document.visibilityState") !== "visible") throw new Error("시험하는 탭이 화면에 보이지 않습니다.");
      await page.reload({ waitUntil: "domcontentloaded" });
      const run = (await import(pathToFileURL(path.resolve(scenario)).href)).default as (test: DeviceTest) => Promise<void>;
      await run({ page, context, device, log, shot });
    } finally {
      log("거절된 요청", [...refused]); await shot("last").catch(() => undefined);
      ended = await page.evaluate(async () => { const { csrfToken } = await (await fetch("/api/auth/me")).json(); return (await fetch("/api/auth/logout", { method: "POST", headers: { "x-csrf-token": csrfToken } })).ok; }).catch(() => false);
      log("끝내기", ended ? "계정과 브라우저를 모두 지움" : "확인하지 못함");
    }
    return ended ? 0 : 1;
  } catch (error) { log("실패", error instanceof Error ? error.message : String(error)); return 1; } finally { await close(); }
}
void main().then((code) => { process.exitCode = code; });
