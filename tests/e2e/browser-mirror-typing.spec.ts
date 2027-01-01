import http from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { drawn, startStage } from "./mirror-stage";

// 직접 그리기(#376)에서 글이 어디로 가는지. 채팅에 쓰던 글이 사이트로 가거나, 쓰던 칸을 잃으면 안 된다. 원격 브라우저, 서버, 화면이 모두 진짜다.
const page = (body: string): string => `<!doctype html><html><head><meta charset=utf-8><meta name=viewport content="width=device-width"><title>시험</title></head><body>${body}</body></html>`;
const PAGES: Record<string, string> = {
  "/editor": page(`<div id=memo contenteditable style="height:120px;width:300px;border:1px solid">가나다라</div><input id=query><p id=text>누를 곳</p><button id=find onclick="query.focus()">찾기</button>`),
  // 블록마다 편집하는 칸이 따로인 편집기
  "/blocks": page(`<div id=blocks></div><script>const add=(text)=>{const el=document.createElement('div');el.contentEditable=true;el.className='block';el.style.cssText='min-height:40px;border:1px solid';el.textContent=text;el.onkeydown=(e)=>{if(e.key==='Enter'){e.preventDefault();add('').focus()}};blocks.append(el);return el};add('')</script>`),
};
let site: http.Server; let address = "";
test.beforeAll(async () => { site = http.createServer((request, response) => void response.setHeader("content-type", "text/html; charset=utf-8").end(PAGES[request.url!] ?? page("없음"))); await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve)); address = `http://127.0.0.1:${(site.address() as AddressInfo).port}`; });
test.afterAll(() => { site.close(); });
const phone = async (browser: Browser): Promise<Page> => (await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 384, height: 800 }, deviceScaleFactor: 2 })).newPage();
// 채팅과 브라우저가 나란히 보이는 태블릿
const tablet = async (browser: Browser): Promise<Page> => (await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 1400, height: 900 } })).newPage();
const TOUCH_KEYS = "입력칸을 누른 뒤 여기에 쓰세요"; const CHAT = /질문을 입력하세요/;

