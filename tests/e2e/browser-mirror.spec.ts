import http from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { drawn, startStage, swipe } from "./mirror-stage";

// 원격 페이지를 휴대폰에서 직접 그리기(#376). 원격 브라우저, 서버, 화면이 모두 진짜다.
const SHOTS = process.env.MIRROR_SHOTS;
// 단색 PNG
function png(width: number, height: number, color: [number, number, number]): Buffer {
  const chunk = (name: string, data: Buffer): Buffer => { const body = Buffer.concat([Buffer.from(name), data]); const out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(zlib.crc32(body), body.length + 4); return out; };
  const head = Buffer.alloc(13); head.writeUInt32BE(width); head.writeUInt32BE(height, 4); head.set([8, 2], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: width }, () => Buffer.from(color)))]);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}
const HOME = (cdn: string): string => `<!doctype html><html lang=ko><head><meta name=viewport content="width=device-width"><title>가게</title>
<link rel=stylesheet href="${cdn}/site.css"><style>:root{--gap:12px} body{margin:0;font:16px sans-serif} .pad{padding:var(--gap);padding-top:3px} header{position:absolute;top:0;left:0;right:0;height:48px;background:#123456;color:#fff} header.stuck{position:fixed;z-index:5}
.row{height:80px;border-bottom:1px solid #ccc;display:flex;align-items:center;gap:8px} .inner{height:120px;overflow:auto;border:1px solid} .inner div{height:600px;background:linear-gradient(red,blue)} main{padding-top:60px}</style></head>
<body><header id=head>머리글</header><main><p class=remote-style>다른 사이트의 스타일</p><p class=pad id=pad>여백</p>
<input id=query placeholder="검색" onkeydown="if(event.key==='Enter')result.textContent='검색: '+this.value"><output id=live></output><p id=result></p>
<input id=secret type=password placeholder="비밀번호"><input type=hidden id=token value="hidden-token"><label><input id=agree type=checkbox onchange="agreed.textContent=this.checked?'동의함':'안 함'">동의</label><b id=agreed></b>
<select id=pick onchange="picked.textContent=this.value"><option>하나<option>둘<option>셋</select><b id=picked></b>
<button id=more onclick="this.textContent='눌림 '+(++n)">누르기</button><a id=next href="/next">다음 <span>쪽</span></a><img id=photo src="/photo.png" alt="사진"><img srcset="/photo2.png 2x" id=dense>
<div class=inner id=inner><div>안쪽</div></div><x-card id=card></x-card><canvas id=board width=200 height=80></canvas><ul id=list></ul><div id=end></div></main>
<script>let n=0; query.oninput=()=>{live.textContent='쓴 것: '+query.value}; const ctx=board.getContext('2d'); ctx.fillStyle='#0a0'; ctx.fillRect(0,0,200,80); board.onclick=()=>{ctx.fillStyle='#a0a';ctx.fillRect(0,0,200,80)};
onscroll=()=>head.classList.toggle('stuck',scrollY>100); const add=()=>{for(let i=0;i<20;i++){const li=document.createElement('li');li.className='row';li.textContent='상품 '+(list.children.length+1);list.append(li)}}; add();
new IntersectionObserver((e)=>{if(e[0].isIntersecting&&list.children.length<200)add()}).observe(end);
customElements.define('x-card',class extends HTMLElement{constructor(){super();const root=this.attachShadow({mode:'open'});root.innerHTML='<b>카드</b><slot></slot>';const s=new CSSStyleSheet();s.replaceSync('b{color:rgb(200,0,100)}');root.adoptedStyleSheets=[s]}});
const st=document.createElement('style');document.head.append(st);st.sheet.insertRule('#more{background:rgb(1,2,3);color:#fff}');</script></body></html>`;

