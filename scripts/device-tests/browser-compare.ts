import { chromium } from "@playwright/test";
import type { DeviceTest } from "../device-test";

const SITES: Record<string, string> = { naver: "https://m.naver.com", wiki: "https://ko.m.wikipedia.org/wiki/%EB%8C%80%ED%95%9C%EB%AF%BC%EA%B5%AD", youtube: "https://m.youtube.com", news: "https://n.news.naver.com" };
const option = (name: string): string | undefined => process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3);

// 사이트와 조건을 바꿔 가며 같은 손짓을 되풀이해, 손을 댄 뒤 화면이 처음 움직이기까지와 가장 오래 멈춘 시간을 비교한다.
// --sites=naver,wiki  --no-direct(직접 연결 끔)  --plain(촘촘하지 않은 화면)
export default async function run({ page, context, device, log, shot }: DeviceTest): Promise<void> {
  const sites = (option("sites") ?? "naver,wiki").split(","); const plain = process.argv.includes("--plain"); const relayed = process.argv.includes("--no-direct");
  // 함수로 주면 tsx가 넣는 도우미가 페이지에 없어 실패하므로 글로 준다.
  await page.addInitScript({ content: `{
    ${plain ? "Object.defineProperty(window, 'devicePixelRatio', { get: () => 1 });" : ""} ${relayed ? "delete globalThis.RTCPeerConnection;" : ""}
    const got = globalThis.__got = []; const add = (via, data) => { const text = typeof data === "string" ? data.slice(0, 40) : ""; got.push([performance.timeOrigin + performance.now(), via, typeof data === "string" ? data.length : data?.byteLength ?? data?.size ?? 0, text]); };
    const Socket = WebSocket; globalThis.WebSocket = class extends Socket { constructor(...args) { super(...args); this.addEventListener("message", (event) => add("ws", event.data)); } };
    if (globalThis.RTCPeerConnection) { const Peer = RTCPeerConnection; globalThis.RTCPeerConnection = class extends Peer { constructor(...args) { super(...args); this.addEventListener("datachannel", ({ channel }) => channel.addEventListener("message", (event) => add("rtc", event.data))); } }; }
  }` });
  await page.reload({ waitUntil: "domcontentloaded" }); await page.getByRole("button", { name: "브라우저", exact: true }).click({ timeout: 20_000 });
  const cdp = await context.newCDPSession(page); 
  // 그림 비교는 따로 연 브라우저에서 한다. 같은 브라우저에 탭을 더 열면 휴대폰에서는 시험 탭이 뒤로 가 멈춘다.
  const helper = await chromium.launch(); const lens = await helper.newPage();
  // 기기마다 화면 크기가 달라 손가락 자리를 비율로 정한다.
  const [width, height] = device ? /(\d+)x(\d+)\s*$/.exec(String(await device.shell("wm size")).trim())!.slice(1).map(Number) : [0, 0];
  const touch = device && { x: Math.round(width / 2), low: Math.round(height * 0.75), high: Math.round(height * 0.42) };
  try {
  // 두 그림에서 밝기가 달라진 비율(천분율)
  const changed = (images: Buffer[]): Promise<number[]> => lens.evaluate(`(async (list) => { const all = []; for (const text of list) { const image = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + text)).blob()); const canvas = new OffscreenCanvas(48, 80); const draw = canvas.getContext("2d"); draw.drawImage(image, 0, 0, 48, 80); all.push(draw.getImageData(0, 0, 48, 80).data); } return all.map((now, at) => { if (!at) return 0; let count = 0; for (let i = 1; i < now.length; i += 4) if (Math.abs(now[i] - all[at - 1][i]) > 16) count += 1; return Math.round(count * 1000 / (now.length / 4)); }); })(${JSON.stringify(images.map((image) => image.toString("base64")))})`) as Promise<number[]>;
  for (const name of sites) {
    const started = Date.now(); await page.getByLabel("주소").fill(SITES[name] ?? name); await page.getByLabel("주소").press("Enter"); await page.getByLabel("브라우저 화면").waitFor({ timeout: 40_000 });
    const opened = Date.now() - started; await page.waitForTimeout(6_000); const box = (await page.locator(".browser-screen").boundingBox())!; await shot(`${name}-open`);
    const rows: Array<Record<string, number | null>> = [];
    for (const part of [-0.5, -0.5, 0.5, -0.5]) {
      await page.waitForTimeout(700); await page.evaluate("globalThis.__got.length = 0"); const begin = Date.now(); const at: number[] = []; const images: Buffer[] = [];
      // 안드로이드에서는 만든 손짓의 입력 종류가 비어 마우스로 다뤄진다. 기기에 실제 터치를 넣는다.
      const acting: Promise<unknown> = device ? device.shell(`input touchscreen swipe ${touch!.x} ${part < 0 ? `${touch!.low} ${touch!.x} ${touch!.high}` : `${touch!.high} ${touch!.x} ${touch!.low}`} 300`) : cdp.send("Input.synthesizeScrollGesture", { x: box.x + box.width / 2, y: box.y + box.height * (part < 0 ? 0.8 : 0.2), yDistance: box.height * part, speed: 1200, gestureSourceType: "touch" });
      while (Date.now() - begin < 2_500) { at.push(Date.now() - begin); images.push(await page.screenshot({ clip: box, type: "jpeg", quality: 50, scale: "css" })); }
      await acting; const got = await page.evaluate("globalThis.__got") as Array<[number, string, number, string]>; const moves = (await changed(images)).flatMap((amount, index) => amount > 60 ? [at[index]] : []);
      // 처음 움직인 뒤 마지막으로 움직일 때까지, 그림이 그대로였던 가장 긴 시간
      const stuck = moves.slice(1).reduce((most, time, index) => Math.max(most, time - moves[index]), 0); const big = got.filter(([, , size]) => size > 5_000);
      rows.push({ "처음": moves[0] ?? null, "멈춤": moves.length ? stuck : null, "끝": moves.at(-1) ?? null, "장면": big.length, "KB": Math.round(big.reduce((sum, [, , size]) => sum + size, 0) / 1_024) });
    }
    await shot(`${name}-end`); const via = await page.evaluate("[...new Set(globalThis.__got.filter((item) => item[2] > 5000).map((item) => item[1]))].join()");
    log(`${name}${relayed ? " 직접연결 끔" : ""}${plain ? " 촘촘하지 않음" : ""}`, { 여는데: opened, 길: via, 스크롤: rows.map((row) => Object.values(row).join("/")).join("  ") });
  }
  } finally { await helper.close(); }
}
