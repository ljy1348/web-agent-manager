import type { DeviceTest } from "../device-test";

// 휴대폰에서 시험용 채팅의 브라우저를 열어 실제 사이트를 굴리고 누르며, 화면이 바뀌기까지의 시간을 잰다. 바뀌지 않으면 실패한다.
export default async function run({ page, context, log, shot }: DeviceTest): Promise<void> {
  const site = process.env.DEVICE_TEST_SITE ?? "https://m.naver.com";
  await page.getByRole("button", { name: "브라우저", exact: true }).click({ timeout: 20_000 }); await shot("1-panel");
  const started = Date.now(); await page.getByLabel("주소").fill(site); await page.getByLabel("주소").press("Enter");
  await page.getByLabel("브라우저 화면").waitFor({ timeout: 40_000 }); log("화면이 나오기까지", Date.now() - started); await page.waitForTimeout(6_000); await shot("2-open");
  const box = (await page.locator(".browser-screen").boundingBox())!; log("화면", box);
  const cdp = await context.newCDPSession(page); const lens = await context.newPage(); await page.bringToFront();
  // 브라우저 화면을 작게 줄여 밝기만 본다. 그리는 방식이 달라도 사용자가 보는 것 그대로를 잰다.
  const look = async (): Promise<{ at: number; pixels: number[] }> => {
    const at = Date.now(); const data = (await page.screenshot({ clip: box, type: "jpeg", quality: 60, scale: "css" })).toString("base64");
    return { at, pixels: await lens.evaluate(async (value) => {
      const image = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${value}`)).blob()); const canvas = new OffscreenCanvas(48, 80); const draw = canvas.getContext("2d")!;
      draw.drawImage(image, 0, 0, 48, 80); const { data: rgba } = draw.getImageData(0, 0, 48, 80); return Array.from({ length: 48 * 80 }, (_, i) => rgba[i * 4 + 1]);
    }, data) };
  };
  // 광고나 시세처럼 스스로 바뀌는 곳이 있으므로 화면의 4분의 1 넘게 달라졌을 때만 바뀐 것으로 본다.
  const differs = (a: number[], b: number[]): boolean => a.filter((value, i) => Math.abs(value - b[i]) > 24).length > a.length / 4;
  const measure = async (name: string, act: () => Promise<unknown>): Promise<void> => {
    await page.waitForTimeout(500); const before = await look(); const begin = Date.now(); const acting = act(); let first = 0; let last = before; let settled = 0;
    while (Date.now() - begin < 8_000) {
      const now = await look(); if (!first && differs(before.pixels, now.pixels)) first = now.at - begin;
      if (differs(last.pixels, now.pixels)) { settled = now.at - begin; last = now; }
    }
    await acting; await shot(name); log(name, { "처음 바뀜(ms)": first || null, "마지막으로 크게 바뀜(ms)": settled || null });
    if (!first) throw new Error(`${name}: 화면이 바뀌지 않았습니다.`);
  };
  // 손가락으로 한 번 밀어 올리고, 다시 내린다.
  const swipe = (part: number) => () => cdp.send("Input.synthesizeScrollGesture", { x: box.x + box.width / 2, y: box.y + box.height * (part < 0 ? 0.75 : 0.25), yDistance: box.height * part, speed: 1200, gestureSourceType: "touch" });
  await measure("3-scroll-down", swipe(-0.5)); await measure("4-scroll-up", swipe(0.5)); await measure("5-scroll-down", swipe(-0.6));
  const address = await page.getByLabel("주소").inputValue();
  await measure("6-tap", () => page.touchscreen.tap(box.x + box.width / 4, box.y + box.height / 2)); log("누른 뒤 주소가 바뀜", address !== await page.getByLabel("주소").inputValue());
  await lens.close();
}