let site: http.Server; let cdn: http.Server; let address = ""; const asked: string[] = [];
test.beforeAll(async () => {
  cdn = http.createServer((request, response) => { asked.push(request.url!); if (request.url === "/ad") response.setHeader("content-type", "text/html").end("<!doctype html><style>body{margin:0;height:100vh;background:#a00}</style><body onclick=\"this.style.background='#00a'\"><script>let n=0;setInterval(()=>{document.title=++n},50)</script>"); else if (request.url === "/site.css") response.setHeader("content-type", "text/css").end(".remote-style{color:rgb(0,100,200);background:url(bg.png)}"); else response.setHeader("content-type", "image/png").end(png(20, 20, [250, 240, 200])); });
  await new Promise<void>((resolve) => cdn.listen(0, "127.0.0.1", resolve)); const style = `http://localhost:${(cdn.address() as AddressInfo).port}`;
  site = http.createServer((request, response) => {
    if (request.url?.startsWith("/photo2")) return void response.setHeader("content-type", "image/png").end(png(120, 60, [0, 120, 120]));
    if (request.url?.startsWith("/photo")) return void response.setHeader("content-type", "image/png").end(png(100, 50, [200, 120, 0]));
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url === "/next") return void response.end("<!doctype html><title>둘째</title><h1>둘째 쪽</h1><div contenteditable id=memo style='height:80px;border:1px solid'></div>");
    if (request.url === "/ads") return void response.end(`<!doctype html><meta name=viewport content="width=device-width"><style>body{margin:0}iframe,canvas{display:block;width:100vw;height:150px;border:0}</style><p>글</p><iframe id=ad src="${style}/ad"></iframe><canvas id=still></canvas><canvas id=moving></canvas><div style="height:3000px">아래</div>
<script>const a=still.getContext('2d');a.fillStyle='#0a0';a.fillRect(0,0,999,999);const b=moving.getContext('2d');let n=0;const step=()=>{if(window.go){b.fillStyle=n++%2?'#a0a':'#aa0';b.fillRect(0,0,999,999)}requestAnimationFrame(step)};step()</script>`);
    if (request.url === "/feed") return void response.end(`<!doctype html><meta name=viewport content="width=device-width"><style>body{margin:0}div{height:900px}canvas{width:100vw;height:95vh;display:block}</style><div>위</div><canvas id=board></canvas><div>아래</div><script>const ctx=board.getContext('2d');ctx.fillStyle='#0a0';ctx.fillRect(0,0,999,999)</script>`);
    if (request.url === "/video") return void response.end("<!doctype html><title>그림판</title><style>body{margin:0}canvas{width:100vw;height:95vh}</style><canvas></canvas>");
    response.end(HOME(style));
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve)); address = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});
test.afterAll(() => { site.close(); cdn.close(); });

const phone = async (browser: Browser): Promise<Page> => (await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 384, height: 800 }, deviceScaleFactor: 3 })).newPage();
// 구멍의 가운데(at)에 보이는 색
const colorOf = async (page: Page, board = "#board", at = 1 / 2): Promise<string> => { const shot = (await drawn(page).locator(board).screenshot()).toString("base64"); return page.evaluate(async ({ data, at }) => { const image = new Image(); image.src = `data:image/png;base64,${data}`; await image.decode(); const canvas = document.createElement("canvas"); canvas.width = image.width; canvas.height = image.height; const draw = canvas.getContext("2d")!; draw.drawImage(image, 0, 0); return [...draw.getImageData(image.width * at, image.height * at, 1, 1).data].slice(0, 3).map((value) => Math.round(value / 40)).join(); }, { data: shot, at }); };
const scrolled = (page: Page): Promise<number> => drawn(page).locator("html").evaluate((el) => el.ownerDocument.defaultView!.scrollY);

