import type { DeviceTest } from "../device-test";

// 한 번 굴린 뒤 받은 자료와 화면이 바뀐 때를 함께 적어, 늦은 것이 서버의 브라우저인지 회선인지 화면 그리기인지 가른다.
export default async function run({ page, context, log, shot }: DeviceTest): Promise<void> {
  const site = process.env.DEVICE_TEST_SITE ?? "https://m.naver.com";
  // 함수로 주면 tsx가 넣는 도우미가 페이지에 없어 실패하므로 글로 준다.
  await page.addInitScript({ content: `{
    const got = globalThis.__got = []; const add = (via, data) => got.push([Math.round(performance.timeOrigin + performance.now()), via, typeof data === "string" ? data.length : data?.byteLength ?? data?.size ?? 0, typeof data === "string" ? data.slice(0, 110) : ""]);
    const Socket = WebSocket; globalThis.WebSocket = class extends Socket { constructor(...args) { super(...args); this.addEventListener("message", (event) => add("ws", event.data)); } send(data) { add("보냄 ws", data); super.send(data); } };
    const Peer = RTCPeerConnection; globalThis.RTCPeerConnection = class extends Peer { constructor(...args) { super(...args); this.addEventListener("datachannel", ({ channel }) => channel.addEventListener("message", (event) => add("rtc " + channel.label, event.data))); } };
    const push = RTCDataChannel.prototype.send; RTCDataChannel.prototype.send = function (data) { add("보냄 rtc", data); return push.call(this, data); };
  }` });
  await page.reload({ waitUntil: "domcontentloaded" });
  const trips: number[] = []; for (let turn = 0; turn < 8; turn += 1) trips.push(await page.evaluate(async () => { const at = performance.now(); await fetch("/health", { cache: "no-store" }); return Math.round(performance.now() - at); }));
  log("왕복(ms)", trips);
  await page.getByRole("button", { name: "브라우저", exact: true }).click({ timeout: 20_000 });
  await page.getByLabel("주소").fill(site); await page.getByLabel("주소").press("Enter"); await page.getByLabel("브라우저 화면").waitFor({ timeout: 40_000 }); await page.waitForTimeout(8_000);
  const box = (await page.locator(".browser-screen").boundingBox())!; const cdp = await context.newCDPSession(page);
  for (const [turn, part] of [-0.5, 0.5, -0.6].entries()) {
    await page.waitForTimeout(1_500); await page.evaluate(() => { (globalThis as any).__got.length = 0; }); const begin = Date.now(); log(`${turn + 1}번째 시작`, new Date(begin).toISOString().slice(11, 23)); const looks: Array<[number, number, Buffer]> = [];
    const acting = cdp.send("Input.synthesizeScrollGesture", { x: box.x + box.width / 2, y: box.y + box.height * (part < 0 ? 0.75 : 0.25), yDistance: box.height * part, speed: 1200, gestureSourceType: "touch" });
    while (Date.now() - begin < 4_000) { const at = Date.now(); const image = await page.screenshot({ clip: box, type: "jpeg", quality: 50, scale: "css" }); looks.push([at - begin, Date.now() - at, image]); }
    await acting; const got = await page.evaluate(() => (globalThis as any).__got) as Array<[number, string, number, string]>;
    log(`${turn + 1}번째 받은 것`, got.map(([at, via, size, head]) => `${at - begin} ${via} ${size} ${head.replace(/"/g, "'")}`).slice(0, 90)); log(`${turn + 1}번째 찍은 때`, looks.map(([at, took]) => `${at}+${took}`).join(" "));
    // 화면을 2열 필름처럼 모아 눈으로 본다.
    const film = await context.newPage(); await film.setViewportSize({ width: 1500, height: 900 });
    const kept = looks.filter((_, index) => index % Math.max(1, Math.ceil(looks.length / 14)) === 0);
    await film.setContent(`<body style="margin:0;display:flex;flex-wrap:wrap;font:14px sans-serif">${kept.map(([at, , image]) => `<figure style="margin:2px;width:208px">${at}ms<img width=208 src="data:image/jpeg;base64,${image.toString("base64")}"></figure>`).join("")}`);
    await film.screenshot({ path: `${process.env.SHOTS ?? "artifacts"}/film-${turn + 1}.png`, fullPage: true }); await film.close(); await page.bringToFront();
  }
  await shot("end");
}
