import type { DeviceTest } from "../device-test";

// 휴대폰에서 시험용 채팅의 브라우저를 열어 실제 사이트를 굴리고 누르고 글자를 쓰며, 화면이 바뀌기까지의 시간을 잰다.
export default async function run({ page, log, shot }: DeviceTest): Promise<void> {
  const site = process.env.DEVICE_TEST_SITE ?? "https://m.naver.com";
  await page.getByRole("button", { name: "브라우저", exact: true }).click({ timeout: 20_000 }); await shot("1-panel");
  const started = Date.now(); await page.getByLabel("주소").fill(site); await page.getByLabel("주소").press("Enter");
  await page.locator(".browser-screen").waitFor({ timeout: 40_000 }); await page.waitForTimeout(6_000); log("열기까지", Date.now() - started); await shot("2-open");
  const box = (await page.locator(".browser-screen").boundingBox())!; log("화면", box);
  const cdp = await page.context().newCDPSession(page);
  // 손가락으로 한 번 밀어 올린다.
  await cdp.send("Input.synthesizeScrollGesture", { x: box.x + box.width / 2, y: box.y + box.height * 0.7, yDistance: -box.height * 0.5, speed: 1200, gestureSourceType: "touch" }); await shot("3-scroll-now");
  await page.waitForTimeout(2_000); await shot("4-scroll-later");
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2); await page.waitForTimeout(4_000); await shot("5-tap");
}