test("페이지를 직접 그리고 누르기, 글자, 고르기를 원격과 맞춘다", async ({ browser }) => {
  test.setTimeout(90_000); const stage = await startStage(); const page = await phone(browser);
  try {
    await stage.open(page, address, "phone"); const view = drawn(page); await expect(view.locator("#more")).toBeVisible({ timeout: 20_000 });
    const remote = stage.remote(); const at = <T>(run: string): Promise<T> => remote.evaluate(run) as Promise<T>;
    // 스타일: 다른 사이트의 것, 스크립트로 넣은 것, 그림자 안의 것, var()가 든 줄임 속성
    await expect(view.locator(".remote-style")).toHaveCSS("color", "rgb(0, 100, 200)"); await expect(view.locator("#more")).toHaveCSS("background-color", "rgb(1, 2, 3)");
    await expect(view.locator("#card b")).toHaveCSS("color", "rgb(200, 0, 100)"); await expect(view.locator("#pad")).toHaveCSS("padding-left", "12px");
    // 그림은 WAM의 주소로만 받고, 원래 주소와 스크립트는 화면에 오지 않는다.
    await expect.poll(() => view.locator("#photo").evaluate((el: HTMLImageElement) => `${el.src.includes("/browser/asset/")} ${el.naturalWidth}`)).toBe("true 100");
    await expect.poll(() => view.locator("#dense").evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(60);
    expect(await view.locator("html").evaluate((el, origin) => ["onclick", "getContext", origin].filter((text) => el.outerHTML.includes(text)), address)).toEqual([]);
    expect(await view.locator("#next").getAttribute("href")).toBe("about:invalid");

    await view.locator("#more").tap(); await expect(view.locator("#more")).toHaveText("눌림 1");
    await view.locator("#query").tap(); await page.keyboard.type("운동화 abc"); await expect(view.locator("#query")).toHaveValue("운동화 abc");
    await expect(view.locator("#live")).toHaveText("쓴 것: 운동화 abc"); expect(await at("query.value")).toBe("운동화 abc");
    // 가운데를 고쳐도 같은 자리가 고쳐진다.
    for (let turn = 0; turn < 4; turn += 1) await page.keyboard.press("ArrowLeft"); await page.keyboard.press("Backspace"); await page.keyboard.type("장갑");
    await expect.poll(() => at("query.value")).toBe("운동장갑 abc"); await page.keyboard.press("Enter"); await expect(view.locator("#result")).toHaveText("검색: 운동장갑 abc");
    await view.locator("#secret").tap(); await page.keyboard.type("p@ss12"); await expect.poll(() => at("secret.value")).toBe("p@ss12");
    await view.locator("label").tap(); await expect(view.locator("#agreed")).toHaveText("동의함"); await expect(view.locator("#agree")).toBeChecked(); expect(await at("agree.checked")).toBe(true);
    await view.locator("#pick").selectOption("셋"); await expect(view.locator("#picked")).toHaveText("셋");
    // 원격에서 바뀐 값도 따라온다.
    await at("void (query.value = '저절로')"); await expect(view.locator("#query")).toHaveValue("저절로");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/mirror-phone.png` });

    // 캔버스는 원격 장면에서 잘라 보인다.
    await view.locator("#board").scrollIntoViewIfNeeded();
    await expect.poll(() => colorOf(page), { timeout: 10_000 }).toBe("0,4,0"); await view.locator("#board").tap(); await expect.poll(() => colorOf(page), { timeout: 10_000 }).toBe("4,0,4");

    await view.locator("#next span").tap(); await expect(view.locator("h1")).toHaveText("둘째 쪽");
    // 편집기를 누르면 글을 받을 칸이 저절로 열린다.
    await view.locator("#memo").tap(); const field = page.getByPlaceholder("입력칸을 누른 뒤 여기에 쓰세요"); await expect(field).toBeVisible(); await field.fill("편집기 글"); await page.getByRole("button", { name: "입력", exact: true }).click();
    await expect(view.locator("#memo")).toHaveText("편집기 글");
  } finally { await stage.close(); await page.context().close(); }
});

test("먼 회선에서도 손가락으로 굴리면 바로 움직이고, 원격은 뒤따라와 머리글과 이어지는 목록을 채운다", async ({ browser }) => {
  test.setTimeout(90_000); const stage = await startStage(100); const page = await phone(browser);
  try {
    await stage.open(page, address, "phone"); const view = drawn(page); await expect(view.locator("#more")).toBeVisible({ timeout: 20_000 }); await page.waitForTimeout(800);
    // 보이는 데 걸린 시간은 이 기기 안에서 잰다. 굴리기 시작해 움직일 때까지 원격의 답이 필요 없어야 한다.
    await page.evaluate(() => { const seen = window as any; const inner = document.querySelector<HTMLIFrameElement>("iframe.browser-page")!.contentDocument!; inner.addEventListener("touchmove", () => { seen.first ??= performance.now(); }, true); inner.addEventListener("scroll", () => { seen.moved ??= performance.now(); }, true); });
    await swipe(page, 900); const wait = await page.evaluate(() => Math.round((window as any).moved - (window as any).first));
    console.log(`손가락을 움직인 뒤 굴러가기까지 ${wait}ms (왕복 200ms 회선)`); expect(wait).toBeLessThan(100); expect(await scrolled(page)).toBeGreaterThan(500);
    // 원격이 따라와 머리글이 붙고 목록이 더 채워진다.
    await expect(view.locator("#head")).toHaveClass("stuck"); expect((await view.locator("#head").boundingBox())!.y).toBeGreaterThanOrEqual(0);
    await expect.poll(async () => Math.abs(await stage.remote().evaluate("scrollY") - await scrolled(page))).toBeLessThan(5);
    for (let turn = 0; turn < 4; turn += 1) await swipe(page, 1_200); await expect.poll(() => view.locator("#list li").count()).toBeGreaterThan(40);
    const kept = await scrolled(page); await page.waitForTimeout(700); expect(Math.abs(await scrolled(page) - kept)).toBeLessThan(5);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/mirror-scrolled.png` });
    // 원격이 스스로 굴린 것(맨 위로)은 화면이 따라간다.
    await page.waitForTimeout(500); await stage.remote().evaluate("scrollTo(0, 0)"); await expect.poll(() => scrolled(page)).toBe(0);
    // 안쪽 칸도 스스로 구르고 원격과 맞는다.
    await view.locator("#inner").scrollIntoViewIfNeeded(); await page.waitForTimeout(600); const box = (await view.locator("#inner").boundingBox())!; await swipe(page, 60, box.x + 80, box.y + 90);
    await expect.poll(() => stage.remote().evaluate("inner.scrollTop")).toBeGreaterThan(20);
    // 누른 뒤와 쓴 뒤 화면이 바뀔 때까지
    await stage.remote().evaluate("scrollTo(0, 0)"); await expect.poll(() => scrolled(page)).toBe(0); const waits: number[] = [];
    for (let turn = 1; turn <= 5; turn += 1) { const from = Date.now(); await view.locator("#more").tap(); await expect.poll(() => view.locator("#more").textContent(), { intervals: [10] }).toBe(`눌림 ${turn}`); waits.push(Date.now() - from); }
    await view.locator("#query").tap(); const typed: number[] = [];
    for (const letter of "abcde") { const from = Date.now(); await page.keyboard.type(letter); await expect.poll(async () => (await view.locator("#query").inputValue()).endsWith(letter), { intervals: [5] }).toBe(true); typed.push(Date.now() - from); }
    console.log(`왕복 200ms 회선: 누른 결과 ${waits.join(", ")}ms, 쓴 글자 ${typed.join(", ")}ms`); expect(Math.min(...typed)).toBeLessThan(100);
    await expect.poll(() => stage.remote().evaluate("query.value")).toBe("abcde"); await expect(view.locator("#query")).toHaveValue("abcde");
  } finally { await stage.close(); await page.context().close(); }
});

