import { expect, test } from "@playwright/test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { startStage } from "./mirror-stage";

// 손가락을 따라 움직이는 화면이 얼마나 늦는지 잰다. 페이지의 줄마다 자리를 흑백 무늬로 새겨 두고, 폰 화면에 실제로 그려진 그림에서 읽는다.
const ROW = 12; const BITS = 9;
const HTML = `<!doctype html><meta name=viewport content="width=device-width"><style>body{margin:0}canvas{display:block}</style><script>
for(let part=0;part<8;part++){const c=document.createElement('canvas');c.width=390;c.height=${ROW}*64;c.style.width='100%';c.style.height='${ROW * 64}px';document.documentElement.append(c);const g=c.getContext('2d');
for(let i=0;i<64;i++){const n=part*64+i;for(let b=0;b<=${BITS};b++){g.fillStyle=(b===0?n&1:n>>(b-1)&1)?'#fff':'#000';g.fillRect(b*39,i*${ROW},39,${ROW})}}}</script>`;
let site: http.Server; let address = "";
test.beforeAll(async () => { site = http.createServer((_request, response) => { response.setHeader("content-type", "text/html; charset=utf-8"); response.end(HTML); }); await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve)); address = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`; });
test.afterAll(() => { site.close(); });

// 폰 화면에서 프레임마다 그려진 그림의 자리를 읽어 적는다.
const watch = `(()=>{const seen=window.seen=[];const small=document.createElement('canvas');const read=()=>{const c=document.querySelector('.browser-frame canvas');if(c&&c.width>10){const k=c.width/390,h=48;small.width=${BITS + 1};small.height=h;const g=small.getContext('2d',{willReadFrequently:true});g.imageSmoothingEnabled=false;
for(let b=0;b<=${BITS};b++)g.drawImage(c,(b*39+19)*k,c.height/2,1,h*k,b,0,1,h);const d=g.getImageData(0,0,${BITS + 1},h).data;const on=(b,y)=>d[(y*${BITS + 1}+b)*4]>127?1:0;
let edge=1;while(edge<h&&on(0,edge)===on(0,edge-1))edge++;const y=edge+${ROW / 2};let n=0;for(let b=1;b<=${BITS};b++)n|=on(b,y)<<(b-1);if(y<h&&(n&1)===on(0,y))seen.push([Date.now(),n*${ROW}-edge])}requestAnimationFrame(read)};read()})()`;

for (const delay of [0, 12, 60]) test(`손가락을 따라가는 시간 (편도 ${delay}ms)`, async ({ browser }) => {
  test.setTimeout(90_000); const stage = await startStage(delay); const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 384, height: 800 }, deviceScaleFactor: 3 }); const page = await context.newPage();
  try {
    await stage.open(page, address, undefined, false); await expect(page.locator(".browser-frame canvas")).toBeVisible({ timeout: 20_000 }); await page.waitForTimeout(1_200);
    const box = (await page.locator(".browser-frame canvas").boundingBox())!; const zoom = await stage.remote().evaluate("innerWidth") as number / box.width; const cdp = await page.context().newCDPSession(page); const x = box.x + box.width / 2; const bottom = box.y + box.height - 30;
    const touch = (type: string, y?: number): Promise<unknown> => cdp.send("Input.dispatchTouchEvent", { type: type as "touchMove", touchPoints: y === undefined ? [] : [{ x, y }] });
    await page.evaluate(watch); const lines: string[] = [];
    for (const [name, pause] of [["이어서", 0], ["이어서", 0], ["중간에 멈췄다가", 260]] as const) {
      await stage.remote().evaluate("scrollTo(0,600)"); await page.waitForTimeout(900 + delay * 2); await page.evaluate("seen.length=0"); await page.waitForTimeout(60);
      // 1초에 420px로 밀고, 다 민 뒤 멈춰 있다가 뗀다.
      const finger: Array<[number, number]> = []; await touch("touchStart", bottom); let gone = 0; let resumed = 0;
      for (const [stretch, still] of [[500, pause], [500, 0]]) { const from = Date.now(); const base = gone; if (base) resumed = from; while (Date.now() - from < stretch) { gone = base + (Date.now() - from) * 0.42; void touch("touchMove", bottom - gone).catch(() => undefined); finger.push([Date.now(), gone * zoom]); await new Promise((resolve) => setTimeout(resolve, 8)); } if (still) { finger.push([Date.now(), gone * zoom]); await page.waitForTimeout(still); } }
      const end = Date.now(); await page.waitForTimeout(700 + delay * 2); const seen = await page.evaluate("seen") as Array<[number, number]>; const start = seen[0][1]; const lost = gone * zoom - (seen.at(-1)![1] - start);
      const turns = seen.filter((item, index) => index && item[1] !== seen[index - 1][1]); const late: number[] = [];
      for (const [at, y] of turns) { const want = y - start + lost; const hit = finger.find((item) => item[1] >= want - 0.5); if (hit && y - start > 15 && at <= end + 400) late.push(at - hit[0]); }
      late.sort((a, b) => a - b); const times = [...turns.map((item) => item[0]).filter((at) => at < end)]; const gaps = times.slice(1).map((at, index) => ({ gap: at - times[index], at: times[index] })).filter((item) => !pause || item.at + item.gap > resumed + 40 || item.at < resumed - pause - 40).map((item) => item.gap).sort((a, b) => b - a);
      const back = turns.filter((item, index) => index && item[1] < turns[index - 1][1] - 2).length; const first = turns[0]?.[0] - finger.find((item) => item[1] >= 8 * zoom)![0];
      await touch("touchEnd"); lines.push(`${name}: 처음 ${first}ms, 뒤처짐 중간 ${late[late.length >> 1]}ms 90% ${late[Math.floor(late.length * 0.9)]}ms, 1초에 ${Math.round(times.length / ((end - finger[0][0] - pause) / 1_000))}번 바뀜, 긴 멈춤 ${gaps.slice(0, 3).join("/")}ms, 뒤로 튐 ${back}, 덜 간 양 ${Math.round(lost)}px`);
    }
    // 튕기기: 뗀 뒤에도 미끄러지는지
    await stage.remote().evaluate("scrollTo(0,600)"); await page.waitForTimeout(800); await page.evaluate("seen.length=0"); await touch("touchStart", bottom); for (let i = 1; i <= 10; i += 1) { await touch("touchMove", bottom - i * 22); await page.waitForTimeout(8); } await touch("touchEnd"); const lifted = Date.now(); await page.waitForTimeout(2_500);
    const seen = (await page.evaluate("seen") as Array<[number, number]>).filter((item, index, all) => index && item[1] !== all[index - 1][1]); const after = seen.filter((item) => item[0] > lifted); const gaps = after.slice(1).map((item, index) => item[0] - after[index][0]).sort((a, b) => b - a);
    lines.push(`튕기기: 뗀 뒤 ${Math.round(((after.at(-1)?.[1] ?? 0) - (after[0]?.[1] ?? 0)))}px, ${(after.at(-1)?.[0] ?? lifted) - lifted}ms 동안 ${after.length}번 바뀜, 긴 멈춤 ${gaps.slice(0, 3).join("/")}ms, 뒤로 튐 ${after.filter((item, index) => index && item[1] < after[index - 1][1] - 2).length}`);
    for (const line of lines) console.log(`편도 ${delay}ms | ${line}`);
  } finally { await stage.close(); await context.close(); }
});
