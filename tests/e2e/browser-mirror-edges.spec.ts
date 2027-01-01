import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { drawn, startStage } from "./mirror-stage";

// 직접 그리기(#376)가 어긋나던 자리: 보안 경계, 여러 화면, 늦게 바뀌는 페이지, 글쓰기. 원격 브라우저, 서버, 화면이 모두 진짜다.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
// 시험에 쓸 글꼴은 Playwright에 들어 있는 것을 빌린다.
const FONTS = path.resolve("node_modules/playwright-core/lib/vite/traceViewer"); const FONT = fs.readFileSync(path.join(FONTS, fs.readdirSync(FONTS).find((name) => name.endsWith(".ttf"))!));
const OUTSIDE = "shop.example"; let other: http.Server; let site: http.Server; let port = 0; let cdn = ""; let address = "";
const page = (body: string): string => `<!doctype html><html><head><meta charset=utf-8><meta name=viewport content="width=device-width"><title>시험</title></head><body>${body}</body></html>`;
const PAGES: Record<string, () => string> = {
  // 바깥 사이트가 이 컴퓨터의 것을 가리킨다. away는 자기 주소처럼 보이지만 이 컴퓨터로 넘긴다.
  "/evil": () => page(`<style>div{width:20px;height:20px} #own{background:url(/own.png)} #direct{background:URL(http://127.0.0.1:${port}/inside.png)} #away{background:url(/away.png)} #own{font-family:mine} @font-face{font-family:mine;src:url(/own.ttf)} @font-face{font-family:inside;src:url(http://127.0.0.1:${port}/inside.ttf)} #direct{font-family:inside} </style><link rel=stylesheet href="${cdn}/mail"><link rel=stylesheet href="${cdn}/ok.css"><link rel=stylesheet href="${cdn}/away.css">
<p id=ready>준비</p><div id=own>가</div><div id=direct>가</div><div id=away></div><p class=cross>스타일</p>
<svg id=svg width=40 height=40><a href="#x"><set attributeName="href" to="/api/chats"/><rect width=10 height=10 fill="URL(/api/projects)" filter="u\\72l(/api/slack)"/></a><image href="/own.png" width=5 height=5></image></svg><p id=sneaky style="background:u\\72l(/api/usage);list-style:image-set('/api/system' 1x)" onclick="1" dark>숨은 주소</p><embed src="/api/runtime"><object data="/api/ntfy"></object>`),
  "/two": () => page(`<input id=query><output id=live></output><canvas id=board width=100 height=60></canvas><script>const c=board.getContext('2d');c.fillStyle='#0a0';c.fillRect(0,0,100,60);query.oninput=()=>{live.textContent=query.value};let n=0;setInterval(()=>{clock.textContent=++n},100)</script><b id=clock></b>`),
  "/late": () => page(`<x-late id=card>본문</x-late><div id=plain></div><script>window.go=()=>{customElements.define('x-late',class extends HTMLElement{connectedCallback(){setTimeout(()=>{const r=this.attachShadow({mode:'open'});r.innerHTML='<style>b{color:rgb(9,8,7)}</style><b>늦은 카드</b><i>0</i><slot></slot>'},300)}});const p=plain.attachShadow({mode:'open'});p.innerHTML='<u>늦은 그림자</u>';plain.className='x'}</script>`),
  "/big": () => { let seed = 7; const word = (): string => { seed = seed * 1_103_515_245 + 12_345 & 0x7fffffff; return seed.toString(36); }; return page(`<p id=top>처음</p>${Array.from({ length: 300 }, () => `<p style="height:20px;overflow:hidden">${Array.from({ length: 1_800 }, word).join(" ")}</p>`).join("")}<p id=end>끝</p>`); },
  "/many": () => page(`<h1>아주 큰 페이지</h1><div id=box></div><script>const f=document.createDocumentFragment();for(let i=0;i<61000;i++)f.append(document.createElement('i'));box.append(f)</script>`),
  "/write": () => page(`<textarea id=memo rows=6></textarea><textarea id=chat rows=2></textarea><ul id=said></ul><form id=login onsubmit="return false"><input id=secret type=password></form><input type=radio name=way id=one checked><input type=radio name=way id=two onclick="event.preventDefault()"><input type=date id=day readonly value="2026-01-02">
<script>chat.onkeydown=(e)=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();const li=document.createElement('li');li.textContent=chat.value;said.append(li);chat.value=''}}</script>`),
  "/css": () => page(`<style id=own>@import url("${cdn}/deep.css") screen; #a{color:rgb(1,1,1)} #b{color:rgb(1,1,1)} #c{color:rgb(1,1,1)} @media (min-width:1px){#d{color:rgb(1,1,1)}}</style><link rel=stylesheet href="${cdn}/ok.css"><p id=a>a</p><p id=b>b</p><p id=c>c</p><p id=d>d</p><p id=e>e</p><p class=cross>다른 사이트</p><p class=deep>펼친 것</p><p class=deeper>더 펼친 것</p>
<p id=tall style="height:2000px"></p>`),
  // 이름표 안의 링크, 긴 모양, 큰 그림이 든 스타일, 떼었다 붙이는 요소, 늦게 오는 그림
  "/parts": () => page(`<label id=terms><input type=checkbox id=agree><a id=link href="/late">이용약관</a> <span id=words>동의</span></label><svg id=chart width=300 height=100 viewBox="0 0 300 100"><path id=line fill=none stroke=red d="M0 50 ${Array.from({ length: 6_000 }, (_, at) => `L${(at / 20).toFixed(2)} ${50 + at % 40}`).join(" ")}"/></svg>
<div id=wide style="width:210px;height:44px;background-image:url(data:image/png;base64,${PNG.toString("base64").replace(/=+$/, "")}${"A".repeat(90_000)})">배경</div><div id=box><p id=moved>처음 글</p></div><img id=photo src="/photo.png" width=40 height=40><img id=board><p style="height:4000px"></p><img id=slow src="/slow.svg" style="display:block;width:300px">
<script>window.swap=()=>{const p=moved;p.remove();p.textContent='바뀐 글';p.className='new';setTimeout(()=>box.append(p),0)};window.flood=async(n)=>{const c=document.createElement('canvas');c.width=c.height=200;const x=c.getContext('2d');for(let i=1;i<=n;i++){const d=x.createImageData(200,200);for(let j=0;j<d.data.length;j++)d.data[j]=j%4===3?255:Math.random()*256;x.putImageData(d,0,0);board.src=c.toDataURL();board.title=i;await new Promise(r=>setTimeout(r,60))}}</script>`),
  // 휠을 스스로 쓰는 지도와, 이어서 굴러가는 글
  "/map": () => page(`<div id=map style="touch-action:none;width:300px;height:200px;background:#cde">0</div><div id=text style="height:3000px">글</div><script>let zoom=0;map.addEventListener('wheel',(e)=>{e.preventDefault();zoom+=e.deltaY;map.textContent=zoom},{passive:false})</script>`),
  "/swap": () => page(`<div id=pad style="width:300px;height:200px;background:#ddd">누를 곳</div><b id=state>-</b><b id=ups>0</b><script>let ups=0;const wire=(el)=>{el.onmousedown=()=>{state.textContent='누름';const next=el.cloneNode(true);wire(next);el.replaceWith(next)}};wire(pad);document.addEventListener('mouseup',()=>{state.textContent='뗌';document.querySelector('#ups').textContent=++ups})</script>`),
  "/drag": () => page(`<div id=pad style="width:300px;height:200px;background:#ddd"></div><b id=state>-</b><script>pad.onmousedown=()=>{state.textContent='누름'};document.addEventListener('mouseup',()=>{state.textContent='뗌'})</script>`),
};
const asked: string[] = [];
test.beforeAll(async () => {
  other = http.createServer((request, response) => {
    asked.push(request.url!); if (request.url === "/away.css") return void response.writeHead(302, { location: `http://127.0.0.1:${port}/inside.css` }).end(); const css = (text: string): void => void response.setHeader("content-type", "text/css").end(text);
    if (request.url === "/ok.css") return css(`@import "deep.css"; .cross{color:rgb(0,100,200)}`); if (request.url === "/deep.css") return css(`@import url(deeper.css); .deep{color:rgb(3,30,60)}`); if (request.url === "/deeper.css") return css(".deeper{color:rgb(4,40,80)}");
    response.setHeader("content-type", "text/html").end("<p>비밀 편지</p>{}.cross{color:red}");
  });
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  site = http.createServer((request, response) => {
    const url = request.url!; if (url === "/away.png") return void response.writeHead(302, { location: `http://127.0.0.1:${port}/inside.png` }).end();
    if (url === "/inside.css") return void response.setHeader("content-type", "text/css").end("#ready{--inside:1;outline:3px solid rgb(1,2,3)}");
    if (url === "/slow.svg") return void setTimeout(() => response.setHeader("content-type", "image/svg+xml").end('<svg xmlns="http://www.w3.org/2000/svg" width="60" height="6"/>'), 1_500);
    if (url.endsWith(".ttf")) return void response.setHeader("content-type", "font/ttf").setHeader("access-control-allow-origin", "*").end(FONT);
    if (url.endsWith(".png")) return void response.setHeader("content-type", "image/png").end(PNG);
    response.setHeader("content-type", "text/html; charset=utf-8").end((PAGES[url] ?? (() => page("없음")))());
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve)); port = (site.address() as AddressInfo).port; address = `http://127.0.0.1:${port}`; cdn = `http://localhost:${(other.address() as AddressInfo).port}`;
});
test.afterAll(() => { site.close(); other.close(); });
const phone = async (browser: Browser): Promise<Page> => (await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 384, height: 800 }, deviceScaleFactor: 2 })).newPage();
const count = (list: Array<Record<string, any>>, type: string, who: Page): number => list.filter((item) => item.type === type && item.page === who).length;