test("비밀번호는 화면으로 보내지 않고, 저절로 채워진 칸은 원격으로 보내지 않는다", async ({ browser }) => {
  test.setTimeout(60_000); const stage = await startStage(); const page = await phone(browser); const texts: string[] = [];
  const send = stage.hub.browserMirror.bind(stage.hub); stage.hub.browserMirror = (ids, body, audience) => { texts.push(body.zip ? zlib.inflateRawSync(Buffer.from(body.text, "base64")).toString() : body.text); send(ids, body, audience); };
  try {
    await stage.open(page, address, "phone"); const view = drawn(page); await expect(view.locator("#secret")).toBeVisible({ timeout: 20_000 });
    await stage.remote().evaluate("void (secret.value = 'remote-secret', secret.setAttribute('value', 'attr-secret'), query.value = '보이는 글')"); await expect(view.locator("#query")).toHaveValue("보이는 글");
    expect(texts.join("\n")).not.toMatch(/remote-secret|attr-secret|hidden-token/); await expect(view.locator("#secret")).toHaveValue("");
    await expect(view.locator("#secret")).toHaveAttribute("autocomplete", "new-password");
    await view.locator("#secret").evaluate((el: HTMLInputElement) => { el.value = "wam-password"; el.dispatchEvent(new Event("input", { bubbles: true })); }); await page.waitForTimeout(300);
    expect(stage.inputs("edit")).toEqual([]); expect(await stage.remote().evaluate("secret.value")).toBe("remote-secret");
  } finally { await stage.close(); await page.context().close(); }
});