test("컴퓨터에서 편집기를 다시 눌러도 한글이 조합되어 들어간다", async ({ page: screen }) => {
  test.setTimeout(60_000); const stage = await startStage(40);
  try {
    await stage.open(screen, `${address}/editor`); const memo = drawn(screen).locator("#memo"); await expect(memo).toBeVisible({ timeout: 20_000 }); const cdp = await screen.context().newCDPSession(screen);
    // 자모를 하나씩 쌓아 한 글자를 만든다. 조합하는 동안의 키는 모두 229로 온다.
    const compose = async (...steps: string[]): Promise<void> => {
      for (const text of steps) { await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", windowsVirtualKeyCode: 229, key: "Process" }); await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length }); }
      await cdp.send("Input.insertText", { text: steps.at(-1)! });
    };
    await memo.click({ position: { x: 250, y: 12 } }); await expect(screen.locator(".browser-keyboard")).toBeFocused(); await compose("ㅎ", "하", "한"); await expect(memo).toHaveText("가나다라한");
    await memo.click({ position: { x: 250, y: 12 } }); await expect(screen.locator(".browser-keyboard")).toBeFocused(); await compose("ㄱ", "그", "글"); await expect(memo).toHaveText("가나다라한글"); expect(await stage.remote().evaluate("memo.textContent")).toBe("가나다라한글");
    // 조합하던 채로 커서를 옮기면 옮기기 전 자리에 들어간다.
    await cdp.send("Input.imeSetComposition", { text: "끝", selectionStart: 1, selectionEnd: 1 }); await memo.click({ position: { x: 1, y: 12 } }); await expect(memo).toHaveText("가나다라한글끝"); await compose("앞"); await expect(memo).toHaveText("앞가나다라한글끝");
    // 다른 칸으로 옮기면 그 칸에 바로 쓴다.
    await drawn(screen).locator("#query").click(); await screen.keyboard.type("abc"); await expect.poll(() => stage.remote().evaluate("query.value")).toBe("abc"); await expect(drawn(screen).locator("#query")).toHaveValue("abc");
    // 편집기에 있다가 사이트가 칸으로 초점을 옮기면 따라간다.
    await memo.click(); await expect(screen.locator(".browser-keyboard")).toBeFocused(); await stage.remote().evaluate("query.focus()"); await expect(screen.locator("iframe.browser-page:not(.waiting)")).toBeFocused(); await screen.keyboard.type("d"); await expect.poll(() => stage.remote().evaluate("query.value")).toBe("abcd");
  } finally { await stage.close(); }
});

for (const [name, make] of [["컴퓨터", null], ["태블릿", tablet]] as const) test(`${name}에서 채팅에 쓰는 동안 페이지가 초점을 옮겨도 글은 채팅에만 들어간다`, async ({ browser, page: plain }) => {
  test.setTimeout(60_000); const stage = await startStage(); const screen = make ? await make(browser) : plain;
  try {
    await stage.open(screen, `${address}/editor`); const view = drawn(screen); await expect(view.locator("#memo")).toBeVisible({ timeout: 20_000 }); const chat = screen.getByPlaceholder(CHAT); const typed = (): Promise<unknown> => stage.remote().evaluate("[memo.textContent, query.value].join('|')");
    for (const [round, target] of ["memo", "query", "memo"].entries()) {
      // 페이지를 만진 바로 뒤에 채팅으로 옮겨 쓴다.
      if (make) await view.locator("#text").tap(); else await view.locator("#text").click();
      await chat.click(); await chat.fill(""); await screen.keyboard.type(`비밀 ${round} `); await stage.remote().evaluate(`${target}.focus()`); await screen.waitForTimeout(400); await screen.keyboard.type("이야기"); await stage.remote().evaluate("document.activeElement.blur()"); await screen.waitForTimeout(300); await screen.keyboard.type("!");
      await expect(chat).toHaveValue(`비밀 ${round} 이야기!`); await expect(chat).toBeFocused(); expect(await typed()).toBe("가나다라|"); await expect(screen.getByPlaceholder(TOUCH_KEYS)).toHaveCount(0);
    }
  } finally { await stage.close(); if (make) await screen.context().close(); }
});

test("휴대폰에서 블록 편집기에 오래 쓰고 줄을 바꿔도 입력칸이 닫히지 않는다", async ({ browser }) => {
  test.setTimeout(60_000); const stage = await startStage(); const screen = await phone(browser);
  try {
    await stage.open(screen, `${address}/blocks`, "phone"); const blocks = drawn(screen).locator(".block"); await expect(blocks.first()).toBeVisible({ timeout: 20_000 }); await blocks.first().tap(); const field = screen.getByPlaceholder(TOUCH_KEYS); const put = screen.getByRole("button", { name: "입력", exact: true });
    await expect(field).toBeFocused(); await field.fill("첫 줄"); await put.click(); await expect(blocks.first()).toHaveText("첫 줄"); await screen.waitForTimeout(3_500);
    await screen.getByRole("button", { name: "Enter", exact: true }).click(); await expect(blocks).toHaveCount(2); await screen.waitForTimeout(500); await expect(field).toBeVisible(); await field.fill("둘째 줄"); await put.click(); await expect(blocks.nth(1)).toHaveText("둘째 줄");
    // 사이트가 편집을 끝내면 저절로 연 것은 닫는다.
    await stage.remote().evaluate("document.activeElement.blur()"); await expect(field).toHaveCount(0);
  } finally { await stage.close(); await screen.context().close(); }
});

test("쓰는 도중에 연결이 끊겼다 이어져도 쓰던 칸과 글이 그대로다", async ({ browser }) => {
  test.setTimeout(60_000); const stage = await startStage(30); const screen = await phone(browser);
  try {
    await stage.open(screen, `${address}/editor`, "phone"); const query = drawn(screen).locator("#query"); await expect(query).toBeVisible({ timeout: 20_000 }); await query.tap(); await screen.keyboard.type("쓰던 "); await expect.poll(() => stage.remote().evaluate("query.value")).toBe("쓰던 ");
    await screen.evaluate(() => { (window as any).kept = document.querySelector("iframe.browser-page:not(.waiting)"); }); const asked = (): number => stage.sent.filter((item) => item.type === "browser_mirror" && item.on).length; const before = asked(); stage.cut(screen); await expect.poll(asked, { timeout: 20_000 }).toBeGreaterThan(before); await screen.waitForTimeout(1_000);
    expect(await screen.evaluate(() => (window as any).kept === document.querySelector("iframe.browser-page:not(.waiting)"))).toBe(true); await expect(query).toBeFocused(); await screen.keyboard.type("글"); await expect(query).toHaveValue("쓰던 글"); await expect.poll(() => stage.remote().evaluate("query.value")).toBe("쓰던 글");
    // 끊긴 동안 바뀐 것도 따라온다.
    await stage.remote().evaluate("void (document.querySelector('#text').textContent = '바뀜')"); await expect(drawn(screen).locator("#text")).toHaveText("바뀜");
  } finally { await stage.close(); await screen.context().close(); }
});