test("바깥 페이지가 가리킨 이 컴퓨터의 자원은 보이지 않고, 화면은 이 채팅의 자원 주소만 부른다", async ({ browser }) => {
  test.setTimeout(60_000); cdn = `http://${OUTSIDE}:${(other.address() as AddressInfo).port}`; const stage = await startStage(0, OUTSIDE); const screen = await phone(browser); const answers = new Map<string, number>(); const texts: string[] = [];
  screen.on("response", (response) => { answers.set(response.url(), response.status()); });
  try {
    await stage.open(screen, `http://${OUTSIDE}:${port}/evil`, "phone"); const view = drawn(screen); await expect(view.locator("#ready")).toBeVisible({ timeout: 20_000 }); await expect(view.locator(".cross")).toHaveCSS("color", "rgb(0, 100, 200)");
    const status = (id: string): Promise<number | undefined> => view.locator(id).evaluate((el) => /url\("([^"]+)"\)/.exec(getComputedStyle(el).backgroundImage)?.[1] ?? "").then((url) => answers.get(url));
    await expect.poll(() => status("#own")).toBe(200); await expect.poll(() => status("#direct")).toBe(404); await expect.poll(() => status("#away")).toBe(404);
    await expect(view.locator("#ready")).not.toHaveCSS("outline-color", "rgb(1, 2, 3)");
    // 글꼴도 페이지가 받은 것만 준다.
    const fonts = await view.locator("html").evaluate((el) => [...el.ownerDocument.styleSheets].flatMap((sheet) => [...sheet.cssRules]).filter((rule) => rule.cssText.startsWith("@font-face")).map((rule) => [/font-family: "?(\w+)/.exec(rule.cssText)![1], /url\("([^"]+)"\)/.exec(rule.cssText)?.[1] ?? ""]));
    const font = (name: string): number | undefined => answers.get(new URL(fonts.find(([family]) => family === name)![1], screen.url()).href); await expect.poll(() => font("mine")).toBe(200); await expect.poll(() => font("inside")).toBe(404);
    // 원격 브라우저 스스로는 넘어간 그림을 받았어도 화면에는 주지 않는다.
    for (const { style } of [await view.locator("html").evaluate((el) => ({ style: el.outerHTML }))]) texts.push(style); expect(texts.join()).not.toMatch(/비밀 편지|127\.0\.0\.1:\d+\/inside|attributeName/i);
    await expect(view.locator("#sneaky")).toHaveAttribute("dark", ""); expect(await view.locator("html").evaluate((el) => el.querySelectorAll("embed,object,script,link,meta").length)).toBe(0);
    // 걸러 내지 못한 것이 있어도 보안 정책이 막는다.
    await view.locator("body").evaluate((el) => { const add = (html: string): void => el.insertAdjacentHTML("beforeend", html); add('<img src="/api/chats"><img srcset="/api/usage 2x"><p style="background:u\\72l(/api/projects)">x</p><style>@import "/api/slack"; @font-face{font-family:q;src:url(/api/system)} b{font-family:q}</style><b>글꼴</b><iframe src="/api/runtime"></iframe><object data="/api/ntfy"></object><video src="/api/approvals"></video>'); });
    await screen.waitForTimeout(1_000); expect(stage.inner.filter((path) => !path.startsWith("/api/chats/1/browser/asset/"))).toEqual([]); expect(stage.inner.length).toBeGreaterThan(0);
  } finally { cdn = `http://localhost:${(other.address() as AddressInfo).port}`; await stage.close(); await screen.context().close(); }
});

test("다른 화면이 함께 보거나 답이 끊겨도, 쓰던 화면은 그대로 이어진다", async ({ browser }) => {
  test.setTimeout(90_000); const stage = await startStage(); const first = await phone(browser); const second = await phone(browser);
  try {
    await stage.open(first, `${address}/two`, "phone"); const mine = drawn(first); await expect(mine.locator("#query")).toBeVisible({ timeout: 20_000 }); await mine.locator("#query").tap(); await first.keyboard.type("쓰는 ");
    const painted = (who: Page): Promise<boolean> => drawn(who).locator("#board").evaluate((el) => el.shadowRoot!.querySelector("img")!.src.startsWith("blob:")); await expect.poll(() => painted(first)).toBe(true);
    await first.evaluate(() => { (window as any).kept = document.querySelector("iframe.browser-page"); });
    await stage.open(second, ""); await expect(drawn(second).locator("#live")).toHaveText("쓰는 ", { timeout: 20_000 }); await expect.poll(() => painted(second)).toBe(true);
    // 두 번째 화면이 와도 쓰던 틀과 초점이 그대로다.
    expect(await first.evaluate(() => (window as any).kept === document.querySelector("iframe.browser-page:not(.waiting)"))).toBe(true); await first.keyboard.type("중"); await expect(drawn(second).locator("#live")).toHaveText("쓰는 중"); await expect(mine.locator("#query")).toHaveValue("쓰는 중");
    // 구멍 사진은 청한 화면에만 간다.
    await first.waitForTimeout(3_500); const before = count(stage.received, "browser_shot", second); await mine.locator("#board").tap(); await first.waitForTimeout(2_000); expect(count(stage.received, "browser_shot", second)).toBeLessThanOrEqual(before + 1);
    // 두 번째 화면이 답을 멈춰도 첫 화면은 이어 받는다.
    stage.hold(second); await first.waitForTimeout(2_500); const waits: number[] = [];
    for (let turn = 0; turn < 12; turn += 1) { const from = Date.now(); const seen = await mine.locator("#clock").textContent(); await expect(mine.locator("#clock")).not.toHaveText(seen!, { timeout: 5_000 }); waits.push(Date.now() - from); }
    console.log(`다른 화면이 끊긴 동안 새 모습이 온 간격 ${waits.join(", ")}ms`); expect(Math.max(...waits)).toBeLessThan(1_500);
    // 멈췄던 화면은 돌아오면 다시 맞는다.
    const got = count(stage.received, "browser_mirror", second); await first.waitForTimeout(1_000); expect(count(stage.received, "browser_mirror", second)).toBe(got);
    // 붙잡힌 동안 쌓아 둘 수 있는 것보다 많이 바뀌면 버리고, 돌아온 뒤 지금 모습을 준다. 그때도 그리던 틀은 그대로다.
    await second.evaluate(() => { (window as any).kept = document.querySelector("iframe.browser-page"); });
    for (let turn = 0; turn < 4; turn += 1) { await stage.remote().evaluate(`void (live.title = Array.from({ length: 400 }, () => Math.random().toString(36).repeat(20).slice(0, 240)).map((text) => [...text].sort(() => Math.random() - 0.5).join('')).join('') + 'x'.repeat(${turn}), clock.title = Array.from({ length: 30000 }, () => Math.random().toString(36)).join(''))`); await first.waitForTimeout(300); }
    await stage.remote().evaluate("void (live.title = '마지막')"); await expect(mine.locator("#live")).toHaveAttribute("title", "마지막"); stage.release(second); await expect(drawn(second).locator("#live")).toHaveAttribute("title", "마지막");
    const now = await drawn(second).locator("#clock").textContent(); await expect(drawn(second).locator("#clock")).not.toHaveText(now!); expect(await second.evaluate(() => (window as any).kept === document.querySelector("iframe.browser-page:not(.waiting)"))).toBe(true);
    await expect(drawn(second).locator("#live")).toHaveText("쓰는 중", { timeout: 20_000 }); expect(await first.evaluate(() => (window as any).kept === document.querySelector("iframe.browser-page:not(.waiting)"))).toBe(true);
  } finally { await stage.close(); await first.context().close(); await second.context().close(); }
});

test("나중에 등록된 웹 컴포넌트와 나중에 붙은 그림자도 보인다", async ({ browser }) => {
  test.setTimeout(60_000); const stage = await startStage(); const screen = await phone(browser);
  try {
    await stage.open(screen, `${address}/late`, "phone"); const view = drawn(screen); await expect(view.locator("#card")).toHaveText("본문", { timeout: 20_000 }); await expect(view.locator("#card")).toHaveAttribute("wam-undefined", "");
    await stage.remote().evaluate("go()"); await expect(view.locator("#card b")).toHaveText("늦은 카드"); await expect(view.locator("#card b")).toHaveCSS("color", "rgb(9, 8, 7)"); await expect(view.locator("#card")).not.toHaveAttribute("wam-undefined", ""); await expect(view.locator("#plain u")).toHaveText("늦은 그림자");
    // 붙은 뒤에 그 안에서 바뀐 것도 따라온다.
    await stage.remote().evaluate("void (card.shadowRoot.querySelector('i').textContent = '바뀜')"); await expect(view.locator("#card i")).toHaveText("바뀜");
  } finally { await stage.close(); await screen.context().close(); }
});

test("압축해도 2MB를 넘는 페이지는 나누어 받아 그리고, 너무 많은 요소는 장면으로 보였다가 다음 페이지에서 돌아온다", async ({ browser }) => {
  test.setTimeout(120_000); const stage = await startStage(); const screen = await phone(browser);
  try {
    await stage.open(screen, `${address}/big`, "phone"); await expect(drawn(screen).locator("#end")).toBeAttached({ timeout: 40_000 }); const sizes = stage.received.filter((item) => item.type === "browser_mirror").map((item) => item.size); console.log(`큰 페이지 묶음 ${sizes.slice(0, 5).join(", ")}`);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBeGreaterThan(2_100_000); expect(Math.max(...sizes)).toBeLessThan(2 * 1024 * 1024); await expect(drawn(screen).locator("#top")).toBeVisible();
    await stage.service.open(1, `${address}/many`, 1); const picture = screen.getByRole("img", { name: "브라우저 화면" }); await expect(picture).toBeVisible({ timeout: 20_000 }); await expect(screen.locator(".browser-screen.direct")).toHaveCount(0);
    // 그만둔 뒤에는 페이지가 바뀌어도 묶음을 보내지 않는다.
    await screen.waitForTimeout(1_500); const got = count(stage.received, "browser_mirror", screen); await stage.remote().evaluate("void (document.querySelector('h1').textContent = '바뀜')"); await screen.waitForTimeout(1_500); expect(count(stage.received, "browser_mirror", screen)).toBe(got);
    await stage.service.open(1, `${address}/late`, 1); await expect(drawn(screen).locator("#card")).toHaveText("본문", { timeout: 20_000 }); await expect(screen.locator(".browser-screen.direct")).toHaveCount(1);
  } finally { await stage.close(); await screen.context().close(); }
});

test("여러 줄 칸의 가운데에서 줄을 바꾸고, Enter로 보내는 칸에서는 보내며, 비워진 비밀번호 칸을 맞춘다", async ({ browser }) => {
  test.setTimeout(90_000); const stage = await startStage(60); const screen = await phone(browser); const at = <T>(run: string): Promise<T> => stage.remote().evaluate(run) as Promise<T>;
  try {
    await stage.open(screen, `${address}/write`, "phone"); const view = drawn(screen); await expect(view.locator("#memo")).toBeVisible({ timeout: 20_000 });
    await view.locator("#memo").tap(); await screen.keyboard.type("앞뒤"); await screen.keyboard.press("ArrowLeft"); await screen.keyboard.press("Enter"); await screen.keyboard.type("가운데"); await screen.keyboard.press("Enter");
    await expect.poll(() => at("memo.value")).toBe("앞\n가운데\n뒤"); await screen.waitForTimeout(500); await expect(view.locator("#memo")).toHaveValue("앞\n가운데\n뒤"); await screen.keyboard.type("!"); await expect.poll(() => at("memo.value")).toBe("앞\n가운데\n!뒤");
    // 원격이 앞을 고쳐도 커서는 쓰던 글자 사이에 있다.
    await at("void (memo.value = '머리 ' + memo.value)"); await expect(view.locator("#memo")).toHaveValue("머리 앞\n가운데\n!뒤"); await screen.keyboard.type("?"); await expect.poll(() => at("memo.value")).toBe("머리 앞\n가운데\n!?뒤");

    await view.locator("#chat").tap(); await screen.keyboard.type("안녕"); await screen.keyboard.press("Enter"); await screen.keyboard.type("또"); await expect(view.locator("#said")).toHaveText("안녕"); await expect.poll(() => at("chat.value")).toBe("또"); await expect(view.locator("#chat")).toHaveValue("또");
    await screen.keyboard.press("Shift+Enter"); await screen.keyboard.type("줄"); await expect.poll(() => at("chat.value")).toBe("또\n줄"); expect(await at("said.children.length")).toBe(1);

    // 비밀번호: 틀려서 사이트가 비우면 화면도 비우고, 이미 채워져 있던 것은 지울 수 있다.
    await view.locator("#secret").tap(); await screen.keyboard.type("old-one"); await expect.poll(() => at("secret.value")).toBe("old-one"); await screen.waitForTimeout(500); await expect(view.locator("#secret")).toHaveValue("old-one");
    await at("void login.reset()"); await expect(view.locator("#secret")).toHaveValue(""); await screen.keyboard.type("new"); await expect.poll(() => at("secret.value")).toBe("new");
    await at("void (secret.value = 'filled-by-site')"); await expect(view.locator("#secret")).toHaveValue(""); await screen.keyboard.press("Backspace"); await expect.poll(() => at("secret.value")).toBe("");

    // 사이트가 막은 라디오는 원래 고른 것으로 돌아오고, 읽기 전용 날짜는 바뀌지 않는다.
    await view.locator("#two").tap(); await expect(view.locator("#one")).toBeChecked(); expect(await at("one.checked")).toBe(true);
    await view.locator("#day").evaluate((el: HTMLInputElement) => { el.value = "2026-05-05"; el.dispatchEvent(new Event("change", { bubbles: true })); }); await screen.waitForTimeout(600); expect(await at("day.value")).toBe("2026-01-02");
  } finally { await stage.close(); await screen.context().close(); }
});

test("규칙을 제자리에서 고치거나 가운데에 넣어도 스타일이 따라오고, 다른 사이트의 @import도 펼친다", async ({ browser }) => {
  test.setTimeout(60_000); const stage = await startStage(); const screen = await phone(browser); const run = (text: string): Promise<unknown> => stage.remote().evaluate(`void (${text})`);
  try {
    await stage.open(screen, `${address}/css`, "phone"); const view = drawn(screen); const color = (id: string, value: string): Promise<void> => expect(view.locator(id)).toHaveCSS("color", value);
    await expect(view.locator("#a")).toBeVisible({ timeout: 20_000 }); await color(".cross", "rgb(0, 100, 200)"); await color(".deep", "rgb(3, 30, 60)"); await color(".deeper", "rgb(4, 40, 80)");
    await run("own.sheet.insertRule('#e{color:rgb(5,5,5)}', own.sheet.cssRules.length)"); await color("#e", "rgb(5, 5, 5)");
    await run("own.sheet.cssRules[2].style.setProperty('color', 'rgb(2,2,2)')"); await color("#b", "rgb(2, 2, 2)"); await run("own.sheet.cssRules[4].cssRules[0].style.color = 'rgb(4,4,4)'"); await color("#d", "rgb(4, 4, 4)");
    // 개수와 처음과 끝이 그대로인 채 가운데만 바뀐다.
    await run("own.sheet.deleteRule(3), own.sheet.insertRule('#c{color:rgb(3,3,3)}', 3)"); await color("#c", "rgb(3, 3, 3)"); await color("#a", "rgb(1, 1, 1)");
    // 껐다가 다시 켠 스타일은 나중에 온 화면에도 통째로 간다.
    await run("own.disabled = true, own.sheet && (own.sheet.disabled = true)"); await color("#a", "rgb(0, 0, 0)"); await screen.reload(); await screen.getByRole("button", { name: "브라우저", exact: true }).click(); await expect(view.locator("#a")).toBeVisible({ timeout: 20_000 }); await color("#a", "rgb(0, 0, 0)");
    await run("own.disabled = false, own.sheet && (own.sheet.disabled = false)"); await color("#a", "rgb(1, 1, 1)"); await color("#b", "rgb(2, 2, 2)");
  } finally { await stage.close(); await screen.context().close(); }
});

test("틀 밖에서 놓은 마우스도 뗀 것으로 알린다", async ({ page: screen }) => {
  test.setTimeout(60_000); const stage = await startStage();
  try {
    await stage.open(screen, `${address}/drag`); const view = drawn(screen); await expect(view.locator("#pad")).toBeVisible({ timeout: 20_000 }); const box = (await view.locator("#pad").boundingBox())!;
    // Playwright의 마우스는 누른 채 움직일 때 틀마다 끌기를 살피는데, 스크립트를 막은 틀에서는 그 답이 오지 않는다. 신호를 낱개로 보낸다.
    const cdp = await screen.context().newCDPSession(screen); const mouse = (type: string, x: number, y: number, held = 1): Promise<unknown> => cdp.send("Input.dispatchMouseEvent", { type: type as "mouseMoved", x, y, button: type === "mouseMoved" && !held ? "none" : "left", buttons: held, clickCount: type === "mouseMoved" ? 0 : 1 });
    const x = box.x + 50; const y = box.y + 50; await mouse("mouseMoved", x, y, 0); await mouse("mousePressed", x, y); await expect(view.locator("#state")).toHaveText("누름"); for (const [to, at] of [[x + 30, y - 60], [x, box.y - 40], [5, 5]]) await mouse("mouseMoved", to, at); await mouse("mouseReleased", 5, 5, 0); await expect(view.locator("#state")).toHaveText("뗌");
    // 창 밖에서 떼어 듣지 못했으면, 다시 들어와 움직일 때 뗀 것으로 본다.
    await mouse("mouseMoved", x, y, 0); await mouse("mousePressed", x, y); await expect(view.locator("#state")).toHaveText("누름"); await mouse("mouseMoved", x + 5, y + 5, 0); await expect(view.locator("#state")).toHaveText("뗌");
    // 맨 위로 굴리면 정확히 맨 위에 선다.
    await stage.service.open(1, `${address}/css`, 1); await expect(view.locator("#tall")).toBeAttached(); await screen.mouse.move(box.x + 50, box.y + 50); await screen.mouse.wheel(0, 700); await expect.poll(() => stage.remote().evaluate("scrollY")).toBeGreaterThan(300); await screen.mouse.wheel(0, -2_000); await expect.poll(() => stage.remote().evaluate("scrollY")).toBe(0);
  } finally { await stage.close(); }
});

test("이름표 안의 링크, 긴 모양과 스타일, 떼었다 붙인 요소, 늦게 온 그림이 원본과 같다", async ({ browser }) => {
  test.setTimeout(90_000); const stage = await startStage(); const screen = await phone(browser);
  try {
    await stage.open(screen, `${address}/parts`, "phone"); const view = drawn(screen); await expect(view.locator("#chart")).toBeVisible({ timeout: 20_000 }); const at = <T>(run: string): Promise<T> => stage.remote().evaluate(run) as Promise<T>;
    const drawnLine = await view.locator("#line").evaluate((el) => (el as SVGPathElement).getTotalLength()); expect(Math.abs(drawnLine - await at<number>("line.getTotalLength()"))).toBeLessThan(1); expect(await at<number>("line.getAttribute('d').length")).toBeGreaterThan(20_000);
    await expect(view.locator("#wide")).toHaveCSS("width", "210px"); await expect(view.locator("#wide")).toHaveCSS("background-image", /browser\/asset\//); await expect(view.locator("#photo")).toHaveJSProperty("naturalWidth", 1); await expect.poll(() => view.locator("#photo").evaluate((el: HTMLImageElement) => el.src.includes("/browser/asset/"))).toBe(true); 
    // 원격이 늦게 받은 그림도 화면에 보이기 전부터 제 크기로 자리를 잡는다.
    await expect.poll(() => at("slow.offsetHeight")).toBe(30); await expect.poll(() => view.locator("#slow").evaluate((el: HTMLElement) => el.offsetHeight)).toBe(30);
    // 그림을 받다가 회선이 끊기면 잠깐 뒤 다시 받는다.
    stage.refuse(1); await at("void (photo.src = '/away.png')"); await expect.poll(() => stage.refusals()).toBe(0); await expect.poll(() => view.locator("#photo").evaluate((el: HTMLImageElement) => el.src.includes("/browser/asset/") && el.naturalWidth)).toBe(1);
    await at("swap()"); await expect(view.locator("#moved")).toHaveText("바뀐 글"); await expect(view.locator("#moved")).toHaveClass("new");
    // 큰 그림을 계속 새로 만들어도 마지막 것이 보이고, 서버에는 이름만 남는다.
    await at("flood(40)"); await expect(view.locator("#board")).toHaveAttribute("title", "40"); await expect.poll(() => view.locator("#board").evaluate((el: HTMLImageElement) => el.src.includes("/browser/asset/") && el.naturalWidth)).toBe(200);
    const kept = [...(stage.service as any).sessions.values()][0].assets; expect([...kept.urls.values()].reduce((sum: number, url: any) => sum + url.length, 0)).toBeLessThan(20_000);
    // 이름표의 글은 체크하고, 그 안의 링크는 원격에서만 열린다.
    await view.locator("#words").tap(); await expect(view.locator("#agree")).toBeChecked(); await expect.poll(() => at("agree.checked")).toBe(true); await screen.waitForTimeout(200);
    await screen.evaluate(() => { const seen = window as any; const frame = document.querySelector<HTMLIFrameElement>("iframe.browser-page")!; frame.addEventListener("load", () => { seen.left = true; }); });
    await view.locator("#link").tap(); await expect(drawn(screen).locator("#card")).toHaveText("본문"); expect(await screen.evaluate(() => (window as any).left)).toBeUndefined();
  } finally { await stage.close(); await screen.context().close(); }
});

test("느린 회선에서도 큰 페이지를 한 번만 받아 끝낸다", async ({ browser }) => {
  // 1초에 250KB. 전체를 받는 데 10초 넘게 걸린다.
  test.setTimeout(120_000); const stage = await startStage(50, "", 250_000); const screen = await phone(browser);
  try {
    const from = Date.now(); await stage.open(screen, `${address}/big`, "phone"); await expect(drawn(screen).locator("#end")).toBeAttached({ timeout: 80_000 }); const took = Date.now() - from; const size = (): number => stage.received.filter((item) => item.type === "browser_mirror").reduce((sum, item) => sum + item.size, 0); const whole = size();
    console.log(`큰 페이지 ${Math.round(whole / 1_000)}KB를 ${took}ms에 받음`); expect(took).toBeGreaterThan(8_000);
    await screen.evaluate(() => { (window as any).kept = document.querySelector("iframe.browser-page:not(.waiting)"); }); await screen.waitForTimeout(8_000); expect(size() - whole).toBeLessThan(100_000); expect(await screen.evaluate(() => (window as any).kept === document.querySelector("iframe.browser-page:not(.waiting)"))).toBe(true);
    await stage.remote().evaluate("void (document.querySelector('#top').textContent = '바뀜')"); await expect(drawn(screen).locator("#top")).toHaveText("바뀜");
  } finally { await stage.close(); await screen.context().close(); }
});

test("지도처럼 휠을 쓰는 곳은 원격에서 돌리고, 글 위에서는 이 기기가 바로 굴린다", async ({ page: screen }) => {
  test.setTimeout(60_000); const stage = await startStage();
  try {
    await stage.open(screen, `${address}/map`); const view = drawn(screen); await expect(view.locator("#map")).toBeVisible({ timeout: 20_000 }); const map = (await view.locator("#map").boundingBox())!; const top = (): Promise<number> => view.locator("html").evaluate((el) => el.ownerDocument.defaultView!.scrollY);
    await screen.mouse.move(map.x + 100, map.y + 100); await screen.mouse.wheel(0, 120); await screen.mouse.wheel(0, 120); await expect(view.locator("#map")).toHaveText("240"); expect(await top()).toBe(0);
    await screen.waitForTimeout(600); await screen.mouse.move(map.x + 100, map.y + map.height + 60); await screen.mouse.wheel(0, 300); await expect.poll(top).toBeGreaterThan(200); await expect.poll(() => stage.remote().evaluate("scrollY")).toBeGreaterThan(200); await expect(view.locator("#map")).toHaveText("240");
  } finally { await stage.close(); }
});

test("누르는 순간 요소가 새것으로 바뀌어도 뗀 것이 전해진다", async ({ page: screen }) => {
  test.setTimeout(60_000); const stage = await startStage(150);
  try {
    await stage.open(screen, `${address}/swap`); const view = drawn(screen); await expect(view.locator("#pad")).toBeVisible({ timeout: 20_000 }); await screen.waitForTimeout(500);
    await view.locator("#pad").click(); await expect(view.locator("#ups")).toHaveText("1"); await expect(view.locator("#state")).toHaveText("뗌");
  } finally { await stage.close(); }
});