test("거의 다 캔버스인 페이지는 장면으로 보이고, 사용자도 원래 화면으로 바꿀 수 있다", async ({ page }) => {
  test.setTimeout(60_000); const stage = await startStage(); await page.setViewportSize({ width: 1440, height: 900 });
  try {
    await stage.open(page, `${address}/video`); const picture = page.getByRole("img", { name: "브라우저 화면" }); await expect(picture).toBeVisible({ timeout: 20_000 }); await page.waitForTimeout(1_500); await expect(picture).toBeVisible();
    await stage.service.open(1, address, 1); const view = drawn(page); await expect(view.locator("#more")).toBeVisible(); await expect(picture).toHaveCount(0);
    // 컴퓨터에서는 마우스로 누르고, 끌어서 글을 고르고, 휠로 굴린다.
    await view.locator("#more").click(); await expect(view.locator("#more")).toHaveText("눌림 1"); if (SHOTS) await page.screenshot({ path: `${SHOTS}/mirror-desktop.png` });
    // 직접 그리는 동안 구멍이 보이지 않으면 장면을 보내지 않는다.
    await stage.remote().evaluate("void board.remove()"); await expect(view.locator("#board")).toHaveCount(0); await expect.poll(() => stage.casting(), { timeout: 10_000 }).toBe(false);
    const frames = (): number => stage.received.filter((item) => item.type === "browser_frame").length; const before = frames(); await stage.remote().evaluate("void (result.textContent = '바뀜')"); await expect(view.locator("#result")).toHaveText("바뀜"); await page.waitForTimeout(400); expect(frames()).toBe(before);
    const menu = page.getByRole("button", { name: "브라우저 메뉴" }); await menu.click(); await page.getByRole("button", { name: "원래 화면으로 보기" }).click();
    await expect(picture).toBeVisible(); await expect.poll(frames).toBeGreaterThan(before); expect(stage.casting()).toBe(true);
    await menu.click(); await page.getByRole("button", { name: "빠른 화면으로 보기 (시험 중)" }).click(); await expect(view.locator("#more")).toBeVisible();
  } finally { await stage.close(); }
});

test("큰 동영상이 지나가도 직접 그린 화면을 이어 간다", async ({ browser }) => {
  test.setTimeout(60_000); const stage = await startStage(); const page = await phone(browser);
  try {
    await stage.open(page, `${address}/feed`, "phone"); await expect(drawn(page).locator("#board")).toBeAttached({ timeout: 20_000 });
    await swipe(page, 900); await page.waitForTimeout(1_500); await expect.poll(() => scrolled(page)).toBeGreaterThan(700);
    await expect(page.locator(".browser-screen.direct")).toHaveCount(1); await expect.poll(() => colorOf(page)).toBe("0,4,0");
  } finally { await stage.close(); await page.context().close(); }
});

test("다른 사이트의 틀과 멈춘 캔버스는 필요할 때 한 장만 찍고, 바뀌는 캔버스가 보일 때만 이어 받는다", async ({ browser }) => {
  test.setTimeout(90_000); const stage = await startStage(); const page = await phone(browser);
  try {
    await stage.open(page, `${address}/ads`, "phone"); const shots = (): number => stage.sent.filter((item) => item.type === "browser_shot").length;
    await expect.poll(() => colorOf(page, "#ad", 1 / 8), { timeout: 20_000 }).toBe("4,0,0"); await expect.poll(() => colorOf(page, "#still")).toBe("0,4,0"); await expect.poll(() => stage.casting(), { timeout: 10_000 }).toBe(false);
    // 늦게 그려지는 틀을 한 번 더 본 뒤에는 광고가 저절로 바뀌어도 찍지 않는다.
    await page.waitForTimeout(3_500); const before = shots(); expect(before).toBeLessThanOrEqual(3); const frames = (): number => stage.received.filter((item) => item.type === "browser_frame").length; const sent = frames(); await page.waitForTimeout(5_000); expect(shots() - before).toBeLessThanOrEqual(1); expect(frames()).toBe(sent);
    // 틀을 누르면 원격의 틀이 눌리고 바뀐 모습이 온다. 리눅스의 크롬은 배율을 흉내 낼 때 다른 사이트의 틀을 절반 크기로 그려 왼쪽 위를 쓴다.
    await drawn(page).locator("#ad").tap({ position: { x: 40, y: 20 } }); await expect.poll(() => colorOf(page, "#ad", 1 / 8), { timeout: 8_000 }).toBe("0,0,4"); expect(stage.casting()).toBe(false);
    // 캔버스가 바뀌기 시작하면 이어 받고, 멎으면 다시 멈춘다.
    await stage.remote().evaluate("void (window.go = true)"); await expect.poll(() => stage.casting(), { timeout: 10_000 }).toBe(true); const from = frames(); await expect.poll(frames, { timeout: 10_000 }).toBeGreaterThan(from + 3);
    await stage.remote().evaluate("void (window.go = false)"); await expect.poll(() => stage.casting(), { timeout: 10_000 }).toBe(false); expect(["4,0,4", "4,4,0"]).toContain(await colorOf(page, "#moving"));
    // 화면 밖으로 굴리면 아무것도 청하지 않는다.
    await swipe(page, 1_500); await page.waitForTimeout(1_000); const gone = shots(); await page.waitForTimeout(3_000); expect(shots()).toBe(gone);
  } finally { await stage.close(); await page.context().close(); }
});
