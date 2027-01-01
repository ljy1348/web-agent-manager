import fs from "node:fs";
import { expect, test } from "@playwright/test";
import { drawn, startStage, swipe } from "./mirror-stage";

// 실제 사이트를 휴대폰 크기로 옮겨 그려 원본과 나란히 남긴다(#376). 바깥 사이트에 기대므로 MIRROR_SITES에 폴더를 줄 때만 돈다.
const OUT = process.env.MIRROR_SITES;
const SITES: Record<string, string> = {
  naver: "https://m.naver.com/", news: "https://n.news.naver.com/", daum: "https://m.daum.net/", wiki: "https://ko.m.wikipedia.org/wiki/%EC%84%9C%EC%9A%B8%ED%8A%B9%EB%B3%84%EC%8B%9C",
  github: "https://github.com/rrweb-io/rrweb", youtube: "https://m.youtube.com/", hn: "https://news.ycombinator.com/", mdn: "https://developer.mozilla.org/ko/docs/Web/CSS",
};
for (const [name, url] of Object.entries(SITES)) test(`실제 사이트 ${name}`, async ({ browser }) => {
  test.skip(!OUT, "MIRROR_SITES가 없습니다."); test.setTimeout(150_000);
  const stage = await startStage(75); const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 384, height: 800 }, deviceScaleFactor: 3 }); const page = await context.newPage();
  const notes: string[] = []; page.on("console", (message) => { if (/web-agent-manager:browser|Content Security/.test(message.text())) notes.push(message.text().slice(0, 300)); });
  // 그림과 글꼴을 달라고 한 것 가운데 받은 것과 받지 못한 것
  const assets = { got: 0, missed: [] as string[] }; page.on("response", (response) => {
    const name = response.url().split("/browser/asset/")[1]; if (!name) return; if (response.ok()) { assets.got += 1; return; }
    const names = [...(stage.service as any).sessions.values()][0]?.mirror?.assets?.dependencies?.names; assets.missed.push(String(names?.url?.(name) ?? name).slice(0, 200));
  });
  fs.mkdirSync(OUT!, { recursive: true }); const report: Record<string, unknown> = { url };
  const both = async (step: string): Promise<void> => {
    await page.locator(".browser-screen").screenshot({ path: `${OUT}/${name}-${step}-mirror.png` });
    fs.writeFileSync(`${OUT}/${name}-${step}-remote.png`, await stage.remote().screenshot({ type: "png" }));
  };
  const place = async (): Promise<number[]> => [await drawn(page).locator("html").evaluate((el) => el.ownerDocument.defaultView!.scrollY).catch(() => -1), await stage.remote().evaluate("scrollY")].map(Math.round);
  try {
    await stage.open(page, url, "phone"); const from = Date.now();
    await page.locator("iframe.browser-page:not(.waiting)").waitFor({ state: "attached", timeout: 40_000 }); report.firstMs = Date.now() - from;
    await page.waitForTimeout(6_000); const first = stage.received.filter((item) => item.type === "browser_mirror");
    Object.assign(report, { shown: await page.locator(".browser-screen.direct").count(), firstKb: Math.round((first[0]?.size ?? 0) / 1024), batches: first.length, totalKb: Math.round(first.reduce((sum, item) => sum + item.size, 0) / 1024) });
    report.height = [await drawn(page).locator("html").evaluate((el) => el.scrollHeight).catch(() => -1), await stage.remote().evaluate("document.documentElement.scrollHeight")];
    await both("1-top");
    await swipe(page, 1_500); await page.waitForTimeout(3_000); report.scroll1 = await place(); await both("2-down");
    await swipe(page, 2_500); await page.waitForTimeout(3_000); report.scroll2 = await place(); await both("3-more");
    await swipe(page, -700); await page.waitForTimeout(2_500); report.scroll3 = await place(); await both("4-back");
    const all = stage.received; report.frames = all.filter((item) => item.type === "browser_frame").length; report.frameKb = Math.round(all.filter((item) => item.type === "browser_frame").reduce((sum, item) => sum + item.size, 0) / 1024);
    report.shownAfter = await page.locator(".browser-screen.direct").count();
  } finally { report.notes = notes; report.assets = assets; console.log(`SITE ${name} ${JSON.stringify(report)}`); fs.writeFileSync(`${OUT}/${name}.json`, JSON.stringify(report, null, 1)); await stage.close(); await context.close(); }
  expect(report.firstMs).toBeGreaterThan(0);
});
