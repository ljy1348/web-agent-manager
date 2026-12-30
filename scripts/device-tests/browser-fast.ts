import type { DeviceTest } from "../device-test";

const option = (name: string): string | undefined => process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3);

// 실제 접속 주소에서 `빠른 화면`을 켜고, 글이 나오기까지와 보이는 그림이 모두 뜨기까지, 굴린 뒤 새 그림이 뜨기까지를 잰다.
// --sites=주소,주소
export default async function run({ page, context, log, shot }: DeviceTest): Promise<void> {
  const sites = (option("sites") ?? "https://www.naver.com,https://news.naver.com").split(",");
  await page.addInitScript({ content: "try { if (window === top) localStorage.setItem('wam-browser-fast', '1'); } catch { /* 틀 안 */ }" });
  await page.reload({ waitUntil: "domcontentloaded" }); await page.getByRole("button", { name: "브라우저", exact: true }).click({ timeout: 20_000 });
  const assets: number[] = []; const begun = new Map<unknown, number>();
  page.on("request", (request) => { if (request.url().includes("/browser/asset/")) begun.set(request, Date.now()); });
  page.on("requestfinished", (request) => { const at = begun.get(request); if (at) assets.push(Date.now() - at); });
  // 화면 안에 보이는 그림과 그 가운데 다 뜬 것, 글의 양
  const look = () => page.evaluate(`(() => { const found = [...document.querySelectorAll(".browser-screen iframe")].filter((one) => !one.classList.contains("waiting")).at(-1); const doc = found?.contentDocument; if (!doc?.body) return [0, 0, 0];
    const tall = found.contentWindow.innerHeight; const seen = [...doc.images].filter((one) => { const box = one.getBoundingClientRect(); return box.width > 8 && box.height > 8 && box.bottom > 0 && box.top < tall; });
    return [seen.length, seen.filter((one) => one.complete && one.naturalWidth).length, doc.body.innerText.length]; })()`) as Promise<[number, number, number]>;
  const until = async (limit: number): Promise<Record<string, unknown>> => {
    const from = Date.now(); let text = 0; let done = 0; let last: [number, number, number] = [0, 0, 0];
    while (Date.now() - from < limit) { last = await look(); const now = Date.now() - from; if (!text && last[2] > 200) text = now; if (last[2] > 200 && last[0] === last[1]) { done ||= now; if (now - done > 1_200) break; } else done = 0; await page.waitForTimeout(80); }
    return { 글: text || null, 그림모두: done || null, 보이는그림: last[0], 뜬그림: last[1] };
  };
  const cdp = await context.newCDPSession(page); const middle = (list: number[], part: number): number => list.sort((a, b) => a - b)[Math.floor((list.length - 1) * part)] ?? 0;
  for (const [index, site] of sites.entries()) {
    assets.length = 0; await page.getByLabel("주소", { exact: true }).fill(site); await page.getByLabel("주소", { exact: true }).press("Enter"); const opened = await until(18_000); await shot(`fast-${index}-open`);
    const box = (await page.locator(".browser-screen").boundingBox())!; const rolled: unknown[] = [];
    for (let time = 0; time < 2; time += 1) { await cdp.send("Input.synthesizeScrollGesture", { x: box.x + box.width / 2, y: box.y + box.height * 0.8, yDistance: -box.height * 0.7, speed: 2_500, gestureSourceType: "touch" }); rolled.push((await until(6_000))["그림모두"]); }
    await shot(`fast-${index}-end`); log(new URL(site).host, { 열기: opened, "굴린 뒤 그림": rolled, "그림 요청": assets.length, "중간/90%/최대": [middle(assets, 0.5), middle(assets, 0.9), middle(assets, 1)] });
  }
}
