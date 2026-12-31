import http from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { startStage } from "./mirror-stage";

// 사진으로 보는 화면에서 손가락으로 끄는 것이 휴대폰에서처럼 움직이는지 본다. 원격 브라우저, 서버, 화면이 모두 진짜다.
// 슬라이드는 만드는 방법마다 듣는 신호가 다르다. 크롬이 칸에 맞추는 것, 포인터를 듣는 것, 터치만 듣는 것을 모두 둔다.
const HTML = `<!doctype html><meta name=viewport content="width=device-width"><style>body{margin:0;font:16px sans-serif}.box{height:90px;margin-bottom:6px;overflow:hidden;position:relative}.row{display:flex;height:100%}.row>div{flex:0 0 100%;background:#cde;font-size:40px}
#snap{overflow-x:auto;scroll-snap-type:x mandatory}#snap .row>div{scroll-snap-align:start;scroll-snap-stop:always}#pointer,#touch{touch-action:pan-y}#map{touch-action:none;background:#edc}#inner{overflow:auto}#inner>div{height:900px;background:linear-gradient(red,blue)}</style>
<div class=box id=snap><div class=row><div>1</div><div>2</div><div>3</div></div></div><div class=box id=pointer><div class=row><div>1</div><div>2</div><div>3</div></div></div><div class=box id=touch><div class=row><div>1</div><div>2</div><div>3</div></div></div>
<div class=box id=map>지도</div><div class=box id=inner><div>안쪽</div></div><button id=tap onclick="taps++" style="display:block;height:50px;width:100%">누르기</button><div style="height:4000px">글</div><script>
let taps=0,lifted=0,down=0,held=0; const at={pointer:0,touch:0}, pan=[0,0]; addEventListener('touchstart',()=>held=1,true); for(const t of ['touchend','touchcancel'])addEventListener(t,()=>{held=0;lifted++},true);
const slider=(el,name,from,to)=>{let x=null; el.addEventListener(from[0],e=>{x=from[1](e)}); el.addEventListener(to,e=>{if(x===null)return; const d=x-from[1](e); x=null; if(Math.abs(d)>30){at[name]+=Math.sign(d); el.firstChild.style.transform='translateX('+(-100*at[name])+'%)'}})};
slider(pointer,'pointer',['pointerdown',e=>e.clientX],'pointerup'); slider(touch,'touch',['touchstart',e=>e.changedTouches[0].clientX],'touchend');
let m=null; map.onpointerdown=e=>{m=[e.clientX,e.clientY]}; map.onpointermove=e=>{if(m){pan[0]=m[0]-e.clientX;pan[1]=m[1]-e.clientY}}; map.onpointerup=()=>{m=null};
</script>`;
let site: http.Server; let address = "";
test.beforeAll(async () => { site = http.createServer((_request, response) => { response.setHeader("content-type", "text/html; charset=utf-8"); response.end(HTML); }); await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve)); address = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`; });
test.afterAll(() => { site.close(); });
const phone = async (browser: Browser): Promise<Page> => (await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 384, height: 800 }, deviceScaleFactor: 3 })).newPage();

// 원격 페이지의 요소 가운데에서 dx, dy(원격의 픽셀)만큼 손가락으로 끈다. lift가 false면 떼지 않는다.
async function drag(page: Page, remote: any, selector: string, dx: number, dy: number, lift = true): Promise<void> {
  const [x, y, width] = await remote.evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2,innerWidth]})()`) as number[];
  const box = (await page.locator(".browser-frame canvas").boundingBox())!; const zoom = box.width / width; const cdp = await page.context().newCDPSession(page);
  // 때는 직접 적는다. 바쁜 컴퓨터에서는 움직임 사이가 40ms 넘게 벌어지는데, 그러면 크롬은 손가락이 멈췄던 것으로 보고 튕기지 않는다. 휴대폰의 손가락은 16ms 안쪽마다 온다.
  const from = Date.now() / 1_000; const touch = (type: string, step: number, held = true): Promise<unknown> => cdp.send("Input.dispatchTouchEvent", { type: type as "touchMove", timestamp: from + step * 0.014, touchPoints: held ? [{ x: box.x + (x + dx * (step / 12 - 0.5)) * zoom, y: box.y + (y + dy * (step / 12 - 0.5)) * zoom }] : [] });
  await touch("touchStart", 0); for (let step = 1; step <= 12; step += 1) { await touch("touchMove", step); await page.waitForTimeout(14); }
  if (lift) await touch("touchEnd", 12.5, false); await cdp.detach();
}

for (const delay of [0, 60]) test(`손가락으로 끌면 슬라이드, 지도, 안쪽 칸, 페이지가 휴대폰에서처럼 움직인다 (편도 ${delay}ms)`, async ({ browser }) => {
  test.setTimeout(90_000); const stage = await startStage(delay); const page = await phone(browser);
  try {
    await stage.open(page, address, undefined, false); await expect(page.locator(".browser-frame canvas")).toBeVisible({ timeout: 20_000 }); await page.waitForTimeout(700); const remote = stage.remote(); const read = (code: string): Promise<any> => remote.evaluate(code); const wide = await read("innerWidth") as number;
    // 한 번 밀 때마다 한 장씩, 앞으로 두 번 뒤로 한 번
    for (const name of ["snap", "pointer", "touch"]) for (const [dx, want] of [[-0.5, 1], [-0.5, 2], [0.5, 1]]) {
      await drag(page, remote, `#${name}`, wide * dx, 0); await expect.poll(() => read(name === "snap" ? "Math.round(snap.scrollLeft/snap.clientWidth*100)/100" : `at.${name}`), `${name} ${want}`).toBe(want);
    }
    expect(await read("scrollY")).toBe(0);
    await drag(page, remote, "#map", -80, 0); await expect.poll(() => read("Math.round(pan[0])")).toBeGreaterThan(70); await drag(page, remote, "#map", 0, -60); await expect.poll(() => read("Math.round(pan[1])")).toBeGreaterThan(50); expect(await read("scrollY")).toBe(0);
    await drag(page, remote, "#inner", 0, -60); await expect.poll(() => read("inner.scrollTop")).toBeGreaterThan(40); await page.waitForTimeout(700); expect(await read("scrollY")).toBe(0);
    // 누르기는 그대로 한 번이고, 끈 것은 누른 것이 아니다.
    const button = await read("(()=>{const r=tap.getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()") as number[]; const box = (await page.locator(".browser-frame canvas").boundingBox())!; expect(await read("taps")).toBe(0);
    await page.touchscreen.tap(box.x + button[0] * box.width / wide, box.y + button[1] * box.width / wide); await expect.poll(() => read("taps")).toBe(1);
    // 위아래로 끌면 페이지가 끈 만큼은 굴러가고, 튕기면 더 간다. 다 멈춘 뒤 화면의 그림이 밀린 채로 남지 않는다.
    await drag(page, remote, "#tap", 0, -260); await expect.poll(() => read("scrollY")).toBeGreaterThan(300); await expect.poll(async () => { const from = await read("scrollY"); await page.waitForTimeout(300); return await read("scrollY") - from; }).toBe(0);
    // 끄는 중에 화면을 닫아도 원격에서는 뗀 것이 된다.
    await read("scrollTo(0,0)"); await page.waitForTimeout(400); await drag(page, remote, "#pointer", -60, 0, false); await expect.poll(() => read("held")).toBe(1); await page.goto("about:blank"); await expect.poll(() => read("held")).toBe(0);
  } finally { await stage.close(); await page.context().close(); }
});
