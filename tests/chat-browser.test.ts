import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { isInsidePage, findBrowserExecutable } from "../src/server/services/browser-rules";
import { ChatBrowserService } from "../src/server/services/chat-browser";
import { CredentialVault } from "../src/server/services/credential-vault";
import type { BrowserState } from "../src/shared/browser";
import { closeLeftBrowsers, quietBrowser } from "./quiet-browser";

const executable = quietBrowser(findBrowserExecutable());
const PAGE = `<!doctype html><title>시험</title><h1>안녕</h1><label>아이디 <input name=id></label><label>비밀번호 <input type=password name=pw></label>
<button onclick="document.title='검색됨'">검색</button><button onclick="document.title='결제됨'">결제</button><button onclick="document.title=confirm('정말?')?'예':'아니요'">묻기</button>
<a href="/two" target=_blank>새 창</a><input type=number name=count value=1>`;

// JPEG 머리글에서 그림의 실제 크기를 읽는다.
function imageSize(data: string): string {
  const bytes = Buffer.from(data, "base64"); let at = 2;
  while (at < bytes.length) { const mark = bytes[at + 1]!; if (mark >= 0xc0 && mark <= 0xc2) return `${bytes.readUInt16BE(at + 7)}x${bytes.readUInt16BE(at + 5)}`; at += 2 + bytes.readUInt16BE(at + 2); }
  return "";
}

describe.skipIf(!executable)("WAM 브라우저 (#288, #289)", () => {
  let server: http.Server; let port = 0; let root = ""; let database: AppDatabase; let service: ChatBrowserService;
  const states: BrowserState[] = []; const frames: Array<{ data: string; width: number; height: number; still?: boolean; scrollY?: number; page?: string }> = [];
  // 외부 사이트처럼 다루게 하려고 이 컴퓨터로 이어지는 다른 이름을 쓴다.
  let external = ""; let local = ""; let internal = "";
  // Windows의 크롬은 0.0.0.0을 열지 않는다. 승인 판정은 운영체제와 상관없는 코드라 다른 곳에서 확인한다.
  const outside = it.skipIf(process.platform === "win32");
  let attachUrl = ""; let posted = 0; let gone = 0; let hold: Promise<void> | null = null; let asked: boolean[] = [];
  // 이만큼 보낸 뒤에는 받을 화면이 없다고 답한다.
  let room = Infinity;
  let wanted = true;
  const last = (): BrowserState => states.at(-1)!;
  const until = async (check: () => unknown): Promise<void> => { const late = new Error(`아직: ${check}`); await vi.waitFor(() => { if (!check()) throw late; }, { timeout: 8_000, interval: 30 }); };
  const ref = (content: unknown, name: string): string => new RegExp(`"${name}"[^\\n]*?\\[ref=(\\w+)\\]`).exec(String(content))![1];

  // 고른 탭이 보이고, 바뀐 화면이 오고, 누르면 받는지
  const drawsAndPresses = async (session: any, page: any): Promise<void> => {
    expect(session.page).toBe(page); expect(await page.evaluate(() => document.visibilityState)).toBe("visible");
    await page.evaluate(() => { document.body.innerHTML = "<button style='position:fixed;left:0;top:0;width:200px;height:200px' onclick='document.title=`눌림`'>0</button>"; let count = 0; setInterval(() => { document.querySelector("button")!.textContent = String(count += 1); }, 50); });
    const before = frames.length; await until(() => frames.length > before + 3);
    service.input(1, { kind: "mouse", type: "down", x: 50, y: 50, button: "left", clicks: 1 }); service.input(1, { kind: "mouse", type: "up", x: 50, y: 50, button: "left", clicks: 1 });
    await vi.waitFor(async () => expect(await page.title()).toBe("눌림"), { timeout: 5_000 });
  };

  // 사용자가 전에 계속 허용해 둔 것처럼 만든다.
  const permit = (chatId: number, site: string): void => { const inner = service as any; const projectId = inner.projectOf(chatId); const sites = inner.sitesOf(projectId);
    // 화면에서 계속 허용한 것처럼 그 로그인의 번호를 적고, 그 번호에 허용한다.
    const login = (sites.logins ??= {})[site] ??= randomUUID(); fs.mkdirSync(inner.profileDir(projectId), { recursive: true }); if (sites.imported?.[site]?.credential) sites.imported[site].login = login; inner.saveSites(projectId, sites); inner.grants.add(chatId, "site", `${projectId} ${site} ${login}`);
    // 꺼져 있으면 보관한 쿠키에도 그 번호가 있어야 같은 로그인이다. 켜져 있으면 끌 때 함께 적힌다.
    const { vault } = inner.dependencies; const id = vault.find("project", String(projectId), "browser", "session-cookies"); if (inner.sessions.has(projectId) || !id) return;
    void vault.withSecret(id, "test", async (text: string) => { const saved = JSON.parse(text); vault.put("project", String(projectId), "browser", "session-cookies", JSON.stringify({ ...saved, logins: { ...saved.logins, [site]: login } })); }); };
  const granted = (chatId: number): string[] => service.siteGrants(chatId).map(({ kind, target }) => `${kind} ${target}`);

  const create = (capacity = { cpuCores: 2, availableMemory: 8e9, cpuUsage: 0 }): ChatBrowserService => new ChatBrowserService({
    database, dataDir: root, ownUrls: ["http://127.0.0.1:1"], vault: new CredentialVault(database, root), capacity: () => capacity,
    attachEndpoint: () => attachUrl, executable: () => executable,
    transport: { browserFrame: (_ids, frame) => { frames.push(frame); return frames.length < room; }, browserState: (state) => { states.push(state); }, browserMirror: () => undefined, mirrorRoom: () => false, framesWanted: () => wanted },
  });

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.url?.startsWith("/missing.json")) { response.statusCode = 404; return void response.end("{}"); }
      // 휴대폰용 페이지를 따로 두는 사이트. 폼을 보낸 횟수도 센다(#370).
      if (request.url?.startsWith("/sniff")) {
        if (request.method === "POST") posted += 1;
        // 두 번째부터는 새 문서를 주지 않는 주소
        if (request.url === "/sniff?gone" && (gone += 1) > 1) { response.statusCode = 204; return void response.end(); }
        if (request.url?.startsWith("/sniff?slow") && hold) { const go = hold; hold = null; asked.push(true); void go.then(() => { if (!response.destroyed) response.end("<title>늦게 온 것</title><body style=\"height:9000px\">"); }); return; }
        const phone = /Android.*Mobile/.test(String(request.headers["user-agent"])); asked.push(phone);
        return void response.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>${phone ? "휴대폰용" : "PC용"}</title><form method="post" action="/sniff#a"><input name="memo"><input type="date" aria-label="날짜"></form><a href="/sniff?new" target="_blank">새 창</a> <button onclick="window.open('/sniff?step1')">이어진 창</button><script>window.first = innerWidth; window.route = location.hash; if (!location.hash) history.replaceState(null, "", "#/");</script>`);
      }
      if (request.url === "/inner") return void response.end(`<body style="margin:0"><button id=pay style="position:absolute;left:10px;top:20px;width:80px;height:30px">결제</button>`);
      // 안쪽 틀이 두 겹이고, 가장 안쪽은 다른 사이트라 따로 도는 프로세스에 있다(#342).
      if (request.url === "/frames") return void response.end(`<title>바깥</title><body style="margin:0"><script>onmessage = (event) => { document.title = event.data; }</script><iframe src="/middle" style="position:absolute;left:120px;top:90px;width:500px;height:400px;border:3px solid"></iframe>`);
      if (request.url === "/middle") return void response.end(`<body style="margin:0"><button onclick="top.postMessage('가운데', '*')">가운데 단추</button><iframe src="http://localhost:${port}/deep" style="position:absolute;left:70px;top:60px;width:300px;height:200px;border:0"></iframe>`);
      if (request.url === "/deep") return void response.end(`<body style="margin:0"><input aria-label="카드 번호"><button style="position:absolute;left:40px;top:80px" onclick="top.postMessage('안쪽 ' + document.querySelector('input').value, '*')">안쪽 단추</button>`);
      if (request.url === "/covered") return void response.end(`<title>그대로</title><body style="margin:0"><button style="width:200px;height:60px" onclick="document.title='검색됨'">검색</button><div style="position:absolute;left:0;top:0;width:200px;height:60px" onclick="document.title='결제됨'"></div>`);
      // 절반으로 줄인 다른 사이트의 틀, 가운데에 결제 단추가 있는 큰 상자, 두 줄로 꺾인 링크
      if (request.url === "/scaled") return void response.end(`<title>그대로</title><body style="margin:0"><script>onmessage = (event) => { document.title = event.data; }</script><iframe src="http://localhost:${port}/grid" style="position:absolute;left:40px;top:30px;width:600px;height:400px;border:4px solid;transform:scale(.5);transform-origin:0 0"></iframe>`);
      if (request.url === "/grid") return void response.end(`<body style="margin:0">${[0, 1, 2, 3].map((n) => `<button style="position:absolute;left:${n * 140}px;top:${n * 90}px;width:130px;height:80px" onclick="top.postMessage('칸${n}', '*')">칸${n}</button>`).join("")}`);
      if (request.url === "/box") return void response.end(`<title>그대로</title><body style="margin:0"><section role="region" aria-label="안내 상자" style="position:relative;width:400px;height:200px"><p>${"긴 설명 ".repeat(60)}</p><button style="position:absolute;left:150px;top:70px;width:100px;height:60px" onclick="document.title='결제됨'">결제</button></section>`);
      if (request.url === "/wrapped") return void response.end(`<title>그대로</title><body style="margin:0;width:300px;font:20px/30px monospace"><span style="display:inline-block;width:230px"></span><a href="#" onclick="document.title='링크';return false">가나 다라마바사아</a>`);
      // 자기 상태만 믿고 그리는 편집기. 실제 입력 이벤트가 없으면 바뀐 글을 되돌린다.
      if (request.url === "/editor") return void response.end(`<title>편집기</title><div role="textbox" aria-label="본문" contenteditable style="min-height:40px">옛글</div><input aria-label="잠긴 칸" readonly value="그대로">
        <script>const box = document.querySelector("div"); let state = "옛글"; box.addEventListener("beforeinput", (event) => { event.preventDefault(); state = event.inputType === "insertText" ? event.data : ""; box.textContent = state; }); box.addEventListener("input", () => { box.textContent = state; });</script>`);
      // 위험한 이름이 고른 요소나 그 바깥에만 있는 항목
      if (request.url === "/names") return void response.end(`<title>그대로</title><ul><li aria-label="첫 상품" onclick="document.title='결제됨'"><strong>10,000원</strong> <em>결제하기</em></li></ul><div role="button" aria-label="계정 삭제" onclick="document.title='삭제됨'" style="width:40px"><span>X</span></div><div onclick="document.title='송금됨'" title="송금" style="width:60px"><b role="img" aria-label="화살표">→</b></div><button onclick="document.title='넘김'">다음 쪽</button>`);
      if (request.url === "/label") return void response.end(`<title>칸</title><label for="pw">로그인 키</label><input id="pw" type="password"><label for="tel">연락처</label><input id="tel" oninput="const d = this.value.replace(/\\D/g, ''); this.value = d.slice(0,3) + '-' + d.slice(3,7) + '-' + d.slice(7)">`);
      // 초점을 놓아주지 않는 알림 창. 안쪽 틀의 칸을 골라도 바깥 창이 초점을 가져간다.
      if (request.url === "/trap") return void response.end(`<title>창</title><input aria-label="검색어"><iframe src="http://localhost:${port}/deep" style="display:block;width:300px;height:150px"></iframe><div role="dialog"><textarea aria-label="메모">원래 메모</textarea></div><script>const memo = document.querySelector("textarea"); const keep = () => { if (document.activeElement !== memo) memo.focus(); }; document.addEventListener("focusin", keep); window.addEventListener("blur", () => setTimeout(keep)); memo.focus();</script>`);
      if (request.url === "/keys") return void response.end(`<title>그대로</title><form onsubmit="document.title='조회됨';return false"><input id="word" aria-label="낱말"><button>조회</button><button id="drop" type="button" onclick="document.title='결제됨'">결제</button></form><iframe title="댓글" src="http://localhost:${port}/reply"></iframe><script>onmessage = (event) => { document.title = event.data; }</script>`);
      if (request.url === "/reply") return void response.end(`<button onclick="top.postMessage('후원됨', '*')">후원하기</button>`);
      if (request.url === "/fields") return void response.end(`<title>칸</title><input id="sum" aria-label="금액" value="-100" onbeforeinput="event.preventDefault()"><input id="key" aria-label="열쇠" onfocus="this.type='password'">`);
      // 결제 단추가 있는 화면들. shift()는 상품이 바뀌는 것이다.
      const scenes: Record<string, string> = {
        plain: `${["글 삭제", "보내기", "게시", "주문 취소"].map((name) => `<button class="x">${name}</button>`).join("")}<button class="x"><svg width="20" height="20"></svg></button><a href="#" class="x">주문 내역</a><a href="#" class="x">고속 충전기 65W</a><label class="x"><input type="radio">계좌이체 결제</label>`,
        fares: `${["10:00 제주행", "11:00 부산행"].map((name) => `<div class="flight"><h3 class="w">${name}</h3><div class="fares"><div class="fare">일반석 50,000원 <button class="x">구매</button></div><div class="fare">비즈니스 90,000원 <button class="x">구매</button></div></div></div>`).join("")}`,
        order: `<h1>주문서</h1><div><p>합계 <b id="price">12,000원</b> · 남은 시간 <i id="tick">600</i>초</p><button class="x">결제하기</button></div><script>let n = 600; setInterval(() => { tick.textContent = --n; }, 100)</script>`,
        goods: `<style>.x:hover .a,.x:not(:hover) .b,.card:hover .x .a{display:none} .card:hover .x .b{display:inline} section{height:600px}</style>${[1, 2, 3].map((n) => `<section class="card"><h2>상품 ${n}</h2><button class="x" id="go${n}" style="width:120px"><span class="a">구매하기</span><span class="b">→</span></button></section>`).join("")}`,
        late: `<h1>운동화</h1><button class="x" style="width:100px" onmouseenter="this.textContent='구매하기'" onmouseleave="this.textContent='89,000원'">89,000원</button>`,
        checkout: `<h1>주문서</h1><div><b>총 결제금액</b> <b id="price">12,000원</b></div><div><p>위 주문 내용을 확인하였으며, 결제에 동의합니다.</p><button class="x">결제하기</button></div><footer>사업자번호 123-45-67890</footer>`,
        bare: `<h1>항공권</h1>Total <b id="price">KRW 120,000</b> <button class="x">Submit payment</button><footer>대표 홍길동</footer>`,
        tip: `<style>.tip{display:none} .goods:hover .tip{display:block}</style><div class="goods"><b>운동화 89,000원</b><p class="tip">무료 배송</p><button class="x">구매하기</button></div>`,
        submit: `<h1>주문서</h1><input type="submit" class="x" id="price" value="12,000원 결제하기">`,
        // 남은 시간을 칸마다 나눠 적고, 요금표에 같은 금액이 여럿 있고, 접힌 긴 약관이 합계와 단추 사이에 있다.
        deal: `<style>.clock{display:flex}</style><p>월간 9,900원 / 연간 99,000원</p><div class="clock"><b>02</b>:<b>13</b>:<b id="tick">10</b></div><p>장소 안내</p><p>결제 금액 <b id="price">9,900원</b></p><details><summary>약관</summary>${"제1조 이 약관은 계약에 적용합니다. ".repeat(150)}</details><button class="x">결제하기</button><script>let n = 10; setInterval(() => { tick.textContent = String(10 + ++n % 50); }, 100)</script>`,
        essay: `<article>${"긴 상품 설명입니다. ".repeat(900)}<p>합계 <b id="price">12,000원</b></p></article><button class="x">결제하기</button>`,
        // 합계 뒤에 적립금이 여럿 있고, 배송 방법은 이름표와 칸의 이름으로 두 번 읽힌다.
        points: `<p>총 결제금액 <b id="price">52,000원</b></p><label><input type="radio" name="ship">새벽배송 5,000원</label><label><input type="radio" name="ship">일반배송 3,000원</label><ul><li>구매적립 520원</li><li>리뷰적립 150원</li><li>추가적립 1,040원</li><li>최대 5,000원</li></ul><p>${"약관에 동의합니다. ".repeat(20)}</p><button class="x">결제하기</button>`,
        drift: `<p>낼 돈 <b id="price">52,000원</b></p><ul id="list">${["구매적립 520원", "리뷰적립 150원", "추가적립 1,040원", "카드적립 300원", "등급적립 700원"].map((text) => `<li>${text}</li>`).join("")}</ul><p>${"약관에 동의합니다. ".repeat(60)}</p><button class="x">결제하기</button>`,
        editor: `<div id="memo" contenteditable>결제 모듈 배포했습니다</div><div contenteditable>상품 안내 12,000원 <button class="x" contenteditable="false">결제하기</button></div>`,
        veil: `<h1>운동화 89,000원</h1><button class="x">구매하기</button><div id="veil" style="position:fixed;inset:0"></div>`,
        enter: `<input id="money" aria-label="충전 금액" value="50000" onkeydown="if (event.key === 'Enter') document.title = '눌림'">`,
        pay: `<input id="sum" aria-label="금액" value="10000"><button class="x">송금하기</button>`,
        card: `<input id="no" name="cardnumber" autocomplete="cc-number"><label for="cvc">CVC</label><input id="cvc" name="cvc"><input id="owner" autocomplete="cc-name"><input id="code" type="password" name="cvv2"><label for="sms">인증번호</label><input id="sms" value="777"><label for="mail">비밀번호를 찾을 이메일</label><input id="mail"><label for="long">카드번호</label><input id="long" value="5555" style="-webkit-text-security: circle !important"><input id="pw" type="password" aria-label="결제 비밀번호"><button class="x">결제하기</button>`,
      };
      const scene = scenes[request.url?.split("/scene/")[1] ?? ""];
      // doctype이 없으면 크롬이 :hover를 링크에만 맞춰, 실제 사이트와 다르게 움직인다.
      if (scene) return void response.end(`<!doctype html><title>그대로</title>${scene}<script>window.shift ??= () => { const names = [...document.querySelectorAll(".w")]; names.forEach((item, index) => { item.textContent = index ? names[index - 1].dataset.was : "새 항목"; }); }; for (const item of document.querySelectorAll(".w")) item.dataset.was = item.textContent; document.addEventListener("click", (event) => { if (event.target.closest(".x")) document.title = "눌림"; })</script>`);
      if (request.url === "/menu") return void response.end(`<title>그대로</title><div id="menu" role="menu" tabindex="0" aria-label="옵션" aria-activedescendant="m1"><div role="menuitem" id="m0">수정</div><div role="menuitem" id="m1">바로 구매</div></div><div id="plain" role="menu" tabindex="0" aria-label="옵션"><div role="menuitem">바로 구매</div></div><input id="palette" aria-label="명령" aria-activedescendant="p1"><div role="listbox"><div role="option" id="p0">설정 열기</div><div role="option" id="p1">송금하기</div></div><form onsubmit="return false"><button>파일 첨부</button><textarea id="chat" aria-label="내용"></textarea><button>결제하기</button></form><form onsubmit="document.title='찾음';return false"><input id="find" aria-label="검색어"><button>조회</button></form><script>document.addEventListener("keydown", (event) => { if (event.key === "Enter" && event.target.id !== "find") document.title = "실행됨"; })</script>`);
      if (request.url === "/range") return void response.end(`<title>막대</title><body style="margin:0"><input type="range" min="0" max="100" style="position:absolute;left:0;top:10px;width:400px;height:20px;margin:0">`);
      if (request.url === "/text") return void response.end(`<title>글</title><p style="margin:20px;font:20px/30px monospace;width:400px">가나다라마바사아자차카타파하</p>`);
      if (request.url === "/list") return void response.end(`<title>목록</title><button onclick="document.title='첫째'">첫째</button>`);
      if (request.url === "/broken") return void response.end(`<!doctype html><meta name=viewport content="width=device-width"><title>오류</title><style>body{margin:0}@media(max-width:600px){h1{color:red}}</style>
        <main class="cart wide extra"><h1>장바구니</h1><input class=card value="4111 1111" style="display:block;width:200px;height:30px"></main><iframe src="/inner" style="position:absolute;left:50px;top:200px;width:300px;height:200px;border:5px solid"></iframe>
        <script>for (let i = 0; i < 3; i++) console.error("같은 오류"); fetch("/missing.json?token=SECRET"); setTimeout(() => { throw new Error("계산 실패 " + location.origin + "/app.js?token=SECRET:10:5"); })</script>`);
      if (request.url === "/login") response.setHeader("set-cookie", "session=abc; HttpOnly");
      if (request.url?.startsWith("/alert")) return void response.end(`<title>끝</title><script>alert("${request.url}")</script><p>확인 뒤</p>`);
      response.end(request.url === "/who" ? `<p>쿠키 ${request.headers.cookie ?? "없음"}</p>` : PAGE);
    }).listen(0, "0.0.0.0");
    await new Promise((resolve) => server.once("listening", resolve));
    port = (server.address() as { port: number }).port;
    // 끊긴 어댑터의 주소(169.254)는 브라우저가 열지 않는다.
    const address = Object.values(os.networkInterfaces()).flatMap((items) => items ?? []).find((item) => item.family === "IPv4" && !item.internal && !item.address.startsWith("169.254."))?.address;
    local = `http://127.0.0.1:${port}`; external = `http://0.0.0.0:${port}`; internal = address ? `http://${address}:${port}` : "";
    root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-browser-"));
    database = openDatabase({ dataDir: root } as AppConfig);
    database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')");
    database.exec("INSERT INTO projects(id, name, path) VALUES (1, 'a', '/tmp/a'), (2, 'b', '/tmp/b')");
    database.exec("INSERT INTO chats(id, project_id, provider, title, tmux_name) VALUES (1, 1, 'claude', 'a', 't1'), (2, 2, 'codex', 'b', 't2'), (3, 1, 'grok', 'c', 't3')");
    service = create();
  });
  afterEach(async () => { await service.close(1); await service.close(2); database.prepare("DELETE FROM chat_grants").run(); states.length = 0; frames.length = 0; room = Infinity; });
  afterAll(async () => {
    const folder = path.join(root, "browser-profiles");
    try { await service.shutdown(); } finally { if (fs.existsSync(folder)) await closeLeftBrowsers(fs.readdirSync(folder).map((name) => path.join(folder, name))); }
    server.close(); database.close(); fs.rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it("화면을 보내고 사용자의 누르기와 글자를 전달하며, 에이전트에게는 비밀번호를 가린다", async () => {
    await service.open(1, local, 1);
    await service.view(1, { width: 800, height: 600, scale: 1 });
    await until(() => frames.length);
    expect(frames[0]).toMatchObject({ width: 800, height: 600 });
    const click = (x: number, y: number): void => { for (const type of ["down", "up"] as const) service.input(1, { kind: "mouse", type, x, y, button: "left", clicks: 1 }); };
    const box = await (service as any).sessions.get(1).page.locator("[name=pw]").boundingBox();
    click(box.x + 5, box.y + 5);
    service.input(1, { kind: "text", text: "SECRET한글" });
    await until(async () => true);
    await (service as any).sessions.get(1).inputQueue;
    expect(await (service as any).sessions.get(1).page.inputValue("[name=pw]")).toBe("SECRET한글");
    const result = await service.agentRead(1, true);
    expect(JSON.stringify({ ...result, image: null })).not.toContain("SECRET");
    expect(result.content).toContain("안녕");
    expect(result.image!.mimeType).toBe("image/jpeg");
  }, 30_000);

  it("개발 화면은 바로 조작하고 확인창에도 답한다", async () => {
    const opened = await service.agentOpen(1, local);
    expect((await service.agentAct(1, { action: "click", ref: ref(opened.content, "결제") })).title).toBe("결제됨");
    const asked = await service.agentAct(1, { action: "click", ref: ref(opened.content, "묻기") });
    expect(asked).toMatchObject({ status: "dialog", dialog: { message: "정말?" } });
    expect((await service.agentAct(1, { action: "accept_dialog" })).title).toBe("예");
  }, 30_000);

  it("안쪽 틀의 글도 읽고, 여러 겹 안의 단추와 입력칸도 제자리를 누른다 (#342)", async () => {
    await service.agentOpen(1, `${local}/frames`);
    let content = "";
    await vi.waitFor(async () => { content = String((await service.agentRead(1, false)).content); if (!content.includes("안쪽 단추")) throw new Error(content); }, { timeout: 8_000, interval: 200 });
    // 제목은 안쪽에서 보낸 알림을 받은 뒤에 바뀐다.
    const titled = (title: string): Promise<void> => vi.waitFor(async () => expect((await service.agentRead(1, false)).title).toBe(title), { timeout: 5_000 });
    await service.agentAct(1, { action: "click", ref: ref(content, "가운데 단추") }); await titled("가운데");
    await service.agentAct(1, { action: "type", ref: ref(content, "카드 번호"), text: "1234" });
    await service.agentAct(1, { action: "click", ref: ref(content, "안쪽 단추") });
    await titled("안쪽 1234");
  }, 40_000);

  it("다른 요소가 가린 단추는 누르지 않는다 (#342)", async () => {
    const opened = await service.agentOpen(1, `${local}/covered`);
    await expect(service.agentAct(1, { action: "click", ref: ref(opened.content, "검색") })).rejects.toThrow("가리고");
    expect((await service.agentRead(1, false)).title).toBe("그대로");
  }, 40_000);

  it("화면을 다시 읽어도 앞에서 받은 번호가 다른 요소를 가리키지 않는다 (#342)", async () => {
    const opened = await service.agentOpen(1, `${local}/list`); const first = ref(opened.content, "첫째");
    const { page } = (service as any).sessions.get(1);
    await page.evaluate(() => { const added = document.createElement("button"); added.textContent = "새것"; added.onclick = () => { document.title = "새것"; }; document.body.prepend(added); });
    const again = await service.agentRead(1, false);
    expect(ref(again.content, "첫째")).toBe(first); expect(ref(again.content, "새것")).not.toBe(first);
    expect((await service.agentAct(1, { action: "click", ref: first })).title).toBe("첫째");
    await page.evaluate(() => { for (const item of document.querySelectorAll("button")) if (item.textContent === "첫째") item.remove(); });
    await service.agentRead(1, false);
    await expect(service.agentAct(1, { action: "click", ref: first })).rejects.toThrow("화면에 없습니다");
  }, 40_000);

  it("줄여 놓은 틀 안의 단추와 두 줄로 꺾인 링크도 제자리를 누른다 (#342)", async () => {
    await service.agentOpen(1, `${local}/scaled`); let content = "";
    await vi.waitFor(async () => { content = String((await service.agentRead(1, false)).content); if (!content.includes("칸3")) throw new Error(content); }, { timeout: 8_000, interval: 200 });
    for (const name of ["칸3", "칸1"]) {
      await service.agentAct(1, { action: "click", ref: ref(content, name) });
      await vi.waitFor(async () => expect((await service.agentRead(1, false)).title).toBe(name), { timeout: 5_000 });
    }
    const wrapped = await service.agentOpen(1, `${local}/wrapped`);
    expect((await service.agentAct(1, { action: "click", ref: ref(wrapped.content, "가나 다라마바사아") })).title).toBe("링크");
  }, 60_000);

  outside("큰 상자를 골라도 그 자리에서 실제로 눌리는 단추의 이름으로 승인을 받는다 (#342)", async () => {
    const opened = await service.agentOpen(1, `${external}/box`);
    const act = service.agentAct(1, { action: "click", ref: ref(opened.content, "안내 상자") });
    await until(() => last().approval?.kind === "site"); service.decide(1, last().approval!.id, true, 1);
    await until(() => last().approval?.kind === "action"); expect(JSON.stringify(last().approval)).toContain("결제");
    service.decide(1, last().approval!.id, false, 1); expect(await act).toMatchObject({ status: "denied" });
    expect((await service.agentRead(1, false)).title).toBe("그대로");
  }, 40_000);

  outside("결제라는 이름이 고른 요소나 그 바깥에만 있어도 승인을 받는다 (#342)", async () => {
    const opened = await service.agentOpen(1, `${external}/names`); const content = String(opened.content); let site = true;
    for (const [name, risky] of [["첫 상품", "결제하기"], ["화살표", "송금"]]) {
      const act = service.agentAct(1, { action: "click", ref: ref(content, name) });
      if (site) { await until(() => last().approval?.kind === "site"); service.decide(1, last().approval!.id, true, 1); site = false; }
      await until(() => last().approval?.kind === "action"); expect(last().approval!.summary).toContain(risky);
      service.decide(1, last().approval!.id, false, 1); expect(await act).toMatchObject({ status: "denied" });
    }
    expect((await service.agentAct(1, { action: "click", ref: ref(content, "계정 삭제") })).title).toBe("삭제됨");
    expect((await service.agentAct(1, { action: "click", ref: ref(content, "다음 쪽") })).title).toBe("넘김");
  }, 60_000);

  outside("이름표를 골라도 비밀번호 칸에는 넣지 않고, 모양만 다른 값은 넣은 것으로 본다 (#342)", async () => {
    const opened = await service.agentOpen(1, `${external}/label`); const { page } = (service as any).sessions.get(1);
    const id = async (selector: string): Promise<string> => { const { handle, frame } = await page.locator(selector).resolve(2_000); const { node } = await handle.session.send("DOM.describeNode", { objectId: handle.objectId }); return page.refOf(frame, node.backendNodeId); };
    const typing = service.agentAct(1, { action: "type", ref: await id("label[for=pw]"), text: "hunter2" }); typing.catch(() => undefined);
    await until(() => last().approval?.kind === "site"); service.decide(1, last().approval!.id, true, 1);
    await expect(typing).rejects.toThrow("직접 입력"); expect(await page.inputValue("#pw")).toBe("");
    for (const text of ["010-1234-5678", "01012345678"]) { await service.agentAct(1, { action: "type", ref: await id("label[for=tel]"), text }); expect(await page.inputValue("#tel")).toBe("010-1234-5678"); }
    expect(opened).toBeTruthy();
  }, 60_000);

  it("다른 창이 초점을 가져가면 그 창의 칸을 바꾸지 않는다 (#342)", async () => {
    await service.agentOpen(1, `${local}/trap`); let content = ""; const { page } = (service as any).sessions.get(1);
    await vi.waitFor(async () => { content = String((await service.agentRead(1, false)).content); if (!content.includes("카드 번호")) throw new Error(content); }, { timeout: 8_000, interval: 200 });
    for (const name of ["검색어", "카드 번호"]) {
      const done = await service.agentAct(1, { action: "type", ref: ref(content, name), text: "hello" }).then(() => "넣음", (error: Error) => error.message);
      expect(await page.inputValue("textarea")).toBe("원래 메모"); if (name === "검색어") expect(done).toContain("초점을 가져가");
    }
  }, 60_000);

  // 새 화면처럼, 계속 허용한다고 보여 준 카드면 keep을 함께 보낸다.
  const allow = async (kind: "site" | "action", yes = true): Promise<string> => { await until(() => last().approval?.kind === kind); const { id, summary, keep } = last().approval!; service.decide(1, id, yes, 1, keep); return summary; };
  // 이 프로젝트의 허용과 로그인 표시를 적는 파일
  const sitesFile = (): string => path.join(root, "browser-profiles", "project-1", "wam-sites.json");
  // 그 파일에만 쓰지 못하게 한다.
  const breakSaving = () => { const rename = fs.renameSync; return vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { if (to === sitesFile()) throw new Error("디스크가 가득 찼습니다"); rename(from, to); }); };
  // 시험 화면의 요소를 읽기 결과의 번호로 바꾼다.
  const refAt = async (page: any, selector: string, index = 0): Promise<string> => {
    await page.evaluate(([where, at]: [string, number]) => { document.querySelectorAll(".pick").forEach((item) => item.classList.remove("pick")); document.querySelectorAll(where)[at].classList.add("pick"); }, [selector, index]);
    const { handle, frame } = await page.locator(".pick").resolve(2_000);
    const { node } = await handle.session.send("DOM.describeNode", { objectId: handle.objectId }); return page.refOf(frame, node.backendNodeId);
  };
  // 사이트를 허용받은 채팅으로 화면을 연다.
  const openScene = async (scene: string): Promise<{ page: any; session: any; click: (selector: string, index?: number) => Promise<any> }> => {
    await service.agentOpen(1, `${external}/scene/${scene}`); const session = (service as any).sessions.get(1); permit(1, "0.0.0.0"); const { page } = session;
    return { page, session, click: async (selector, index) => { const result = await service.agentAct(1, { action: "click", ref: await refAt(page, selector, index) }); return result.status ?? result.title; } };
  };

  outside("삭제·보내기·아이콘·결제 수단은 묻지 않고 누르고, 결제 단추만 묻는다 (#346)", async () => {
    const { page, click } = await openScene("plain");
    for (let index = 0; index < 8; index += 1) { await page.evaluate(() => { document.title = "그대로"; }); expect(await click(".x", index), String(index)).toBe("눌림"); }
    const pay = await openScene("pay"); const act = pay.click(".x"); expect(await allow("action", false)).toContain("송금하기"); expect(await act).toBe("denied"); expect(await pay.page.title()).toBe("그대로");
  }, 60_000);

  outside("남은 시간이 바뀌어도 허용하면 누르고, 상품이나 금액이 바뀌었으면 다시 묻는다 (#346)", async () => {
    let { page, click } = await openScene("order"); let act = click(".x"); expect(await allow("action")).toContain("12,000원"); expect(await act).toBe("눌림");
    ({ page, click } = await openScene("order")); act = click(".x"); await until(() => last().approval?.kind === "action"); const { id } = last().approval!;
    await page.evaluate(() => { document.querySelector("#price")!.textContent = "92,000원"; }); service.decide(1, id, true, 1);
    await until(() => last().approval && last().approval!.id !== id); expect(last().approval!.summary).toContain("92,000원");
    // 앞의 카드를 두 번 누른 것이 새 카드의 허용이 되지 않는다.
    expect(() => service.decide(1, last().approval!.id, true, 1)).toThrow("다시 눌러 주세요"); expect(await page.title()).toBe("그대로");
    await allow("action", false); expect(await act).toBe("denied");
    ({ page, click } = await openScene("fares")); act = click(".x"); await until(() => last().approval?.kind === "action"); expect(last().approval!.summary).toContain("10:00 제주행");
    await page.evaluate(() => { document.querySelector(".w")!.textContent = "11:00 부산행"; }); service.decide(1, last().approval!.id, true, 1);
    await until(() => last().approval?.summary.includes("11:00 부산행")); await allow("action", false); expect(await act).toBe("denied");
  }, 60_000);

  outside("단추와 떨어진 합계도 카드에 적고, 허용하기 전에 바뀌면 다시 묻는다 (#346)", async () => {
    for (const [scene, before, after] of [["checkout", "12,000원", "92,000원"], ["bare", "KRW 120,000", "KRW 920,000"], ["points", "총 결제금액 52,000원", "152,000원"]]) {
      const { page, click } = await openScene(scene); const act = click(".x"); await until(() => last().approval?.kind === "action"); const { id, summary } = last().approval!; expect(summary).toContain(before);
      await page.evaluate((text: string) => { document.querySelector("#price")!.textContent = text; }, after); service.decide(1, id, true, 1);
      await until(() => last().approval && last().approval!.id !== id); expect(last().approval!.summary).toContain(after); await allow("action", false); expect(await act).toBe("denied"); expect(await page.title()).toBe("그대로");
    }
    // 단추 자신의 글에 적힌 금액도 견준다.
    { const { page, click } = await openScene("submit"); const act = click(".x"); await until(() => last().approval?.kind === "action"); const { id } = last().approval!;
      await page.evaluate(() => { (document.querySelector("#price") as HTMLInputElement).value = "92,000원 결제하기"; }); service.decide(1, id, true, 1);
      await until(() => last().approval && last().approval!.id !== id); expect(last().approval!.summary).toContain("92,000원"); await allow("action", false); expect(await act).toBe("denied"); }
    for (const [scene, before, after] of [["deal", "9,900원", "99,000원"], ["essay", "12,000원", "92,000원"]]) {
      const { page, click } = await openScene(scene); const act = click(".x"); await until(() => last().approval?.kind === "action"); const { id, summary } = last().approval!; expect(summary, scene).toContain(before);
      await page.evaluate((text: string) => { document.querySelector("#price")!.textContent = text; }, after); service.decide(1, id, true, 1);
      await until(() => last().approval && last().approval!.id !== id); expect(last().approval!.summary, scene).toContain(after);
      // 새 카드는 잠시 허용을 받지 않는다. 그 뒤로는 시간만 흐르므로 한 번에 눌린다.
      await new Promise((resolve) => setTimeout(resolve, 800)); await allow("action"); expect(await act, scene).toBe("눌림");
    }
    // 편집기에 적은 글은 단추의 이름이 아니다.
    { const { page } = await openScene("editor"); await page.locator("#memo").focus(); await service.agentRead(1, false); expect(await service.agentAct(1, { action: "press", key: "Enter" })).toMatchObject({ url: expect.any(String) }); }
    // 편집 영역 안에 있어도 단추는 단추다.
    { const { page, click } = await openScene("editor"); const act = click(".x"); expect(await allow("action", false)).toContain("결제하기"); expect(await act).toBe("denied"); expect(await page.title()).toBe("그대로"); }
    // 양식이 없는 칸의 Enter는 칸의 이름으로 짐작한다.
    { const { page } = await openScene("enter"); await page.locator("#money").focus(); await service.agentRead(1, false); const act = service.agentAct(1, { action: "press", key: "Enter" }); expect(await allow("action", false)).toContain("50000"); expect(await act).toMatchObject({ status: "denied" }); expect(await page.title()).toBe("그대로"); }
    // 마우스를 올리면 안내가 뜨는 상품은 한 번만 묻는다.
    const { click } = await openScene("tip"); const act = click(".x"); expect(await allow("action")).toContain("89,000원"); expect(await act).toBe("눌림");
  }, 60_000);

  outside("마우스를 올리면 글이 바뀌는 결제 단추도 묻는다 (#346)", async () => {
    let { page, click } = await openScene("goods");
    // 마우스가 같은 카드에 있거나, 화면이 밀려 마우스 밑으로 들어와도 묻는다.
    for (const selector of ["#go1", "h2", "#go1", "#go2", "#go3"]) { const act = click(selector); if (selector !== "h2") expect(await allow("action", false), selector).toContain("구매하기"); expect(await act).toBe(selector === "h2" ? "그대로" : "denied"); }
    expect(await page.title()).toBe("그대로");
    // 허용하면 올려서 글이 바뀌어도 다시 묻지 않고 누른다.
    const once = click("#go2"); await allow("action"); expect(await once).toBe("눌림");
    ({ page, click } = await openScene("late")); const act = click(".x"); expect(await allow("action")).toContain("구매하기"); expect(await act).toBe("눌림");
  }, 60_000);

  outside("늦게 받은 허용은 물었던 단추와 그때의 금액에만 쓴다 (#346)", async () => {
    // 요청이 먼저 돌아간 뒤에 허용하고, 사이에 다른 일을 한 다음 다시 부른다.
    const late = async (scene: string, between: (page: any, again: () => Promise<void>) => Promise<unknown>, index = 0): Promise<string> => {
      const { page, session, click } = await openScene(scene); const act = click(".x"); await until(() => last().approval?.kind === "action"); const { id } = last().approval!;
      for (const settle of session.approval.settle.splice(0)) settle(); expect(await act).toBe("waiting_for_user");
      // 허용하기 전에 같은 요청을 다시 부른다.
      const again = async (): Promise<void> => { const call = click(".x", index); await until(() => session.approval.settle.length > 0); expect(last().approval!.id).toBe(id); for (const settle of session.approval.settle.splice(0)) settle(); expect(await call).toBe("waiting_for_user"); };
      await between(page, again); service.decide(1, id, true, 1);
      const retry = click(".x", index); const asked = until(() => last().approval && last().approval!.id !== id).then(() => "새로 물음", () => "");
      const result = await Promise.race([retry, asked]); if (result === "새로 물음") { await allow("action", false); await retry; expect(await page.title(), scene).toBe("그대로"); } return result;
    };
    const nothing = async (): Promise<void> => undefined;
    expect(await late("pay", nothing)).toBe("눌림"); expect(await late("order", nothing)).toBe("눌림");
    expect(await late("fares", nothing, 1)).toBe("새로 물음");
    expect(await late("pay", async (page) => service.agentAct(1, { action: "type", ref: await refAt(page, "#sum"), text: "9000000" }))).toBe("새로 물음");
    // 다시 부른 요청이 기다리는 동안 금액이 바뀌고 허용하면, 새로 읽은 것이 아니라 사용자가 본 카드와 견줘 다시 묻는다.
    const { page, session, click } = await openScene("drift"); const first = click(".x"); await until(() => last().approval?.kind === "action"); const { id } = last().approval!;
    for (const settle of session.approval.settle.splice(0)) settle(); expect(await first).toBe("waiting_for_user");
    await page.evaluate(() => { document.querySelector("#list")!.insertAdjacentHTML("beforeend", "<li>앱적립 100원</li>"); }); const again = click(".x"); await until(() => session.approval.settle.length > 0);
    await page.evaluate(() => { document.querySelector("#price")!.textContent = "152,000원"; }); service.decide(1, id, true, 1);
    await until(() => last().approval && last().approval!.id !== id); await allow("action", false); await again; expect(await page.title()).toBe("그대로");
  }, 60_000);

  outside("카드 정보는 사이트마다 한 번만 묻고, 비밀번호는 사용자가 넣는다 (#346)", async () => {
    const { page } = await openScene("card"); const type = async (selector: string, text: string): Promise<any> => service.agentAct(1, { action: "type", ref: await refAt(page, selector), text });
    const denied = type("#no", "4111"); expect(await allow("action", false)).toBe("카드 정보 입력"); expect(await denied).toMatchObject({ status: "denied" }); expect(await page.inputValue("#no")).toBe("");
    const first = type("#no", "4111"); await until(() => last().approval?.kind === "action"); expect(last().approval).toMatchObject({ lasting: true }); await allow("action"); await first; for (const [field, text] of [["#cvc", "123"], ["#owner", "홍길동"], ["#code", "456"]]) await type(field, text); expect(last().approval).toBeNull(); expect(await page.inputValue("#code")).toBe("456");
    expect([await page.inputValue("#no"), await page.inputValue("#cvc")]).toEqual(["4111", "123"]);
    for (const field of ["#pw", "#sms"]) await expect(type(field, "1234")).rejects.toThrow("직접 입력"); expect([await page.inputValue("#pw"), await page.inputValue("#sms")]).toEqual(["", "777"]);
    // 이름표로만 무엇인지 알 수 있는 칸의 값도 AI에게 보이지 않는다.
    const { content } = await service.agentRead(1, false); expect(content).not.toContain("5555"); expect(content).not.toContain("777");
    // 사진에도 보이지 않는다. 글자 수가 같으면 무엇을 적었든 같은 사진이다(깜빡이는 커서는 치운다).
    const shot = async (value: string) => { await page.evaluate((text: string) => { (document.activeElement as HTMLElement).blur(); (document.querySelector("#long") as HTMLInputElement).value = text; }, value); return (await service.agentRead(1, true)).image!.data; };
    expect(await shot("1111")).toBe(await shot("8888")); expect(await page.evaluate(() => document.querySelector("#long")!.getAttribute("style"))).toBe("-webkit-text-security: circle !important;");
    await type("#mail", "a@example.com"); expect(await page.inputValue("#mail")).toBe("a@example.com");
  }, 60_000);

  outside("결제를 묻는 확인창은 사용자가 답하고, 다른 확인창은 AI가 답한다 (#346)", async () => {
    const { page } = await openScene("pay");
    for (const [text, pays] of [["글을 지울까요?", false], ["50,000원을 결제할까요?", true]] as const) {
      await service.agentRead(1, false); void page.evaluate((said: string) => { setTimeout(() => { document.title = confirm(said) ? "예" : "아니요"; }, 0); }, text); await until(() => last().dialog?.message === text);
      expect(String((await service.agentRead(1, false)).message)).toContain(pays ? "사용자의 답을 기다립니다" : "accept_dialog");
      if (pays) { await expect(service.agentAct(1, { action: "accept_dialog" })).rejects.toThrow("사용자가 직접"); await service.agentAct(1, { action: "dismiss_dialog" }); } else expect(await service.agentAct(1, { action: "accept_dialog" })).toMatchObject({ title: "예" });
    }
    expect(await page.title()).toBe("아니요");
  }, 60_000);

  it("사이트 조작만 자동 허용하면 로그인한 사이트도 묻지 않고, 카드와 결제는 그대로 묻는다 (#394)", async () => {
    const page = internal || external; await service.clear(1, 1); await service.open(1, page, 1); await service.command(1, "markSignedIn");
    try {
      // 기다리던 허용도 켜는 순간 이어서 한다. 다른 채팅은 그대로 묻는다.
      const waiting = service.agentRead(1, false); await until(() => last().approval?.kind === "site"); expect(service.setAutoSites(1, true, 1)).toEqual({ enabled: true }); const { content } = await waiting as any; expect(last().approval).toBeNull();
      expect(await service.agentAct(1, { action: "click", ref: ref(content, "검색") })).toMatchObject({ title: "검색됨" }); const other = service.agentRead(3, false); await until(() => last().approval?.chatId === 3); service.decide(3, last().approval!.id, false, 1); expect(await other).toMatchObject({ status: "denied" });
      const pay = ref((await service.agentRead(1, false) as any).content, "결제"); const paying = service.agentAct(1, { action: "click", ref: pay }); await allow("action", false); expect(await paying).toMatchObject({ status: "denied" });
      // 결제를 묻는 카드는 사이트 자동 허용을 켜도 거두지 않는다.
      const again = service.agentAct(1, { action: "click", ref: ref((await service.agentRead(1, false) as any).content, "결제") }); await until(() => last().approval?.kind === "action"); service.setAutoSites(1, true, 1); expect(last().approval?.kind).toBe("action"); await allow("action", false); await again;
      // 카드 칸은 묻고 비밀번호 칸은 넣지 않는다.
      await service.open(1, `${page}/scene/card`, 1); const form = (service as any).sessions.get(1).page; await service.agentRead(1, false); const typing = service.agentAct(1, { action: "type", text: "123", ref: await refAt(form, "#cvc") }); await allow("action", false); expect(await typing).toMatchObject({ status: "denied" }); expect(await form.inputValue("#cvc")).toBe("");
      await service.agentRead(1, false); await expect(service.agentAct(1, { action: "type", text: "1234", ref: await refAt(form, "#pw") })).rejects.toThrow("비밀번호"); expect(await form.inputValue("#pw")).toBe(""); await service.open(1, page, 1);
      // 허용을 남기지 않아, 끄면 다시 묻는다. 전체로 켜면 다른 채팅도 묻지 않는다.
      service.setAutoSites(1, false, 1); expect(granted(1)).toEqual([]); const asked = service.agentRead(1, false); await allow("site", false); expect(await asked).toMatchObject({ status: "denied" });
      database.prepare("INSERT INTO cli_prompt_automation_settings(id, browser_sites) VALUES (1, 1)").run(); expect(await service.agentRead(3, false)).toHaveProperty("content"); expect(() => service.setAutoSites(1, 1, 1)).toThrow("허용 여부");
    } finally { database.prepare("UPDATE chats SET browser_sites = 0").run(); database.prepare("DELETE FROM cli_prompt_automation_settings").run(); }
  }, 60_000);

  outside("자동 허용을 켠 채팅은 사이트·카드·비밀번호·결제를 묻지 않고, 끄면 다시 묻는다 (#346)", async () => {
    const audit = (): unknown[] => database.prepare("SELECT details FROM audit_logs WHERE action = 'chat.browser_auto' ORDER BY id").all();
    try {
      // 기다리던 사이트 허용도 켜는 순간 이어서 한다.
      await service.agentOpen(1, `${external}/scene/card`); const { page } = (service as any).sessions.get(1); const before = states.length;
      const act = async (chat: number, params: Record<string, unknown>, selector: string): Promise<any> => service.agentAct(chat, { ...params, ref: await refAt(page, selector) });
      const waiting = act(1, { action: "type", text: "4111" }, "#no"); await until(() => last().approval?.kind === "site"); expect(service.setAuto(1, true, 1)).toEqual({ enabled: true }); await waiting;
      for (const [selector, text] of [["#cvc", "123"], ["#pw", "1234"]]) await act(1, { action: "type", text }, selector);
      expect(await page.inputValue("#pw")).toBe("1234"); expect((await act(1, { action: "click" }, ".x")).title).toBe("눌림");
      expect(states.slice(before).filter((state) => state.approval).map((state) => state.approval!.kind)).not.toContain("action");
      // 다른 채팅은 그대로 묻는다. 전체로 켜면 그 채팅도 묻지 않는다.
      await service.agentRead(3, false); const other = act(3, { action: "click" }, ".x"); await until(() => last().approval?.chatId === 3); service.decide(3, last().approval!.id, false, 1); expect(await other).toMatchObject({ status: "denied" });
      service.setAuto(1, false, 1); database.prepare("INSERT INTO cli_prompt_automation_settings(id, browser_auto) VALUES (1, 1)").run();
      await page.evaluate(() => { document.title = "그대로"; }); expect((await act(3, { action: "click" }, ".x")).title).toBe("눌림");
      database.prepare("DELETE FROM cli_prompt_automation_settings").run(); await service.agentRead(1, false);
      const again = act(1, { action: "click" }, ".x"); await until(() => last().approval); await allow(last().approval!.kind, false); expect(await again).toMatchObject({ status: "denied" });
      expect(audit()).toHaveLength(2); expect(() => service.setAuto(1, "yes", 1)).toThrow("허용 여부");
      // 답이 늦은 카드가 떠 있을 때 켰다가 끄면 허용이 남지 않는다. 전체 설정을 켜면 카드를 거둔다.
      const session = (service as any).sessions.get(1); permit(1, "0.0.0.0"); await service.agentRead(1, false);
      const late = async (): Promise<void> => { const asked = act(1, { action: "click" }, ".x"); await until(() => last().approval?.kind === "action"); for (const settle of session.approval.settle.splice(0)) settle(); expect(await asked).toMatchObject({ status: "waiting_for_user" }); };
      await late(); service.setAuto(1, true, 1); expect(last().approval).toBeNull(); service.setAuto(1, false, 1);
      await page.evaluate(() => { document.title = "그대로"; }); await late(); expect(await page.title()).toBe("그대로");
      database.prepare("INSERT INTO cli_prompt_automation_settings(id, browser_auto) VALUES (1, 1)").run(); service.releaseAuto(); expect(last().approval).toBeNull(); database.prepare("DELETE FROM cli_prompt_automation_settings").run();
      // 자동 허용으로 지나간 결제도, 단추가 가려져 기다리는 사이 끄면 다시 묻는다.
      service.setAuto(1, true, 1); const veiled = (await openScene("veil")).page; await service.agentRead(1, false); const passing = act(1, { action: "click" }, ".x"); await new Promise((resolve) => setTimeout(resolve, 700));
      service.setAuto(1, false, 1); await veiled.evaluate(() => document.querySelector("#veil")!.remove()); expect(await allow("action", false)).toContain("89,000원"); expect(await passing).toMatchObject({ status: "denied" }); expect(await veiled.title()).toBe("그대로");
      // 켜도 읽기 전용 채팅은 조작하지 못한다.
      service.setAuto(1, true, 1); database.prepare("UPDATE chats SET preset_config_json = ? WHERE id = 1").run(JSON.stringify({ permissions: { sandbox: "read-only" } })); await expect(service.agentAct(1, { action: "scroll" })).rejects.toThrow("읽기 전용");
    } finally { database.prepare("UPDATE chats SET browser_auto = 0, preset_config_json = NULL").run(); database.prepare("DELETE FROM cli_prompt_automation_settings").run(); }
  }, 60_000);

  it("한 번 허용한 사이트는 서버를 다시 켜도 묻지 않고, 설정에서 거두면 하던 조작도 멈추고 다시 묻는다 (#387)", async () => {
    const page = internal || external; const site = new URL(page).hostname;
    const type = async (): Promise<any> => { const opened = await service.agentOpen(1, `${page}/scene/card`); if (opened.status) return opened; return service.agentAct(1, { action: "type", text: "4111", ref: await refAt((service as any).sessions.get(1).page, "#no") }); };
    const value = (): Promise<string> => (service as any).sessions.get(1).page.inputValue("#no");
    await service.clear(1, 1); const first = type(); await allow("site"); await allow("action"); expect(await first).toHaveProperty("content"); expect(await value()).toBe("4111"); expect(granted(1)).toEqual([`site ${site}`]);
    // 다른 채팅에는 따로 묻는다. 허용한 카드 정보는 브라우저를 끄면 사라진다.
    expect(granted(3)).toEqual([]); await service.shutdown(); states.length = 0; service = create(); expect(granted(1)).toEqual([`site ${site}`]);
    const second = type(); await until(() => last()?.approval); expect(last().approval).toMatchObject({ kind: "action", summary: "카드 정보 입력" }); expect(states.some((state) => state.approval?.kind === "site")).toBe(false);
    // 카드 정보를 묻는 사이 사이트 허용을 거두면 넣지 않는다.
    service.revokeSite(1, "site", site, 1); expect(await second).toMatchObject({ status: "waiting_for_user" }); expect(await value()).toBe(""); expect(granted(1)).toEqual([]);
    const third = type(); await allow("site", false); expect(await third).toMatchObject({ status: "denied" });
    // 꺼져 있을 때 거둬도, 켜는 중에 거둬도 되살아나지 않는다.
    await service.close(1); permit(1, site); service.revokeSite(1, "site", site, 1); expect(granted(1)).toEqual([]);
    permit(1, site); const opening = service.open(1, local, 1); service.revokeSite(1, "site", site, 1); await opening; expect(granted(1)).toEqual([]); await service.close(1); expect(granted(1)).toEqual([]);
  }, 90_000);

  it("프로젝트나 프로필이나 로그인이 바뀐 사이트에는 앞의 허용을 쓰지 않는다 (#387)", async () => {
    const page = internal || external; const site = new URL(page).hostname; const inner = service as any;
    await service.clear(1, 1); await service.open(1, page, 1); await service.command(1, "markSignedIn"); permit(1, site); permit(3, site); permit(1, "example.com");
    // 이미 로그인한 사이트에서 다른 인증 사이트를 거쳐 계정을 바꾸고 돌아온다.
    await service.open(1, local, 1); await service.view(1, { width: 800, height: 600, scale: 1 }); await inner.sessions.get(1).page.focus("[name=pw]"); service.input(1, { kind: "text", text: "x" });
    await until(() => inner.sessions.get(1).loginUntil > Date.now()); await service.open(1, page, 1); expect([granted(1), granted(3)]).toEqual([["site example.com"], []]);
    // 그 로그인에 새로 받은 허용은 이어서 옮겨 다녀도 남는다.
    permit(1, site); await service.open(1, `${page}/who`, 1); expect(granted(1)).toEqual(["site example.com", `site ${site}`]);
    await service.close(1);
    // 채팅이 다른 프로젝트로 옮겨지면 그 프로젝트의 브라우저에는 허용이 없다.
    database.exec("UPDATE chats SET project_id = 2 WHERE id = 1"); try { expect(granted(1)).toEqual([]); } finally { database.exec("UPDATE chats SET project_id = 1 WHERE id = 1"); }
    // 꺼져 있는 동안 다른 로그인을 받거나, 기록을 지우거나, 지운 프로젝트의 프로필을 정리해도 없어진다.
    await service.importLogin(1, { kind: "site", site: "example.com", sender: "one", cookies: [{ name: "a", value: "1", domain: "example.com", path: "/", secure: false, httpOnly: false }] }); expect(granted(1)).toEqual([`site ${site}`]);
    // 같은 브라우저가 로그아웃 없이 값만 갱신한 것이면 꺼져 있어도 남긴다. 넣기 전이든 켜서 넣은 뒤든 같다.
    const renew = (extra: object): Promise<void> => service.importLogin(1, { kind: "site", site: "example.com", sender: "one", renewed: true, cookies: [{ name: "a", value: "2", domain: "example.com", path: "/", secure: false, httpOnly: false, expires: -1 }], ...extra });
    permit(1, "example.com"); await renew({}); expect(granted(1)).toContain("site example.com"); await service.open(1, local, 1); await service.close(1); await renew({}); expect(granted(1)).toContain("site example.com");
    await renew({ sender: "two" }); expect(granted(1)).toEqual([`site ${site}`]);
    await service.clear(1, 1); expect(granted(1)).toEqual([]);
    fs.mkdirSync(path.join(root, "browser-profiles", "project-1"), { recursive: true }); permit(1, site); expect(granted(1)).toEqual([`site ${site}`]);
    database.exec("UPDATE projects SET active = 0 WHERE id = 1"); try { await inner.removeOrphans(); } finally { database.exec("UPDATE projects SET active = 1 WHERE id = 1"); } expect(granted(1)).toEqual([]);
  }, 60_000);

  it("기간을 밝히지 않는 옛 화면에서 허용한 사이트는 브라우저를 끌 때까지만 두고, 목록에서 거둘 수 있다 (#387)", async () => {
    const page = internal || external; const site = new URL(page).hostname; await service.clear(1, 1);
    const old = async (): Promise<void> => { await until(() => last().approval?.kind === "site"); expect(last().approval).toMatchObject({ keep: true }); service.decide(1, last().approval!.id, true, 1); };
    const reading = service.agentOpen(1, page); await old(); expect(await reading).toHaveProperty("content"); expect(service.siteGrants(1)).toEqual([{ kind: "site", target: site, name: site, brief: true }]); expect(database.prepare("SELECT 1 FROM chat_grants").get()).toBeUndefined();
    // 켜 둔 동안에는 묻지 않고, 거두면 바로 다시 묻는다.
    expect(await service.agentRead(1, false)).toHaveProperty("content"); service.revokeSite(1, "site", site, 1); expect(granted(1)).toEqual([]); let again = service.agentRead(1, false); await old(); expect(await again).toHaveProperty("content");
    // 로그인이 바뀌어도 거둔다.
    await service.command(1, "markSignedIn"); expect(granted(1)).toEqual([]); again = service.agentRead(1, false); await old(); await again; await service.close(1); expect(granted(1)).toEqual([]);
    const closed = service.agentOpen(1, page); await allow("site", false); expect(await closed).toMatchObject({ status: "denied" });
  }, 60_000);

  // 허용을 적지 못하거나(INSERT) 거두지 못하게(DELETE) 한다.
  const breakGrants = (what: "INSERT" | "DELETE"): (() => void) => { database.exec(`CREATE TRIGGER stuck BEFORE ${what} ON chat_grants BEGIN SELECT RAISE(ABORT, '저장 실패'); END`); return () => { database.exec("DROP TRIGGER stuck"); }; };

  it("저장하지 못하면 허용도 거두기도 되지 않은 것으로 알리고, 서버를 다시 켜도 그대로다 (#387)", async () => {
    const page = internal || external; const site = new URL(page).hostname; await service.clear(1, 1);
    let reading = service.agentOpen(1, page); await until(() => last().approval?.kind === "site"); let fix = breakGrants("INSERT");
    try { expect(() => service.decide(1, last().approval!.id, true, 1, true)).toThrow("저장 실패"); expect(granted(1)).toEqual([]); expect(last().approval?.kind).toBe("site"); } finally { fix(); }
    await allow("site"); expect(await reading).toHaveProperty("content"); expect(granted(1)).toEqual([`site ${site}`]);
    // 허용했다는 기록을 남기지 못하면 허용하지 않고, 거둔 것은 기록하지 못해도 거둔 것이다.
    const lost = (): void => { database.exec("CREATE TRIGGER lost BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, '기록 실패'); END"); }; const found = (): void => { database.exec("DROP TRIGGER lost"); };
    lost(); try { expect(() => service.revokeSite(1, "site", site, 1)).toThrow("기록 실패"); expect(granted(1)).toEqual([]); } finally { found(); }
    reading = service.agentRead(1, false); await until(() => last().approval?.kind === "site"); lost(); try { expect(() => service.decide(1, last().approval!.id, true, 1, true)).toThrow("기록 실패"); expect(granted(1)).toEqual([]); expect(last().approval?.kind).toBe("site"); } finally { found(); }
    await allow("site"); expect(await reading).toHaveProperty("content"); expect(granted(1)).toEqual([`site ${site}`]);
    // 켜져 있든 꺼져 있든, 거두지 못했으면 몇 번을 해도 알리고 목록에 남긴다.
    for (const running of [true, false]) {
      if (!running) await service.close(1); fix = breakGrants("DELETE");
      try { for (let turn = 0; turn < 2; turn += 1) { expect(() => service.revokeSite(1, "site", site, 1)).toThrow("저장 실패"); expect(granted(1)).toEqual([`site ${site}`]); } } finally { fix(); }
    }
    // 로그인 표시를 읽지 못한 것을 로그인하지 않은 것으로 보지 않는다. 허용은 그래도 보고 거둘 수 있다.
    fs.renameSync(sitesFile(), `${sitesFile()}.keep`); fs.mkdirSync(sitesFile());
    try { await expect(service.open(1, page, 1)).rejects.toThrow("읽지 못했습니다"); expect(granted(1)).toEqual([`site ${site}`]); service.revokeSite(1, "site", site, 1); } finally { fs.rmdirSync(sitesFile()); fs.renameSync(`${sitesFile()}.keep`, sitesFile()); }
    await service.shutdown(); service = create(); expect(granted(1)).toEqual([]);
    reading = service.agentOpen(1, page); await allow("site", false); expect(await reading).toMatchObject({ status: "denied" });
  }, 60_000);

  it("로그인이 바뀌었는데 허용을 거두지 못하면 허용한 것으로 보지 않고, 나중에 거둔다 (#387)", async () => {
    const page = internal || external; const site = new URL(page).hostname; const inner = service as any; await service.clear(1, 1); await service.open(1, page, 1); permit(1, site); permit(1, "example.com");
    const { content } = await service.agentRead(1, false) as any; const pay = ref(content, "결제"); const session = inner.sessions.get(1); const title = await session.page.title();
    const fix = breakGrants("DELETE");
    try {
      // 페이지가 옮겨 갈 때 불리므로 오류가 밖으로 나가면 서버가 꺼진다.
      inner.markSignedIn(session, page); expect(service.state(1).signedIn).toBe(true);
      for (const act of [() => service.agentRead(1, false), () => service.agentAct(1, { action: "click", ref: pay })]) { const asking = act(); await allow("site", false); expect(await asking).toMatchObject({ status: "denied" }); }
      expect(await session.page.title()).toBe(title); await inner.sweep();
    } finally { fix(); }
    const again = service.agentRead(1, false); await allow("site"); expect(await again).toHaveProperty("content"); expect(granted(1)).toEqual(["site example.com", `site ${site}`]);
    // 끝내 치우지 못한 채 껐다 켜도 새 로그인에는 쓰이지 않는다. 사용자가 직접 표시해도 같다.
    const stuck = breakGrants("DELETE");
    try {
      await service.command(1, "markSignedIn"); expect(granted(1)).toEqual(["site example.com"]); await service.shutdown(); service = create(); expect(granted(1)).toEqual(["site example.com"]);
      const reopened = service.agentOpen(1, page); await allow("site", false); expect(await reopened).toMatchObject({ status: "denied" });
    } finally { stuck(); }
    // 반대로 파일에만 적지 못했으면 허용을 지워 두어, 껐다 켜도 묻는다.
    await service.open(1, page, 1); permit(1, site); const broken = breakSaving(); try { await service.command(1, "markSignedIn"); await service.shutdown(); } finally { broken.mockRestore(); }
    service = create(); expect(granted(1)).toEqual(["site example.com"]);
  }, 60_000);

  it("프로필이 없어지거나 백업을 다른 컴퓨터에 되살리면 앞의 사이트 허용을 쓰지 않는다 (#387)", async () => {
    const page = internal || external; const site = new URL(page).hostname; await service.clear(1, 1); await service.open(1, page, 1); permit(1, site); expect(await service.agentRead(1, false)).toHaveProperty("content");
    // 데이터베이스에는 허용이 남고, 프로필 폴더는 새로 생긴다.
    await service.close(1); for (const name of ["project-1", "project-1-own"]) fs.rmSync(path.join(root, "browser-profiles", name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    expect(database.prepare("SELECT COUNT(*) FROM chat_grants").pluck().get()).toBe(1); expect(granted(1)).toEqual([]);
    const reading = service.agentOpen(1, page); await allow("site"); expect(await reading).toHaveProperty("content"); expect(granted(1)).toEqual([`site ${site}`]);
  }, 60_000);

  it("꺼져 있는 동안 로그아웃한 것은 켤 때 정보를 저장하지 못해도 되살아나지 않는다 (#387)", async () => {
    const page = internal || external; const site = new URL(page).hostname; await service.clear(1, 1); await service.open(1, page, 1); const inner = service as any;
    const session = async (): Promise<string | undefined> => (await inner.sessions.get(1).context.cookies()).find((cookie: any) => cookie.name === "session")?.value;
    const login = (cookies: Array<Record<string, unknown>>): Promise<void> => service.importLogin(1, { kind: "site", site, sender: "one", cookies } as any); const cookie = { name: "session", value: "A", domain: site, path: "/", secure: false, httpOnly: false, expires: -1 };
    await login([cookie]); await service.close(1); await service.open(1, page, 1); expect(await session()).toBe("A"); await service.close(1); await login([]);
    let broken = breakSaving(); try { await service.open(1, page, 1); expect(await session()).toBeUndefined(); await service.close(1); } finally { broken.mockRestore(); }
    await service.open(1, page, 1); expect(await session()).toBeUndefined(); await service.close(1);
    // 바뀐 쿠키를 보관하지도 못했으면 로그아웃하라는 것을 남겨 두고 다음에 다시 한다.
    await login([cookie]); await service.open(1, page, 1); await service.close(1); await login([]); const put = vi.spyOn(inner.dependencies.vault, "put").mockImplementation(() => { throw new Error("보관하지 못함"); });
    try { await service.open(1, page, 1); expect(await session()).toBeUndefined(); await service.close(1); } finally { put.mockRestore(); }
    await service.open(1, page, 1); expect(await session()).toBeUndefined();
  }, 60_000);

  it("보관하거나 넣지 못한 옛 로그인이 나중에 다시 들어와도, 그 뒤의 로그인에 준 허용을 쓰지 않는다 (#387)", async () => {
    const page = internal || external; const site = new URL(page).hostname; const inner = service as any; const live = (): any => inner.sessions.get(1);
    const cookie = (value: string): any => ({ name: "session", value, domain: site, path: "/", secure: false, httpOnly: false, expires: -1 });
    const session = async (): Promise<string | undefined> => (await live().context.cookies()).find((item: any) => item.name === "session")?.value;
    const received = (value: string, extra = {}): Promise<void> => service.importLogin(1, { kind: "site", site, sender: "one", cookies: value ? [cookie(value)] : [], ...extra } as any);
    // 직접 다른 계정으로 로그인하고, 카드에서 계속 허용한다.
    const signIn = async (value: string): Promise<void> => { await live().context.addCookies([cookie(value)]); live().loginSites.clear(); await service.command(1, "markSignedIn"); const reading = service.agentRead(1, false); await allow("site"); await reading; expect(granted(1)).toEqual([`site ${site}`]); };
    const denied = async (): Promise<void> => { const reading = service.agentRead(1, false); await allow("site", false); expect(await reading).toMatchObject({ status: "denied" }); };
    for (const fail of ["put", "withSecret"]) {
      await service.clear(1, 1); await service.open(1, page, 1); await service.close(1); await received("A");
      const { vault } = inner.dependencies; const real = vault[fail].bind(vault); let times = 0;
      const broken = vi.spyOn(vault, fail as any).mockImplementation((...given: any[]) => { const mine = fail === "put" ? given[3] === "session-cookies" : String(given[0]) === inner.readSites(1).imported?.[site]?.credential; if (mine && times++ < 2) throw new Error("한때 실패함"); return real(...given); });
      try { await service.open(1, page, 1); } finally { broken.mockRestore(); }
      expect(times).toBeGreaterThan(0); await signIn("B"); await service.close(1); await service.open(1, page, 1);
      // 직접 로그인했으므로 앞서 받은 것은 버린다. B가 남고 허용도 이어진다.
      expect(await session()).toBe("B"); expect(await service.agentRead(1, false)).toHaveProperty("content");
      // 쓰던 브라우저가 이름이 같은 A의 값을 갱신해도, B에 준 허용은 쓰지 않는다. 켜져 있을 때도 꺼져 있을 때도 같다.
      if (fail === "put") await service.close(1); await received("A2", { renewed: true }); if (fail === "put") await service.open(1, page, 1); expect(await session()).toBe("A2"); expect(granted(1)).toEqual([]); await denied();
    }
  }, 120_000);

  it("받은 로그인과 로그아웃은 하나가 실패하거나 저장하기 전에 꺼져도 다시 켤 때 이어서 한다 (#387)", async () => {
    const page = internal || external; const site = new URL(page).hostname; const inner = service as any; const { vault } = inner.dependencies;
    const send = (name: string, value: string): Promise<void> => service.importLogin(1, { kind: "site", site: name, sender: "one", cookies: value ? [{ name: "session", value, domain: name, path: "/", secure: false, httpOnly: false, expires: -1 }] : [] } as any);
    const values = async (): Promise<Record<string, string>> => Object.fromEntries((await inner.sessions.get(1).context.cookies()).filter((item: any) => item.name === "session").map(({ domain, value }: any) => [domain, value]));
    // 정리하거나 저장할 틈 없이 꺼진다.
    const crash = async (): Promise<void> => { await inner.stop(inner.sessions.get(1), false); };
    await service.clear(1, 1); await service.open(1, page, 1); await send("example.com", "old"); await service.close(1);
    // 한 사이트의 로그아웃을 넣지 못해도 다른 사이트의 로그인은 넣고, 로그아웃은 다음에 켤 때 한다.
    await send(site, "A"); await send("example.com", ""); const { credential } = inner.readSites(1).imported["example.com"]; const real = vault.withSecret.bind(vault);
    const broken = vi.spyOn(vault, "withSecret").mockImplementation(async (...given: any[]) => { if (given[0] === credential) throw new Error("한때 실패함"); return real(...given); });
    try { await service.open(1, page, 1); expect(await values()).toEqual({ [site]: "A", "example.com": "old" }); await service.close(1); } finally { broken.mockRestore(); }
    await service.open(1, page, 1); expect(await values()).toEqual({ [site]: "A" });
    // 켜져 있을 때 받은 로그아웃과 로그인은 바로 꺼져도 남는다.
    await send(site, ""); await crash(); await service.open(1, page, 1); expect(await values()).toEqual({}); await send(site, "B"); await crash(); await service.open(1, page, 1); expect(await values()).toEqual({ [site]: "B" });
    const put = vi.spyOn(vault, "put").mockImplementation((...given: any[]) => { if (given[3] === "session-cookies") throw new Error("보관하지 못함"); return Object.getPrototypeOf(vault).put.apply(vault, given); });
    try { await send(site, ""); expect(await values()).toEqual({}); await crash(); } finally { put.mockRestore(); }
    await service.open(1, page, 1); expect(await values()).toEqual({}); expect(inner.readSites(1).imported).toEqual({});
    // 넣지 못해 남은 로그아웃은, 같은 것을 다시 받다가 적지 못해도 없어지지 않는다.
    await send(site, "C"); await service.close(1); await send(site, ""); const waiting = inner.readSites(1).imported[site].credential;
    const skip = vi.spyOn(vault, "withSecret").mockImplementation(async (...given: any[]) => { if (given[0] === waiting) throw new Error("한때 실패함"); return real(...given); });
    try { await service.open(1, page, 1); } finally { skip.mockRestore(); }
    const full = vi.spyOn(vault, "put").mockImplementation(() => { throw new Error("적지 못함"); });
    try { await expect(send(site, "")).rejects.toThrow("적지 못함"); } finally { full.mockRestore(); }
    expect(await values()).toEqual({ [site]: "C" }); await service.close(1); await service.open(1, page, 1); expect(await values()).toEqual({});
  }, 120_000);

  it("받은 로그아웃으로 쿠키가 정말 지워졌는지 확인하고, 그 뒤에 받은 로그인에는 앞의 허용을 쓰지 않는다 (#387)", async () => {
    const page = internal || external; const site = new URL(page).hostname; const inner = service as any; const live = (): any => inner.sessions.get(1);
    const send = (value: string, extra = {}): Promise<void> => service.importLogin(1, { kind: "site", site, sender: "one", cookies: value ? [{ name: "session", value, domain: site, path: "/", secure: false, httpOnly: false, expires: -1 }] : [], ...extra } as any);
    const session = async (): Promise<string | undefined> => (await live().context.cookies()).find((item: any) => item.name === "session")?.value;
    const approve = async (yes = true): Promise<void> => { const reading = service.agentRead(1, false); await allow("site", yes); await reading; };
    await service.clear(1, 1); await service.open(1, page, 1); await send("A"); await approve(); expect(granted(1)).toEqual([`site ${site}`]);
    // 지우라는 요청이 실패해도 크롬 연결 쪽은 오류를 알리지 않는다.
    const { mainSession } = live().context.pages()[0]; const post = mainSession.send.bind(mainSession);
    const stuck = vi.spyOn(mainSession, "send").mockImplementation(async (...given: any[]) => { if (given[0] === "Network.deleteCookies") throw new Error("연결이 끊김"); return post(...given); });
    try { await expect(send("")).rejects.toThrow("지우지 못했습니다"); expect(await session()).toBe("A"); expect(granted(1)).toEqual([]); await approve(); } finally { stuck.mockRestore(); }
    // 다른 계정의 로그인이 같은 이름의 쿠키로 와도 다시 묻는다.
    await send("B", { renewed: true }); expect(await session()).toBe("B"); expect(granted(1)).toEqual([]); await approve(false);
    // 지우지 못한 로그아웃은 다시 켤 때 한다.
    const target = live().context.pages()[0].mainSession; const raw = target.send.bind(target);
    const held = vi.spyOn(target, "send").mockImplementation(async (...given: any[]) => { if (given[0] === "Network.deleteCookies") throw new Error("연결이 끊김"); return raw(...given); });
    try { await expect(send("")).rejects.toThrow("지우지 못했습니다"); } finally { held.mockRestore(); }
    await service.close(1); await service.open(1, page, 1); expect(await session()).toBeUndefined();
  }, 120_000);

  it("사이트별로 나뉜 쿠키가 있어도 로그인을 받고 지우며, 껐다 켜도 나뉜 채로 남긴다 (#387)", async () => {
    const inner = service as any; const live = (): any => inner.sessions.get(1).context; const page = internal || external; const partitionKey = { topLevelSite: "https://example.com", hasCrossSiteAncestor: false };
    const send = (site: string, value: string, renewed = false): Promise<void> => service.importLogin(1, { kind: "site", site, sender: "one", renewed, cookies: value ? [{ name: "session", value, domain: `.${site}`, path: "/", secure: true, httpOnly: false, expires: -1 }] : [] } as any);
    const split = (value: string): Promise<void> => live().addCookies([{ name: "session", value, domain: ".example.com", path: "/", secure: true, sameSite: "None", partitionKey }]);
    const all = async (): Promise<unknown[]> => (await live().cookies()).filter(({ domain }: any) => domain === ".example.com").map((item: any) => [item.value, item.partitionKey ?? null]);
    await service.clear(1, 1); await service.open(1, page, 1); await split("P"); expect(await all()).toEqual([["P", partitionKey]]);
    await send("example.com", "A"); expect(await all()).toEqual([["A", null]]); await split("Q");
    await service.close(1); await service.open(1, page, 1); expect((await all()).sort()).toEqual([["A", null], ["Q", partitionKey]]);
    // 같은 로그인의 갱신은 나뉜 쿠키를 남긴다. 켜져 있을 때도, 꺼져 있는 동안 받아 켤 때 넣어도 같다.
    await send("example.com", "A2", true); expect((await all()).sort()).toEqual([["A2", null], ["Q", partitionKey]]);
    await service.close(1); await send("example.com", "A3", true); await send("example.com", "A4", true); await service.open(1, page, 1); expect((await all()).sort()).toEqual([["A4", null], ["Q", partitionKey]]);
    // 아직 넣지 못한 새 로그인을 갱신한 것은 새 로그인이다.
    await service.close(1); await send("example.com", "B1"); await send("example.com", "B2", true); await service.open(1, page, 1); expect(await all()).toEqual([["B2", null]]); await split("Q");
    // 한 사이트를 지우지 못해도 나머지는 모두 지운다.
    await send("example.org", "B"); const target = live().pages()[0].mainSession; const post = target.send.bind(target);
    const stuck = vi.spyOn(target, "send").mockImplementation(async (...given: any[]) => { if (given[0] === "Network.deleteCookies" && given[1].domain === ".example.com") return {}; return post(...given); });
    try { await expect(service.importLogin(1, { kind: "clear" })).rejects.toThrow("지우지 못했습니다"); } finally { stuck.mockRestore(); }
    expect((await live().cookies()).some(({ domain }: any) => domain === ".example.org")).toBe(false); await service.importLogin(1, { kind: "clear" }); expect(await all()).toEqual([]);
  }, 90_000);

  it("종류를 본 뒤 카드 칸으로 바뀐 칸에는 허용 없이 넣지 않는다 (#394)", async () => {
    const page = internal || external; await service.clear(1, 1); await service.open(1, page, 1); const tab = (service as any).sessions.get(1).page;
    try {
      service.setAutoSites(1, true, 1); await service.agentRead(1, false);
      await tab.evaluate(() => { const input = document.createElement("input"); input.className = "month"; document.body.prepend(input); const { get, set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!;
        Object.defineProperty(input, "value", { get() { this.type = "month"; this.setAttribute("autocomplete", "cc-exp"); return get!.call(this); }, set(value) { set!.call(this, value); } }); });
      await expect(service.agentAct(1, { action: "type", text: "2027-05", ref: await refAt(tab, ".month") })).rejects.toThrow();
      expect(await tab.evaluate(() => Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.get!.call(document.querySelector(".month")))).toBe("");
    } finally { service.setAutoSites(1, false, 1); }
  }, 60_000);

  it("프로필의 로그인 번호가 보관한 쿠키의 것과 다르면 다시 묻고, 갑자기 꺼져도 방금 한 허용은 이어진다 (#387)", async () => {
    const page = internal || external; const site = new URL(page).hostname; await service.clear(1, 1); await service.open(1, page, 1); const inner = service as any;
    const reading = service.agentOpen(1, page); if (!internal) await service.command(1, "markSignedIn"); await allow("site"); await reading.catch(() => undefined);
    if (!granted(1).length) { const again = service.agentRead(1, false); await allow("site"); await again; }
    await vi.waitFor(async () => { const { logins } = await inner.savedCookies(1); expect(logins).toEqual(inner.readSites(1).logins); expect(Object.keys(logins)).toEqual([site]); });
    await service.close(1); const sites = inner.readSites(1); inner.saveSites(1, { ...sites, logins: { [site]: "다른 로그인" } }); inner.grants.add(1, "site", `1 ${site} 다른 로그인`);
    await service.open(1, page, 1); expect(granted(1)).toEqual([]);
  }, 60_000);

  it("결제 자동 허용만 거두면, 보내기 바로 앞에 있던 Enter와 누르기도 다시 묻는다 (#394)", async () => {
    const page = internal || external; await service.clear(1, 1); await service.open(1, page, 1); const tab = (service as any).sessions.get(1).page;
    try {
      service.setAutoSites(1, true, 1);
      await tab.evaluate(() => { document.title = "그대로"; const pay = document.createElement("button"); pay.textContent = "12,000원 결제하기"; pay.className = "pay"; pay.onclick = () => { document.title = "결제됨"; }; document.body.prepend(pay); pay.focus(); });
      for (const action of ["press", "click"]) {
        service.setAuto(1, true, 1); await service.agentRead(1, false); const params = action === "press" ? { action, key: "Enter" } : { action, ref: await refAt(tab, ".pay") }; const real = tab.waitForPaint.bind(tab);
        // 입력을 보내기 바로 앞의 기다림에서만 끈다.
        const wait = vi.spyOn(tab, "waitForPaint").mockImplementation(async (frame: any) => { await real(frame); if (!frame) service.setAuto(1, false, 1); });
        try { const acting = service.agentAct(1, params); expect(await allow("action", false)).toContain("결제하기"); expect(await acting).toMatchObject({ status: "denied" }); } finally { wait.mockRestore(); }
        expect(await tab.title()).toBe("그대로");
      }
    } finally { service.setAuto(1, false, 1); service.setAutoSites(1, false, 1); }
  }, 60_000);

  it("키를 보내기 바로 앞에서 허용을 거두면 보내지 않는다 (#394)", async () => {
    const page = internal || external; await service.clear(1, 1); await service.open(1, page, 1); const tab = (service as any).sessions.get(1).page; const main = tab.mainFrame();
    try {
      for (const params of [{ action: "press", key: "Delete" }, { action: "press", key: "Enter" }]) {
        service.setAutoSites(1, true, 1); await service.agentRead(1, false); const sent = vi.spyOn(tab.mainSession, "send");
        // 새 문서가 그려지기를 기다리는 동안 사용자가 끈다.
        const wait = vi.spyOn(tab, "waitForPaint").mockImplementation(async () => { service.setAutoSites(1, false, 1); });
        try { expect(await service.agentAct(1, params).catch((error: Error) => error.message)).toMatch(/바뀌|다시/); expect(wait).toHaveBeenCalled(); expect(sent.mock.calls.filter(([name, given]) => name === "Input.dispatchKeyEvent" && (given as any).key !== "Shift")).toEqual([]); } finally { wait.mockRestore(); sent.mockRestore(); }
      }
      expect(main.url()).toContain(new URL(page).host);
    } finally { service.setAutoSites(1, false, 1); }
  }, 60_000);

  it("기다리는 동안 사이트 자동 허용이나 허용을 거두면 하던 조작을 하지 않는다 (#394)", async () => {
    const page = `${internal || external}/covered`; await service.clear(1, 1); await service.open(1, page, 1); const tab = (service as any).sessions.get(1).page; const all = (on: number): void => { database.prepare("INSERT INTO cli_prompt_automation_settings(id, browser_sites) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET browser_sites = excluded.browser_sites").run(on); };
    try {
      for (const [on, off] of [[() => service.setAutoSites(1, true, 1), () => service.setAutoSites(1, false, 1)], [() => all(1), () => all(0)]]) {
        on!(); await service.open(1, page, 1); const { content } = await service.agentRead(1, false) as any; const pressing = service.agentAct(1, { action: "click", ref: ref(content, "검색") }).catch((error: Error) => error.message);
        await new Promise((resolve) => setTimeout(resolve, 700)); off!(); await tab.evaluate(() => document.querySelector("div")!.remove()); expect(await pressing).toMatch(/바뀌|다시/); expect(await tab.title()).toBe("그대로");
      }
      // 켰다는 기록을 남기지 못하면 켜지 않고, 끄는 것은 기록하지 못해도 끈다.
      const auto = (): unknown => database.prepare("SELECT browser_sites, browser_auto FROM chats WHERE id = 1").get(); const lose = (run: () => void): void => { database.exec("CREATE TRIGGER lost BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, '기록 실패'); END"); try { expect(run).toThrow("기록 실패"); } finally { database.exec("DROP TRIGGER lost"); } };
      lose(() => service.setAutoSites(1, true, 1)); lose(() => service.setAuto(1, true, 1)); expect(auto()).toEqual({ browser_sites: 0, browser_auto: 0 });
      service.setAutoSites(1, true, 1); service.setAuto(1, true, 1); lose(() => service.setAutoSites(1, false, 1)); lose(() => service.setAuto(1, false, 1)); expect(auto()).toEqual({ browser_sites: 0, browser_auto: 0 });
    } finally { database.prepare("UPDATE chats SET browser_sites = 0, browser_auto = 0").run(); database.prepare("DELETE FROM cli_prompt_automation_settings").run(); }
  }, 60_000);

  it("로그인 표시를 적지 못하면 새 로그인을 넣지 않는다 (#387)", async () => {
    const page = internal || external; const site = new URL(page).hostname; await service.clear(1, 1);
    const login = (sender: string, value: string): Promise<void> => service.importLogin(1, { kind: "site", site, sender, cookies: [{ name: "session", value, domain: site, path: "/", secure: false, httpOnly: false, expires: -1 }] });
    await service.open(1, page, 1); const { context } = (service as any).sessions.get(1); const value = async (): Promise<string | undefined> => (await context.cookies()).find((cookie: any) => cookie.name === "session")?.value;
    // 처음 로그인하는 사이트다. 표시 없이 쿠키만 남으면 다시 켠 뒤 AI가 묻지 않고 읽는다.
    let broken = breakSaving(); try { await expect(login("one", "A")).rejects.toThrow("저장하지 못했습니다"); expect(await value()).toBeUndefined(); await context.addCookies([{ name: "later", value: "1", domain: site, path: "/" }]); await (service as any).sweep(); expect(JSON.stringify(await (service as any).savedCookies(1))).not.toContain("later"); } finally { broken.mockRestore(); }
    await login("one", "A"); permit(1, site); const fix = breakGrants("DELETE");
    // 앞의 허용을 지우지 못해도 새 로그인에는 쓰이지 않는다.
    try { await login("two", "B"); expect(await value()).toBe("B"); expect(granted(1)).toEqual([]); } finally { fix(); }
    await login("one", "A"); permit(1, site); broken = breakSaving(); try { await expect(login("two", "B")).rejects.toThrow("저장하지 못했습니다"); expect(await value()).toBe("A"); expect(granted(1)).toEqual([]); } finally { broken.mockRestore(); }
    await login("two", "B"); expect(await value()).toBe("B");
  }, 60_000);

  it("기록을 지우다 멈춰도 사이트 허용은 이미 거두었다 (#387)", async () => {
    await service.clear(1, 1); await service.open(1, local, 1); permit(1, "example.com"); permit(3, "example.com"); database.prepare("INSERT INTO chat_grants(chat_id, kind, target) VALUES (1, 'site', '11 example.com one')").run();
    const removing = vi.spyOn(fs.promises, "rm").mockRejectedValue(new Error("지우지 못함"));
    try { await expect(service.clear(1, 1)).rejects.toThrow("지우지 못함"); } finally { removing.mockRestore(); }
    expect([granted(1), granted(3)]).toEqual([[], []]); expect(database.prepare("SELECT target FROM chat_grants").pluck().all()).toEqual(["11 example.com one"]);
  }, 40_000);

  it("쓰던 브라우저에서 허용한 사이트는 연결을 끊으면 없어지고, 이 프로젝트의 허용과 섞이지 않는다 (#387)", async () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "wam-daily-")); const chrome = spawn(executable!, ["--headless=new", "--no-sandbox", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "about:blank"], { stdio: "ignore", windowsHide: true });
    try {
      const portFile = path.join(profile, "DevToolsActivePort"); await until(() => fs.existsSync(portFile) && fs.readFileSync(portFile, "utf8").includes("\n/")); attachUrl = `ws://127.0.0.1:${fs.readFileSync(portFile, "utf8").split("\n").join("")}`;
      await service.clear(1, 1); permit(1, "127.0.0.1");
      for (let turn = 0; turn < 2; turn += 1) {
        // 이 프로젝트의 브라우저에서 받은 허용도, 앞의 연결에서 받은 허용도 쓰지 않는다.
        await service.attach(1, "chrome", 1); expect(granted(1)).toEqual(["site 127.0.0.1"]); const reading = service.agentOpen(1, `${local}/who`); await allow("site"); expect(await reading).toHaveProperty("content"); expect(granted(1)).toEqual(["site 127.0.0.1", "attached-site 127.0.0.1"]);
        if (turn) { service.revokeSite(1, "attached-site", "127.0.0.1", 1); const again = service.agentRead(1, false); await allow("site", false); expect(await again).toMatchObject({ status: "denied" }); }
        await service.close(1); expect(granted(1)).toEqual(["site 127.0.0.1"]);
      }
    } finally { await service.close(1); const ended = new Promise((resolve) => chrome.once("exit", resolve)); chrome.kill("SIGKILL"); await ended; await new Promise((resolve) => setTimeout(resolve, 300)); fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  }, 60_000);

  outside("Enter와 Space도 실제로 눌리는 결제 단추의 이름으로 묻고, 안쪽 틀까지 따라간다 (#342)", async () => {
    await service.agentOpen(1, `${external}/menu`); let session = (service as any).sessions.get(1); permit(1, "0.0.0.0"); let { page } = session;
    const press = async (selector: string, key: string) => { await page.focus(selector); await service.agentRead(1, false); return service.agentAct(1, { action: "press", key }); };
    expect((await press("#find", "Enter")).title).toBe("찾음");
    for (const [selector, key, said] of [["#menu", "Enter", "바로 구매"], ["#menu", "Space", "바로 구매"], ["#palette", "Enter", "송금하기"], ["#chat", "Enter", "결제하기"]]) {
      const act = press(selector, key); expect(await allow("action", false)).toContain(said); expect(await act).toMatchObject({ status: "denied" });
    }
    // 묻는 동안 고른 항목이 바뀌면 누르지 않는다.
    const act = press("#menu", "Enter").catch((error: Error) => error.message); await until(() => last().approval?.kind === "action"); await page.evaluate(() => document.querySelector("#menu")!.setAttribute("aria-activedescendant", "m0"));
    service.decide(1, last().approval!.id, true, 1); expect(await act).toContain("바뀌"); expect(await page.title()).toBe("찾음");
    await service.agentOpen(1, `${external}/keys`); session = (service as any).sessions.get(1); ({ page } = session);
    expect((await press("#word", "Enter")).title).toBe("조회됨");
    // Enter로 결제하는 칸이어도, 거절한 뒤 그 칸에 띄어쓰기를 넣는 것은 결제가 아니다.
    await page.evaluate(() => { document.querySelector("form button")!.textContent = "결제"; }); const paid = press("#word", "Enter"); expect(await allow("action", false)).toContain("결제"); expect(await paid).toMatchObject({ status: "denied" });
    expect(await service.agentAct(1, { action: "press", key: "Space" })).toHaveProperty("content"); expect(await page.inputValue("#word")).toBe(" ");
    for (const key of ["Enter", "Space"]) { const pay = press("#drop", key); expect(await allow("action", false)).toContain("결제"); expect(await pay).toMatchObject({ status: "denied" }); }
    await vi.waitFor(async () => expect(page.frames()).toHaveLength(2)); const inner = page.frames().find((frame: any) => frame !== page.mainFrame());
    await vi.waitFor(async () => { await page.wake(); await page.focus("iframe"); await inner.evaluate(() => document.querySelector("button")!.focus()); const at = await page.focused(); expect(await at?.evaluate((el: Element) => el.textContent)).toBe("후원하기"); }, { timeout: 8_000 });
    await service.agentRead(1, false); const give = service.agentAct(1, { action: "press", key: "Enter" }); expect(await allow("action", false)).toContain("후원하기"); await give; expect(await page.title()).toBe("조회됨");
  }, 60_000);

  outside("넣지 못한 값과, 초점을 받으면 비밀번호 칸이 되는 칸을 가려낸다 (#342)", async () => {
    await service.agentOpen(1, `${external}/fields`); const { page } = (service as any).sessions.get(1); const content = String((await (async () => { const reading = service.agentRead(1, false); await until(() => last().approval?.kind === "site").catch(() => undefined); if (last().approval) service.decide(1, last().approval!.id, true, 1); return reading; })()).content);
    const first = service.agentAct(1, { action: "type", ref: ref(content, "금액"), text: "100" }); first.catch(() => undefined);
    if (last().approval) service.decide(1, last().approval!.id, true, 1); else await until(() => last().approval).then(() => service.decide(1, last().approval!.id, true, 1), () => undefined);
    await expect(first).rejects.toThrow("들어가지 않았습니다"); expect(await page.inputValue("#sum")).toBe("-100");
    // 넣다가 실패했으면 화면을 다시 읽어야 한다.
    await expect(service.agentAct(1, { action: "type", ref: ref(content, "열쇠"), text: "a" })).rejects.toThrow("다시 읽고"); await service.agentRead(1, false);
    await expect(service.agentAct(1, { action: "type", ref: ref(content, "열쇠"), text: "hunter2" })).rejects.toThrow("직접 입력"); expect(await page.inputValue("#key")).toBe("");
  }, 60_000);

  it("기록을 지우는 중에 열면 다 지운 뒤 새로 켠다 (#342)", async () => {
    for (let round = 0; round < 3; round += 1) {
      await service.open(1, `${local}/list`, 1); const clearing = Promise.all([service.clear(1, 1), service.clear(1, 1)]); await service.open(1, `${local}/text`, 1); await clearing;
      expect(await (service as any).sessions.get(1).page.title()).toBe("글");
    }
  }, 60_000);

  it("누른 채 밖에서 떼도 다음 움직임부터 끌지 않는다 (#342)", async () => {
    await service.open(1, `${local}/range`, 1); await service.view(1, { width: 800, height: 600, scale: 1 }); const session = (service as any).sessions.get(1); const value = async (): Promise<number> => { await until(() => session.inputPending === 0); return Number(await session.page.inputValue("input")); };
    const move = (x: number, held?: "left") => service.input(1, { kind: "mouse", type: "move", x, y: 20, button: "left", clicks: 1, ...(held ? { held } : {}) });
    service.input(1, { kind: "mouse", type: "down", x: 200, y: 20, button: "left", clicks: 1 }); move(260, "left"); move(300, "left"); const dragged = await value(); expect(dragged).toBeGreaterThan(65);
    move(100); move(50); expect(await value()).toBe(dragged);
    // 마지막 움직임보다 더 간 자리에서 떼면 그 자리까지 끈 것이다.
    service.input(1, { kind: "mouse", type: "down", x: 100, y: 20, button: "left", clicks: 1 }); move(200, "left"); service.input(1, { kind: "mouse", type: "up", x: 360, y: 20, button: "left", clicks: 1 }); expect(await value()).toBeGreaterThan(85);
  }, 40_000);

  it("사용자가 끌어서 글을 고를 수 있다 (#342)", async () => {
    await service.open(1, `${local}/text`, 1); await service.view(1, { width: 800, height: 600, scale: 1 }); const session = (service as any).sessions.get(1);
    for (const [type, x] of [["down", 22], ["move", 60], ["move", 120], ["up", 120]] as const) service.input(1, { kind: "mouse", type, x, y: 35, button: "left", clicks: 1, ...(type === "move" ? { held: "left" } : {}) });
    await until(() => session.inputPending === 0); expect(String(await session.page.evaluate(() => getSelection()?.toString()))).toContain("가나다");
  }, 40_000);

  it("끄는 중에 다시 열면 다 끈 뒤 새로 켠다 (#342)", async () => {
    await service.open(1, `${local}/list`, 1); const before = (service as any).sessions.get(1); const stopping = (service as any).stop(before);
    await service.open(1, `${local}/text`, 1); await stopping; const after = (service as any).sessions.get(1);
    expect(after).not.toBe(before); expect(await after.page.title()).toBe("글");
  }, 40_000);

  it("에이전트가 누르는 사이 사용자가 마우스를 움직여도 고른 단추를 누른다 (#342)", async () => {
    const opened = await service.agentOpen(1, `${local}/grid`); await service.view(1, { width: 800, height: 600, scale: 1 });
    const { page } = (service as any).sessions.get(1); await page.evaluate(() => { window.postMessage = ((text: string) => { document.title = text; }) as never; });
    let moving = true; const mover = (async () => { while (moving) { service.input(1, { kind: "mouse", type: "move", x: 500, y: 310, button: "left", clicks: 0 }); await new Promise((resolve) => setTimeout(resolve, 8)); } })();
    const result = await service.agentAct(1, { action: "click", ref: ref(opened.content, "칸0") }); moving = false; await mover;
    expect(result.title).toBe("칸0");
  }, 40_000);

  it("편집기에는 사용자가 치는 것처럼 넣고, 들어가지 않으면 성공이라고 하지 않는다 (#342)", async () => {
    const opened = await service.agentOpen(1, `${local}/editor`);
    expect(String((await service.agentAct(1, { action: "type", ref: ref(opened.content, "본문"), text: "새 글" })).content)).toContain("새 글");
    const { page } = (service as any).sessions.get(1); expect(await page.textContent("[contenteditable]")).toBe("새 글");
    await expect(service.agentAct(1, { action: "type", ref: ref(opened.content, "잠긴 칸"), text: "x" })).rejects.toThrow("쓸 수 없는 칸");
    expect(await page.inputValue("input")).toBe("그대로");
  }, 40_000);

  it("Ctrl·Command 조합은 글자로 들어가지 않고 편집을 한다 (#342)", async () => {
    await service.open(1, `${local}/deep`, 1); await service.view(1, { width: 800, height: 600, scale: 1 });
    const session = (service as any).sessions.get(1); await session.page.focus("input");
    service.input(1, { kind: "text", text: "abc" });
    service.input(1, { kind: "key", key: "a", modifiers: ["ControlOrMeta"] }); service.input(1, { kind: "key", key: "Backspace", modifiers: [] });
    await until(() => session.inputPending === 0); expect(await session.page.inputValue("input")).toBe("");
    service.input(1, { kind: "key", key: "z", modifiers: ["ControlOrMeta"] });
    await until(() => session.inputPending === 0); expect(await session.page.inputValue("input")).toBe("abc");
  }, 40_000);

  it("창이 요청한 만큼 좁아지지 않아도 보낸 장면의 크기와 누르는 자리가 맞는다 (#342)", async () => {
    await service.open(1, `${local}/grid`, 1); const { page } = (service as any).sessions.get(1);
    await service.view(1, { width: 330, height: 500, scale: 1 });
    await vi.waitFor(async () => { const real = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })); expect({ width: frames.at(-1)?.width, height: (frames.at(-1) as any)?.height }).toEqual(real); }, { timeout: 8_000 });
    // 창이 덜 좁아져 그림을 줄여 보여 주는 만큼 높이를 키워, 보는 칸의 아래가 비지 않는다 (#364).
    const ratio = (): number => { const last = frames.at(-1) as any; return last.height / last.width; };
    for (const [width, height] of [[330, 500], [384, 690], [700, 500], [384, 600]] as const) {
      await service.view(1, { width, height, scale: 1 }); await vi.waitFor(() => expect(ratio()).toBeCloseTo(height / width, 2), { timeout: 8_000 });
      if (width === 700) expect((frames.at(-1) as any).width).toBe(700);
    }
  }, 40_000);

  it("페이지가 창의 바깥 크기를 다르게 알려도 보는 칸의 크기에 맞춘다 (#355)", async () => {
    await service.open(1, `${local}/grid`, 1); const { page } = (service as any).sessions.get(1);
    await page.evaluate(() => { for (const [name, inner] of [["outerWidth", "innerWidth"], ["outerHeight", "innerHeight"]]) Object.defineProperty(window, name, { get: () => (window as any)[inner] + 3 }); });
    await service.view(1, { width: 700, height: 500, scale: 1 });
    await vi.waitFor(async () => expect(await page.evaluate(() => [window.innerWidth, window.innerHeight])).toEqual([700, 500]), { timeout: 8_000 });
  }, 40_000);

  it("같은 문서 안에서 옮긴 뒤에도 뒤로 간다 (#342)", async () => {
    await service.agentOpen(1, `${local}/list`); const { page } = (service as any).sessions.get(1);
    await page.evaluate(() => { history.pushState({}, "", "/list?b"); }); await until(() => page.url().endsWith("?b")); await service.agentRead(1, false);
    expect((await service.agentAct(1, { action: "back" })).url).toBe(`${local}/list`);
  }, 40_000);

  it("끝난 요청의 기록을 쌓아 두지 않는다 (#342)", async () => {
    await service.open(1, local, 1); const { page } = (service as any).sessions.get(1);
    await page.evaluate(async () => { for (let i = 0; i < 30; i += 1) await (await fetch(`/who?${i}`)).text(); });
    await until(() => page.requests.size < 5);
  }, 30_000);

  outside("외부 사이트는 처음에 허용을 받고, 결제 단추는 매번 승인을 받는다", async () => {
    const opened = await service.agentOpen(1, external);
    const search = service.agentAct(1, { action: "click", ref: ref(opened.content, "검색") });
    await until(() => last().approval?.kind === "site");
    service.decide(1, last().approval!.id, true, 1);
    expect((await search).title).toBe("검색됨");

    const denied = service.agentAct(1, { action: "click", ref: ref(opened.content, "결제") });
    await until(() => last().approval?.kind === "action");
    service.decide(1, last().approval!.id, false, 1);
    expect(await denied).toMatchObject({ status: "denied" });

    const allowed = service.agentAct(1, { action: "click", ref: ref(opened.content, "결제") });
    await until(() => last().approval?.kind === "action");
    service.decide(1, last().approval!.id, true, 1);
    expect((await allowed).title).toBe("결제됨");
    await expect(service.agentAct(1, { action: "type", ref: ref(opened.content, "비밀번호"), text: "x" })).rejects.toThrow("직접 입력");
  }, 30_000);

  outside("결제를 묻는 사이 같은 주소에서 다른 주문을 보이면 앞의 허용으로 누르지 않는다 (#369)", async () => {
    await service.agentOpen(1, external); const session = (service as any).sessions.get(1); const { page } = session; const bought = (): Promise<string[]> => page.evaluate(() => (window as any).bought);
    // 같은 단추로 주문만 바꾼다. 무엇을 샀는지는 페이지에 남는다.
    const order = (name: string, label = "결제하기", target = page): Promise<void> => target.evaluate(([next, text]: string[]) => {
      if (!(window as any).bought) { (window as any).bought = []; document.body.innerHTML = "<p></p><button>결제하기</button>"; document.querySelector("button")!.onclick = () => { (window as any).bought.push((window as any).order); }; }
      (window as any).order = next; document.querySelector("p")!.textContent = "상품 1,000원"; document.querySelector("button")!.textContent = text; document.querySelector("button")!.setAttribute("aria-label", "확인"); history.pushState({}, "", location.href);
    }, [name, label]);
    const look = async (): Promise<string> => { const reading = service.agentRead(1, false); await until(() => last().approval?.kind === "site" || session.readAt.has(1)); if (last().approval?.kind === "site") service.decide(1, last().approval!.id, true, 1); return ref((await reading).content, "확인"); };
    const allow = async (): Promise<void> => { await until(() => last().approval && !(session.approval?.decision)); if (last().approval!.kind === "site") { service.decide(1, last().approval!.id, true, 1); await until(() => last().approval?.kind === "action"); } };
    await order("A"); const at = await look(); const press = (target: string): Promise<any> => service.agentAct(1, { action: "click", ref: target });
    // 주문이 바뀌고 결제라는 말까지 사라져도, A의 허용으로 B를 누르지 않는다.
    const first = press(at); await allow(); await order("B", "확인"); service.decide(1, last().approval!.id, true, 1); await first.then((result) => expect(result).toMatchObject({ acted: false }), (error) => expect(String(error)).toMatch(/다시|바뀌/)); expect(await bought()).toEqual([]);
    // 주소를 다시 적지 않고 글자만 바꿔도 그렇다.
    await order("A2"); const quiet = press(await look()); await allow(); await page.evaluate(() => { (window as any).order = "B2"; document.querySelector("button")!.textContent = "확인"; }); service.decide(1, last().approval!.id, true, 1); await expect(quiet).rejects.toThrow(/다시|바뀌/); expect(await bought()).toEqual([]);
    // 답을 기다리다 도구가 끝난 뒤에 허용하고, 다른 탭을 보는 사이에 바뀌어도 마찬가지다.
    await order("C"); const next = await look(); const waiting = press(next); await until(() => last().approval?.kind === "action"); session.askUntil = 0; for (const wake of session.approval.settle) wake(); expect(await waiting).toMatchObject({ status: "waiting_for_user" }); service.decide(1, last().approval!.id, true, 1);
    const other = await session.context.newPage(); await other.goto(external); await service.agentAct(1, { action: "select_tab", tab: 1 }); await order("D"); await service.agentAct(1, { action: "select_tab", tab: 0 }); const now = await look(); const again = press(now); await until(() => last().approval?.kind === "action" && !session.approval.decision); expect(await bought()).toEqual([]);
    // 상관없는 탭이 주소를 다시 적은 것으로는 막지 않는다. 보고 허용한 주문을 한 번 누른다.
    await order("X", "확인", other); service.decide(1, last().approval!.id, true, 1); await again; expect(await bought()).toEqual(["D"]);
  }, 40_000);

  outside("결제를 묻다가 시간이 지난 뒤 결제라는 말만 사라지면, 다시 불러도 묻지 않고 누르지 않는다 (#369)", async () => {
    const { page, session } = await openScene("order"); const at = await refAt(page, ".x"); await service.agentRead(1, false); await page.evaluate(() => { document.querySelector<HTMLElement>(".x")!.onclick = () => { document.title = "눌림"; }; });
    const press = (): Promise<any> => service.agentAct(1, { action: "click", ref: at }); const waiting = press(); await until(() => last().approval?.kind === "action"); session.askUntil = 0; for (const wake of session.approval.settle) wake(); expect(await waiting).toMatchObject({ status: "waiting_for_user" });
    await page.evaluate(() => { document.querySelector(".x")!.textContent = "확인"; });
    for (let turn = 0; turn < 2; turn += 1) await expect(press()).rejects.toThrow("다시 읽"); expect(await page.title()).not.toBe("눌림");
    // 누르는 방법을 바꿔도 같은 단추다.
    await page.focus(".x"); for (const key of ["Enter", "Space"]) await expect(service.agentAct(1, { action: "press", key })).rejects.toThrow("다시 읽"); expect(await page.title()).not.toBe("눌림");
    // 바뀐 화면을 다시 읽고 고른 것은 새로 판단한다.
    const { content } = await service.agentRead(1, false) as any; expect(content).toContain("확인"); expect(await service.agentAct(1, { action: "click", ref: ref(content, "확인") })).toMatchObject({ title: "눌림" });
  }, 40_000);

  it("답을 고를 때 본 확인창이 아니면 답하지 않고 지금 것을 보여 준다 (#369)", async () => {
    await service.agentOpen(1, local); const session = (service as any).sessions.get(1); const { page } = session;
    const ask = async (text: string): Promise<void> => { void page.evaluate((said: string) => { setTimeout(() => { document.title = `${said} ${confirm(said)}`; }, 0); }, text); await until(() => last().dialog?.message === text); };
    await ask("첫째"); expect(await service.agentRead(1, false)).toMatchObject({ dialog: { message: "첫째" } }); const { id } = last().dialog!;
    // 줄에 서 있는 동안 사용자가 답하고 다음 확인창이 떴다.
    let go = (): void => undefined; session.agentQueue = new Promise<void>((resolve) => { go = resolve; }); const late = service.agentAct(1, { action: "accept_dialog" });
    await service.answerDialog(1, false, undefined, id); await vi.waitFor(async () => expect(await page.title()).toBe("첫째 false")); await ask("둘째"); go();
    expect(await late).toMatchObject({ acted: false, dialog: { message: "둘째" } }); expect(last().dialog?.message).toBe("둘째");
    // 사용자가 앞의 카드를 누른 것도 다음 것에 답하지 않는다.
    await service.answerDialog(1, true, undefined, id); expect(last().dialog?.message).toBe("둘째");
    expect((await service.agentAct(1, { action: "accept_dialog" })).title).toBe("둘째 true");
  }, 40_000);

  it("사용자가 직접 조작하는 동안과 읽기 전용 채팅은 에이전트가 조작하지 못한다", async () => {
    await service.agentOpen(1, local);
    await service.command(1, "pause");
    (service as any).sessions.get(1).lastUserInputAt = 0;
    await expect(service.agentRead(1, false)).rejects.toThrow("직접 조작");
    await service.command(1, "resume");
    database.prepare("UPDATE chats SET preset_config_json = ? WHERE id = 1").run(JSON.stringify({ permissions: { sandbox: "read-only" } }));
    await expect(service.agentAct(1, { action: "scroll" })).rejects.toThrow("읽기 전용");
    // 작업 종류만 적힌 프로필도 CLI와 같은 기준으로 읽기 전용이다(#303).
    database.prepare("UPDATE chats SET preset_config_json = ? WHERE id = 1").run(JSON.stringify({ taskKind: "analysis" }));
    await expect(service.agentAct(1, { action: "scroll" })).rejects.toThrow("읽기 전용");
    database.prepare("UPDATE chats SET preset_config_json = NULL WHERE id = 1").run();
  }, 30_000);

  outside("사이트 허용은 같은 프로젝트의 다른 채팅에 넘어가지 않고, 기다리는 요청도 지우지 않는다 (#303)", async () => {
    const opened = await service.agentOpen(1, external);
    const first = service.agentAct(1, { action: "click", ref: ref(opened.content, "검색") });
    await until(() => last().approval?.kind === "site");
    const { id } = last().approval!;
    service.decide(1, id, true, 1);
    await first;
    const other = service.agentAct(3, { action: "click", ref: ref(opened.content, "검색") });
    await until(() => last().approval?.chatId === 3);
    const waiting = (service as any).sessions.get(1).approval;
    expect(await (service as any).askUser((service as any).sessions.get(1), { chatId: 1, kind: "action", site: "x", summary: "다른 요청" })).toMatchObject({ status: "waiting_for_user" });
    expect((service as any).sessions.get(1).approval).toBe(waiting);
    service.decide(3, waiting.id, false, 1);
    expect(await other).toMatchObject({ status: "denied" });
  }, 30_000);

  outside("승인을 기다리는 사이 탭이 바뀌면 실행하지 않고, 다른 채팅에서는 결정하지 못한다 (#308)", async () => {
    const opened = await service.agentOpen(1, external);
    const session = (service as any).sessions.get(1);
    const first = session.page;
    const acting = service.agentAct(1, { action: "click", ref: ref(opened.content, "검색") });
    await until(() => last().approval?.kind === "site");
    expect(last().approval).toMatchObject({ chatId: 1, chatTitle: "a" });
    expect(() => service.decide(3, last().approval!.id, true, 1)).toThrow("다른 채팅의 승인 요청");
    const other = await session.context.newPage();
    await other.goto(external);
    await until(() => session.page === other);
    service.decide(1, last().approval!.id, true, 1);
    await expect(acting).rejects.toThrow("화면이 바뀌었습니다");
    expect([await first.title(), await other.title()]).toEqual(["시험", "시험"]);
  }, 30_000);

  it("움직일 때는 작은 장면을, 멎으면 그 화면 배율의 선명한 장면을 보내고 페이지는 바뀐 것을 모른다 (#364)", async () => {
    await service.open(1, `${local}/text`, 1); const { page } = (service as any).sessions.get(1);
    for (const [scale, ratio] of [[3, 2], [1.25, 1.25]] as const) {
      frames.length = 0; const width = scale === 3 ? 600 : 800; await service.view(1, { width, height: 500, scale });
      await until(() => frames.at(-1)?.still && frames.at(-1)!.width === width); expect(imageSize(frames.at(-1)!.data)).toBe(`${width * ratio}x${500 * ratio}`); expect(frames.at(-1)).toMatchObject({ width, height: 500 });
      // 찍느라 생긴 장면을 화면이 바뀐 것으로 보면 끝없이 다시 찍는다.
      await new Promise((resolve) => setTimeout(resolve, 2_500)); const count = frames.length; await new Promise((resolve) => setTimeout(resolve, 1_500)); expect(frames).toHaveLength(count);
      expect(new Set(frames.filter((frame) => !frame.still && frame.width === width).map((frame) => imageSize(frame.data)))).toEqual(new Set([`${width}x500`]));
      expect(await page.evaluate(() => [window.innerWidth, window.innerHeight, window.devicePixelRatio])).toEqual([width, 500, 1]);
      // 누르면 작은 장면이 먼저 오고 선명한 장면이 뒤따른다.
      service.input(1, { kind: "mouse", type: "down", x: 5, y: 5, button: "left", clicks: 1 }); await page.evaluate(() => { document.body.style.background = "#fed"; });
      await until(() => frames.length >= count + 2 && frames.at(-1)!.still); expect(frames[count]!.still).toBeFalsy(); service.input(1, { kind: "mouse", type: "up", x: 5, y: 5, button: "left", clicks: 1 }); await page.evaluate(() => { document.body.style.background = ""; });
    }
    // 그림이 많은 긴 화면을 내리고 누른 뒤에도, 선명한 장면을 작은 장면이 다시 덮거나 끝없이 다시 찍지 않는다.
    await page.evaluate(() => { document.body.innerHTML = Array.from({ length: 200 }, (_, i) => `<p style="background:linear-gradient(90deg,hsl(${i * 37} 80% 60%),hsl(${i * 91} 70% 40%))">${i}번째 줄 ${i * 104729}</p>`).join(""); document.body.onmousedown = () => { document.body.style.background = "#fed"; }; });
    const shoot = vi.spyOn(page, "screenshot"); await service.view(1, { width: 500, height: 800, scale: 3 }); await until(() => frames.at(-1)?.still && frames.at(-1)!.width === 500);
    for (const act of [() => service.input(1, { kind: "wheel", x: 200, y: 300, dx: 0, dy: 300 }), () => service.input(1, { kind: "mouse", type: "down", x: 100, y: 300, button: "left", clicks: 1 })]) {
      const before = frames.length; act(); await until(() => frames.length > before && !frames.at(-1)!.still); await until(() => frames.at(-1)!.still); await new Promise((resolve) => setTimeout(resolve, 3_000));
      const count = frames.length; const shots = shoot.mock.calls.length; await new Promise((resolve) => setTimeout(resolve, 3_000)); expect([frames.length, shoot.mock.calls.length, frames.at(-1)!.still]).toEqual([count, shots, true]);
    }
    // 찍는 동안 마우스를 움직여도 크게 그린 장면이 나가지 않는다. 나가면 화면이 누른 자리를 두 배로 계산한다.
    await page.evaluate(() => { document.body.onmousemove = (event) => { document.body.style.background = `hsl(${event.clientX * 7} 80% 60%)`; }; }); frames.length = 0; const taken = shoot.mock.calls.length;
    for (let turn = 0; turn < 60; turn += 1) { service.input(1, { kind: "mouse", type: "move", x: 50 + turn, y: 200, button: "left", clicks: 1 }); await new Promise((resolve) => setTimeout(resolve, 160 + turn % 12 * 12)); }
    expect(shoot.mock.calls.length - taken).toBeGreaterThan(5); expect(new Set(frames.map((frame) => frame.width))).toEqual(new Set([500]));
    // 휴대폰 크기로 흉내 낸 화면은 찍은 뒤에도 그 흉내가 그대로다. viewport를 적지 않은 페이지는 휴대폰에서 폭 980으로 배치된다.
    frames.length = 0; await service.command(1, "device", undefined, "phone"); await until(() => frames.at(-1)?.width === 390 && frames.at(-1)!.still); expect(imageSize(frames.at(-1)!.data)).toMatch(/^780x168[78]$/);
    for (let turn = 0; turn < 20; turn += 1) { service.input(1, { kind: "mouse", type: "move", x: 50 + turn, y: 200, button: "left", clicks: 1 }); await new Promise((resolve) => setTimeout(resolve, 160 + turn * 6)); }
    await until(() => frames.at(-1)!.still); expect(await page.evaluate(() => window.innerWidth)).toBe(980); const phone = frames.findIndex((frame) => frame.width === 390); expect(new Set(frames.slice(phone).map((frame) => frame.width))).toEqual(new Set([390]));
    // 에이전트가 겹쳐 찍어도 저마다 제 크기의 온전한 그림을 받고, 찍는 중에 크기를 바꿔도 되돌아가지 않는다.
    const shots = await Promise.all([1, 2, 1].map((density) => page.screenshot({ type: "jpeg", density }))); expect(shots.map((shot: Buffer) => imageSize(shot.toString("base64")).split("x")[0])).toEqual(["390", "780", "390"]);
    void page.screenshot({ type: "jpeg", density: 2 }); await service.command(1, "device", undefined, "fit");
    await until(() => frames.at(-1)!.width === 500 && frames.at(-1)!.still); expect(await page.evaluate(() => window.innerWidth)).toBe(500);
    // 선명한 장면을 찍는 중에 에이전트가 찍어도 화면이 멈추지 않고, 찍은 그림을 메모리에 붙들지 않는다.
    for (let turn = 0; turn < 5; turn += 1) {
      const taken = shoot.mock.calls.length; const count = frames.length; service.input(1, { kind: "mouse", type: "move", x: 50 + turn * 9, y: 200, button: "left", clicks: 1 });
      await until(() => shoot.mock.calls.length > taken); const started = Date.now(); await page.screenshot({ type: "jpeg", density: 1 }); await until(() => frames.length > count && frames.at(-1)!.still); expect(Date.now() - started).toBeLessThan(1_400);
    }
    expect(await page.sizing).toBeUndefined();
    // 찍을 때마다 1.5초를 넘겨도, 크기를 바꾼 뒤 찍기가 끝없이 되풀이되지 않는다.
    const main = page.sizer; const send = main.send.bind(main); const slow = vi.spyOn(main, "send").mockImplementation(async (...args: any[]) => { const result = await send(...args); if (args[0] === "Page.captureScreenshot") await new Promise((resolve) => setTimeout(resolve, 2_000)); return result; });
    const slowly = shoot.mock.calls.length; service.input(1, { kind: "mouse", type: "move", x: 120, y: 200, button: "left", clicks: 1 }); await until(() => shoot.mock.calls.length > slowly);
    await service.view(1, { width: 520, height: 800, scale: 3 }); await until(() => frames.at(-1)!.width === 520 && frames.at(-1)!.still); expect(shoot.mock.calls.length - slowly).toBeLessThanOrEqual(5); slow.mockRestore(); await service.view(1, { width: 500, height: 800, scale: 3 }); await until(() => frames.at(-1)!.width === 500);
    // 크롬이 멈춰 옛 크기로 늦게 되돌려도, 고른 크기로 다시 맞춘다.
    const { cdp } = (service as any).sessions.get(1); void page.exclusive(async () => { await new Promise((resolve) => setTimeout(resolve, 2_500)); await cdp.send("Emulation.setDeviceMetricsOverride", { width: 500, height: 800, deviceScaleFactor: 1, mobile: false }); });
    await service.command(1, "device", undefined, "phone"); await until(() => frames.at(-1)!.width === 390); await page.sized(); await vi.waitFor(async () => { expect(await page.evaluate(() => window.innerWidth)).toBe(980); expect(frames.at(-1)).toMatchObject({ width: 390, still: true }); }, { timeout: 5_000 });
    await service.command(1, "device", undefined, "fit");
    // 입력칸의 커서가 깜박여도 선명한 채로 있고 끝없이 찍지 않는다.
    await page.evaluate(() => { document.body.innerHTML = "<textarea style='width:300px;height:200px;font-size:40px'>글</textarea>"; document.querySelector("textarea")!.focus(); });
    await new Promise((resolve) => setTimeout(resolve, 4_000)); const typed = shoot.mock.calls.length; const seen = frames.length; expect(frames.at(-1)!.still).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 4_000)); expect(shoot.mock.calls.length).toBe(typed); expect(frames.slice(seen).every((frame) => frame.still)).toBe(true);
    frames.length = 0; await service.view(1, { width: 800, height: 500, scale: 1 }); await until(() => frames.length > 0); await new Promise((resolve) => setTimeout(resolve, 800)); expect(frames.some((frame) => frame.still)).toBe(false);
  }, 90_000);

  it("무거운 페이지를 찍는 동안 다른 페이지로 넘어가거나 확인창이 떠도 화면이 멈추거나 확대된 채 남지 않는다 (#364)", async () => {
    await service.open(1, `${local}/text`, 1); const session = (service as any).sessions.get(1); const { page } = session; await service.view(1, { width: 500, height: 800, scale: 2 });
    const other = new URL("/text", local); other.hostname = other.hostname === "localhost" ? "127.0.0.1" : "localhost"; const send = vi.spyOn(session.cdp, "send"); const shots = (): number => send.mock.calls.filter(([method]) => method === "Page.captureScreenshot").length;
    // 누른 뒤 먼저 오는 작은 장면. 선명한 그림은 배율을 새로 정해 찍으므로, 배율이 남은 것은 작은 장면에만 보인다.
    const small = async (): Promise<string> => {
      await until(() => frames.at(-1)?.still); const count = frames.length; service.input(1, { kind: "mouse", type: "move", x: 300, y: 700, button: "left", clicks: 1 }); await page.evaluate(() => { document.body.style.background = "#cde"; });
      await until(() => frames.length > count + 1 && frames.at(-1)!.still); return frames.slice(count).filter((frame) => !frame.still).at(-1)!.data;
    };
    const shootHeavy = async (wait: number): Promise<void> => {
      await page.goto(`${local}/text`); await page.evaluate(() => { document.body.innerHTML = `<style>i{display:inline-block;width:60px;height:40px;filter:blur(1px) drop-shadow(0 0 6px #176);box-shadow:0 0 30px 8px #f80;background:conic-gradient(red,blue,lime,red)}</style>${"<i></i>".repeat(4_000)}`; });
      const taken = shots(); service.input(1, { kind: "mouse", type: "move", x: 50 + wait, y: 200, button: "left", clicks: 1 }); await page.evaluate(() => { document.body.style.background = "#fed"; }); await vi.waitFor(() => { if (shots() === taken) throw new Error("아직"); }, { timeout: 20_000, interval: 5 });
      await new Promise((resolve) => setTimeout(resolve, wait));
    };
    await page.goto(other.href); const good = await small(); frames.length = 0;
    for (const [target, wait] of [[other.href, 20], [other.href, 200], [`${local}/text`, 20], [`${local}/text`, 200]] as const) {
      await shootHeavy(wait); const before = frames.length; await page.goto(target, { timeout: 30_000 }); const arrived = Date.now(); await until(() => frames.length > before && frames.at(-1)!.still); expect(Date.now() - arrived).toBeLessThan(5_000);
      expect(await small() === good, `${target} ${wait}ms`).toBe(true);
    }
    await shootHeavy(20); await page.evaluate(() => { setTimeout(() => alert("찍는 중"), 0); }); await until(() => session.dialog); await new Promise((resolve) => setTimeout(resolve, 2_000)); await service.answerDialog(1, true, undefined);
    const { length } = frames; await page.goto(other.href); await until(() => frames.length > length && frames.at(-1)!.still); expect(await small() === good).toBe(true);
    expect(await page.evaluate(() => window.innerWidth)).toBe(500); expect(new Set(frames.map((frame) => frame.width))).toEqual(new Set([500]));
    // 휴대폰 흉내도 풀리지 않는다. viewport를 적지 않은 페이지는 휴대폰에서 더 넓게 배치된다.
    await service.command(1, "device", undefined, "phone"); await page.goto(other.href); const mobile = (): Promise<unknown> => page.evaluate(() => [window.innerWidth, document.documentElement.clientWidth, window.devicePixelRatio]); await until(() => frames.at(-1)?.width === 390 && frames.at(-1)!.still); const layout = await mobile();
    await shootHeavy(20); await page.goto(other.href); // 선명한 장면은 이동이 끝났다는 답보다 먼저 올 수 있어, 새 문서의 장면인지로 본다.
    await until(() => frames.at(-1)!.still && frames.at(-1)!.page === page.documentKey()); expect(layout).toEqual([980, 980, 2]); await vi.waitFor(async () => expect(await mobile()).toEqual(layout));
    // 버린 찍기를 크롬이 뒤늦게 끝내도 풀린 채로 남지 않는다.
    await new Promise((resolve) => setTimeout(resolve, 2_500)); await vi.waitFor(async () => expect(await mobile()).toEqual(layout));
  }, 90_000);

  outside("승인을 기다리는 사이 사용자가 값을 고치면 실행하지 않고 다시 묻는다 (#308)", async () => {
    await service.open(1, external, 1);
    const session = (service as any).sessions.get(1);
    session.lastUserInputAt = 0;
    await service.view(1, { width: 800, height: 600, scale: 1 });
    permit(1, "0.0.0.0");
    const attempt = async (input: Parameters<typeof service.input>[1]): Promise<unknown> => {
      session.lastUserInputAt = 0;
      const remove = ref((await service.agentRead(1, false)).content, "결제");
      const acting = service.agentAct(1, { action: "click", ref: remove }).catch((error: Error) => error.message);
      await until(() => last().approval?.kind === "action");
      void service.view(1, { width: 800, height: 600, scale: 1 }).catch(() => undefined);
      await until(() => session.viewers.has(1));
      service.input(1, input);
      service.decide(1, last().approval!.id, true, 1);
      return acting;
    };
    expect(await attempt({ kind: "key", key: "Tab", modifiers: [] })).toContain("화면이 바뀌었");
    // 화면을 내려 보기만 한 것은 막지 않는다.
    expect(await attempt({ kind: "wheel", x: 5, y: 5, dx: 0, dy: 10 })).toHaveProperty("content");
    // 숫자 칸을 고른 채로는 휠로도 값이 바뀐다.
    await session.page.locator("[name=count]").focus();
    expect(await attempt({ kind: "wheel", x: 5, y: 5, dx: 0, dy: 10 })).toContain("다시 읽고 시도해 주세요");
    // 허용한 뒤 누를 자리를 찾는 사이에 사용자가 손을 대거나, 댔다가 떼거나, AI를 멈추면 누르지 않는다. 마우스를 옮기는 것은 상관없다.
    const { page } = session; const aim = page.clickTarget; const hover = { kind: "mouse", type: "move", x: 5, y: 5, button: "left", clicks: 1 } as const; await page.evaluate(() => { (document.activeElement as HTMLElement).blur(); document.title = "그대로"; });
    const touch = (type: "start" | "end" | "cancel"): void => service.input(1, { kind: "touch", type, id: "z", page: page.documentKey(), x: 5, y: 5, t: 0 });
    for (const between of [() => touch("start"), () => { touch("start"); touch("end"); }, () => service.command(1, "pause")]) {
      let count = 0; page.clickTarget = async (...args: unknown[]) => { if (count++ === 0) await between(); return aim.apply(page, args); };
      try { expect(await attempt(hover)).toEqual(expect.stringMatching(/다시 읽고|화면이 바뀌었/)); expect(count).toBeGreaterThan(0); expect(await page.title()).toBe("그대로"); } finally { page.clickTarget = aim; touch("cancel"); await service.command(1, "resume"); await session.inputQueue; }
    }
    expect(await attempt(hover)).toHaveProperty("content");
  }, 40_000);

  outside("사이트 허용을 기다리는 사이 사용자가 고친 화면은 다시 읽어야 조작한다 (#308)", async () => {
    const opened = await service.agentOpen(1, external);
    const session = (service as any).sessions.get(1);
    const target = ref(opened.content, "검색");
    const acting = service.agentAct(1, { action: "click", ref: target }).catch((error: Error) => error.message);
    await until(() => last().approval?.kind === "site");
    service.view(1, { width: 800, height: 600, scale: 1 });
    await until(() => session.viewers.has(1));
    service.input(1, { kind: "key", key: "Tab", modifiers: [] });
    service.decide(1, last().approval!.id, true, 1);
    expect(await acting).toContain("다시 읽고 시도해 주세요");
    session.lastUserInputAt = 0;
    const again = ref((await service.agentRead(1, false)).content, "검색");
    expect((await service.agentAct(1, { action: "click", ref: again })).title).toBe("검색됨");
  }, 30_000);

  outside("읽은 뒤 사용자가 탭을 바꿨거나 아직 읽지 않았으면 조작하지 않는다 (#308)", async () => {
    await service.open(1, external, 1);
    const session = (service as any).sessions.get(1);
    await service.view(1, { width: 800, height: 600, scale: 1 });
    permit(1, "0.0.0.0");
    session.lastUserInputAt = 0;
    await expect(service.agentAct(1, { action: "press", key: "Tab" })).rejects.toThrow("먼저 화면을 읽어 주세요");
    await service.agentRead(1, false);
    const first = session.page;
    const other = await session.context.newPage();
    await other.goto(external);
    await until(() => session.page === other);
    // 페이지가 스스로 연 탭으로 넘어간 때도 같다.
    await expect(service.agentAct(1, { action: "press", key: "Tab" })).rejects.toThrow("다시 읽고 시도해 주세요");
    await service.agentRead(1, false);
    await service.command(1, "selectTab", session.context.pages().indexOf(first));
    await service.command(1, "selectTab", session.context.pages().indexOf(other));
    session.lastUserInputAt = 0;
    await expect(service.agentAct(1, { action: "press", key: "Tab" })).rejects.toThrow("다시 읽고 시도해 주세요");
    await service.agentRead(1, false);
    expect(await service.agentAct(1, { action: "press", key: "Tab" })).toHaveProperty("content");
    // 같은 주소를 다시 열어도 읽은 화면이 아니다. 누르지 않고 새로 읽은 화면을 준다.
    await other.goto(external); const pressed = vi.spyOn(other.keyboard, "press");
    expect(await service.agentAct(1, { action: "press", key: "Tab" })).toMatchObject({ acted: false }); expect(pressed).not.toHaveBeenCalled();
  }, 40_000);

  outside("읽기 전에 물어야 하는 탭은 제목을 주지 않고, 사진을 찍는 사이 넘어간 화면은 버린다 (#308)", async () => {
    await service.open(1, external, 1);
    await service.command(1, "markSignedIn");
    const session = (service as any).sessions.get(1);
    const page = await session.context.newPage();
    await page.goto(local);
    await until(() => session.page === page);
    session.lastUserInputAt = 0;
    const result = await service.agentRead(1, false);
    expect(result.tabs).toEqual([{ index: 0, title: "0.0.0.0", active: false }, { index: 1, title: "시험", active: true }]);

    const shoot = page.screenshot.bind(page);
    page.screenshot = async (options: unknown) => { await page.goto(external); return shoot(options); };
    await expect(service.agentRead(1, true)).rejects.toThrow("화면이 바뀌었습니다");
    // 다른 사이트에 갔다가 같은 주소로 돌아와도 섞인 화면은 버린다.
    await page.goto(local);
    page.screenshot = async (options: unknown) => { await page.goto(external); const image = await shoot(options); await page.goto(local); return image; };
    await expect(service.agentRead(1, true)).rejects.toThrow("화면이 바뀌었습니다");
    await service.command(1, "selectTab", 0);
    await service.command(1, "unmarkSignedIn");
  }, 40_000);

  outside("QR이나 패스키로 로그인한 사이트는 사용자가 표시하면 읽기 전에 묻고, 앞서 허용한 채팅에도 다시 묻는다 (#304)", async () => {
    const opened = await service.agentOpen(1, external);
    expect(last()).toMatchObject({ site: "0.0.0.0", signedIn: false });
    const acting = service.agentAct(1, { action: "click", ref: ref(opened.content, "검색") });
    await until(() => last().approval?.kind === "site");
    service.decide(1, last().approval!.id, true, 1);
    await acting;
    expect(await service.agentRead(1, false)).toHaveProperty("content");

    expect(await service.command(1, "markSignedIn")).toMatchObject({ signedIn: true });
    (service as any).sessions.get(1).lastUserInputAt = 0;
    const reading = service.agentRead(1, false);
    await until(() => last().approval);
    expect(last().approval).toMatchObject({ kind: "site", summary: "로그인해 둔 0.0.0.0 읽기" });
    service.decide(1, last().approval!.id, false, 1);
    expect(await reading).toMatchObject({ status: "denied" });
    // 브라우저를 껐다 켜도 표시가 남고, 지우면 묻지 않는다.
    await service.close(1);
    expect(await service.open(1, external, 1)).toMatchObject({ signedIn: true });
    expect(await service.command(1, "unmarkSignedIn")).toMatchObject({ signedIn: false });
    // 다른 사이트에서 비밀번호를 넣고 이어서 로그인된 곳도, 로그인하기 전에 받은 허용을 거둔다.
    await service.open(1, local, 1);
    const session = (service as any).sessions.get(1);
    await service.view(1, { width: 800, height: 600, scale: 1 });
    permit(1, "0.0.0.0");
    await session.page.focus("[name=pw]");
    service.input(1, { kind: "text", text: "x" });
    await until(() => session.loginUntil > Date.now());
    expect(await service.open(1, external, 1)).toMatchObject({ signedIn: true });
    expect(granted(1)).toEqual([]);
    await service.command(1, "unmarkSignedIn");
    (service as any).sessions.get(1).lastUserInputAt = 0;
    expect(await service.agentRead(1, false)).toHaveProperty("content");

    expect(await service.open(1, local, 1)).toMatchObject({ site: "", signedIn: false });
    await expect(service.command(1, "markSignedIn")).rejects.toThrow("표시할 화면이 아닙니다");
  }, 40_000);

  outside("내부망 화면은 채팅마다 처음 읽을 때 묻고, 기다리는 사이 넘어간 화면은 읽지 않는다 (#304)", async (context) => {
    if (!internal) return context.skip();
    const opening = service.agentOpen(1, internal);
    // 새 브라우저가 준비되는 동안에는 첫 상태도 아직 도착하지 않을 수 있다.
    await vi.waitFor(() => expect(states.at(-1)?.approval).toBeTruthy(), { timeout: 30_000, interval: 100 });
    expect(last().approval).toMatchObject({ kind: "site", summary: `내부망의 ${new URL(internal).hostname} 읽기` });
    // 허락하기 전에는 접속하지도 않는다.
    expect(last().url).toBe("");
    service.decide(1, last().approval!.id, true, 1);
    expect(await opening).toHaveProperty("content");
    expect(await service.agentRead(1, false)).toHaveProperty("content");

    const other = service.agentRead(3, false);
    await until(() => last().approval?.chatId === 3);
    await (service as any).sessions.get(1).page.goto(external);
    service.decide(3, last().approval!.id, true, 1);
    await expect(other).rejects.toThrow("화면이 바뀌었습니다");
  }, 40_000);

  it("실기기 시험용 브라우저는 누가 열어도 내부 화면을 못 열고, 사용자의 브라우저를 닫거나 로그인을 남기지 않는다 (#371)", async () => {
    const one = create({ cpuCores: 1, availableMemory: 8e9, cpuUsage: 0 }); database.prepare("UPDATE projects SET active = 2 WHERE id = 2").run();
    try {
      await one.open(1, local, 1); (one as any).sessions.get(1).viewers.clear(); await expect(one.open(2, "", 1)).rejects.toThrow("동시에 켤 수 있는"); expect((one as any).sessions.has(1)).toBe(true);
      await one.close(1); for (const url of [local, "192.168.0.1", "localhost:3000"]) await expect(one.open(2, url, 1), url).rejects.toThrow("내부망"); await expect(one.agentOpen(2, local)).rejects.toThrow("내부망");
      expect(await isInsidePage("https://example.com", async () => ["127.0.0.1"])).toBe(true); expect(await isInsidePage("https://example.com", async () => ["93.184.216.34"])).toBe(false);
      const session = (one as any).sessions.get(2); await session.context.addCookies([{ name: "sid", value: "1", domain: "example.com", path: "/" }]); await (one as any).saveCookies(session);
      expect((one as any).dependencies.vault.find("project", "2", "browser", "session-cookies") ?? null).toBeNull();
      // 파기를 시작하면 기다리던 열기 요청도 다시 켜지 못한다.
      const closing = (one as any).stop(session); const late = expect(one.open(2, "", 1)).rejects.toThrow("이미 지운"); await Promise.all([closing, one.discard(2), late]); expect((one as any).sessions.size).toBe(0);
      expect(fs.existsSync(path.join(root, "browser-profiles", "project-2"))).toBe(false);
    } finally { database.prepare("UPDATE projects SET active = 1 WHERE id = 2").run(); await one.shutdown(); }
  }, 40_000);

  it("미리 켤 때는 자리가 없으면 다른 브라우저를 끄지 않고, 있으면 빈 화면으로 켜 둔다", async () => {
    const one = create({ cpuCores: 1, availableMemory: 8e9, cpuUsage: 0 });
    try {
      expect(await one.warm(1, 1, "ko")).toMatchObject({ running: true, url: "" }); (one as any).sessions.get(1).viewers.clear();
      expect((await one.warm(2, 1)).running).toBe(false); expect([...(one as any).sessions.keys()]).toEqual([1]); expect((await one.warm(1, 1)).running).toBe(true);
      // 주소를 넣으면 앞서처럼 쉬는 것을 끄고 켠다.
      expect((await one.open(2, "", 1)).running).toBe(true); expect([...(one as any).sessions.keys()]).toEqual([2]);
    } finally { await one.shutdown(); }
  }, 40_000);

  it("미리 켜기가 차례를 기다리는 사이 자리가 차면 그만두고, 끄거나 지우는 중에는 다시 켜지 않으며, 그사이 연 것은 연다", async () => {
    database.exec("INSERT INTO projects(id, name, path) VALUES (3, 'c', '/tmp/c'); INSERT INTO chats(id, project_id, provider, title, tmux_name) VALUES (4, 3, 'claude', 'd', 't4')");
    const one = create({ cpuCores: 2, availableMemory: 8e9, cpuUsage: 0 }); const running = (): number[] => [...(one as any).sessions.keys()].sort();
    try {
      await one.open(1, local, 1); await (one as any).sessions.get(1).page.evaluate(() => { document.title = "쓰던 글"; });
      const [, spare] = await Promise.all([one.open(2, "", 1), one.warm(4, 1)]); expect(spare.running).toBe(false); expect(running()).toEqual([1, 2]); expect(await (one as any).sessions.get(1).page.title()).toBe("쓰던 글");
      const closing = one.close(2); await one.warm(2, 1); await closing; expect(running()).toEqual([1]); const clearing = one.clear(2, 1); await one.warm(2, 1); await clearing; expect(running()).toEqual([1]);
      // 미리 켜기가 줄을 선 사이 같은 곳을 직접 열면 보통 여는 것이 된다.
      const first = one.open(2, "", 1); const warm = one.warm(4, 1); const opened = await one.open(4, "", 1); await Promise.all([first, warm]); expect(opened.running).toBe(true); expect(running()).toContain(3); expect(running()).toHaveLength(2);
      // 자리가 모자라면 쓰던 것보다 미리 켠 빈 것부터 닫는다. 그것을 보고 있어도 마찬가지다.
      await one.close(2); await one.close(4); await one.open(1, local, 1); await (one as any).sessions.get(1).page.evaluate(() => { document.title = "쓰던 글"; }); await one.warm(2, 1); await one.view(2, { width: 800, height: 600, scale: 1 }); expect(running()).toEqual([1, 2]);
      await one.open(4, "", 1); expect(running()).toEqual([1, 3]); expect(await (one as any).sessions.get(1).page.title()).toBe("쓰던 글");
      // 켜는 도중에 직접 연 것은 빈 것으로 남지 않는다.
      await one.close(4); const early = one.warm(4, 1); await Promise.resolve(); await one.open(4, "", 1); await early; expect((one as any).spare.size).toBe(0);
    } finally { await one.shutdown(); database.exec("DELETE FROM chats WHERE id = 4; DELETE FROM projects WHERE id = 3"); }
  }, 40_000);

  it("동시에 켜도 한도를 넘지 않고, 지운 프로젝트의 브라우저와 로그인을 지운다 (#303)", async () => {
    const one = create({ cpuCores: 1, availableMemory: 8e9, cpuUsage: 0 });
    try {
      // 자리가 하나면 먼저 연 쪽은 페이지를 여는 중에도 비켜 줄 수 있다.
      const [, second] = await Promise.allSettled([one.open(1, local, 1), one.open(2, local, 1)]);
      expect(second.status).toBe("fulfilled");
      expect((one as any).sessions.size).toBe(1);
      await one.open(2, `${local}/login`, 1);
      database.prepare("UPDATE projects SET active = 0 WHERE id = 2").run();
      await (one as any).sweep();
      expect((one as any).sessions.has(2)).toBe(false);
      expect(fs.existsSync(path.join(root, "browser-profiles", "project-2"))).toBe(false);
    } finally {
      database.prepare("UPDATE projects SET active = 1 WHERE id = 2").run();
      await one.shutdown();
    }
  }, 40_000);

  it("콘솔 오류와 실패한 요청을 모아 에이전트에게도 주고, 새 화면을 열면 비운다 (#292)", async () => {
    await service.open(1, `${local}/broken`, 1);
    await until(() => last().problems === 3);
    const problems = service.listProblems(1);
    expect(problems.find((item) => item.kind === "console")).toMatchObject({ text: "같은 오류", count: 3 });
    expect(problems.find((item) => item.kind === "request")).toMatchObject({ text: "GET 404", url: `${local}/missing.json` });
    expect(problems.find((item) => item.kind === "error")!.text).toContain("계산 실패");
    expect(JSON.stringify(problems)).not.toContain("SECRET");
    expect((await service.agentRead(1, false)).problems).toHaveLength(3);
    await service.open(1, local, 1);
    expect(service.listProblems(1)).toEqual([]);
    expect(service.state(1).problems).toBe(0);
    expect(await service.agentRead(1, false)).not.toHaveProperty("problems");
  }, 30_000);

  it("휴대폰 크기로 바꾸면 장면과 배치가 바뀌고, 보는 칸의 크기가 달라져도 유지된다 (#292)", async () => {
    await service.open(1, `${local}/broken`, 1);
    await service.view(1, { width: 900, height: 700, scale: 1 });
    const { page } = (service as any).sessions.get(1);
    const color = (): Promise<string> => page.evaluate(() => getComputedStyle(document.querySelector("h1")!).color);
    expect(await color()).toBe("rgb(0, 0, 0)");
    await service.agentRead(1, false);
    expect((await service.command(1, "device", undefined, "phone")).device).toBe("phone");
    await until(() => frames.at(-1)?.width === 390);
    expect(await color()).toBe("rgb(255, 0, 0)");
    await service.view(1, { width: 700, height: 500, scale: 1 });
    expect(await page.evaluate(() => window.innerWidth)).toBe(390);
    // 배치가 바뀌었으므로 앞서 읽은 화면으로는 조작하지 못한다.
    await expect(service.agentAct(1, { action: "press", key: "Tab" })).rejects.toThrow("다시 읽고");
    // AI가 다른 크기로 확인하고 돌려놓으면 사용자가 고른 휴대폰 크기로 돌아온다.
    for (const [device, width] of [["desktop", 1_440], ["fit", 390]] as const) { const read = await service.agentAct(1, { action: "set_device", device }); expect(read.image).toBeTruthy(); expect(await page.evaluate(() => window.innerWidth)).toBe(width); }
    await service.command(1, "device", undefined, "fit"); expect(await page.evaluate(() => window.innerWidth)).toBe(700);
    await expect(service.command(1, "device", undefined, "watch")).rejects.toThrow("화면 크기");
    await expect(service.command(1, "device", undefined, "toString")).rejects.toThrow("화면 크기");
  }, 30_000);

  // 사용자처럼 진짜 마우스로 누른다.
  const pressOn = async (page: any, selector: string): Promise<void> => {
    const spot = await page.evaluate((wanted: string) => { const { left, top, width, height } = document.querySelector(wanted)!.getBoundingClientRect(); return { x: left + width / 2, y: top + height / 2 }; }, selector);
    for (const type of ["down", "up"] as const) service.input(1, { kind: "mouse", type, ...spot, button: "left", clicks: 1 });
  };
  // 서버가 받은 기기 표기로 만든 제목을 본다.
  // 휴대폰을 고른 뒤 주소를 연다.
  const openAsPhone = async (url: string): Promise<any> => { await service.open(1, null, 1, "ko"); await service.command(1, "device", undefined, "phone"); return service.open(1, url, 1); };
  const kinds = (page: any, title: string): Promise<void> => vi.waitFor(async () => expect(await page.title()).toBe(title), { timeout: 6_000 });

  outside("휴대폰 크기를 고르면 휴대폰용 페이지를 열고, 되돌리면 PC용을 연다. #으로 옮긴 자리도 남는다 (#370)", async () => {
    await service.open(1, `${external}/sniff#/orders/7`, 1); await service.view(1, { width: 900, height: 700, scale: 1 });
    const { page, context } = (service as any).sessions.get(1); const agent = (item = page): Promise<string> => item.evaluate(() => navigator.userAgent);
    const before = await agent(); await kinds(page, "PC용");
    await service.command(1, "device", undefined, "phone"); await kinds(page, "휴대폰용"); await vi.waitFor(async () => expect(await page.evaluate(() => innerWidth)).toBe(390));
    // 주소의 # 뒤를 고쳐 쓰는 앱에서도 보던 자리가 남는다.
    expect(await page.evaluate(() => (window as any).route)).toBe("#/orders/7"); expect(service.state(1).notice).toBeNull();
    // 태블릿은 Mobile을 붙이지 않는다.
    await service.command(1, "device", undefined, "tablet"); await vi.waitFor(async () => expect(await agent()).toMatch(/Android(?!.*Mobile)/));
    await service.command(1, "device", undefined, "fit"); await kinds(page, "PC용"); expect(await agent()).toBe(before);
    // 휴대폰에서 보고 있으면 390이 아니라 그 휴대폰의 크기로 꽉 채우고, 가로로 돌리거나 다른 휴대폰으로 봐도 따라간다.
    await service.command(1, "device", undefined, "phone");
    for (const [width, height] of [[360, 560], [430, 800], [820, 330]]) { await service.view(1, { width, height, scale: 1, touch: "phone" }); await until(() => frames.at(-1)?.width === width && frames.at(-1)!.height === height); }
    // 태블릿에서 휴대폰을 고르거나, 같은 폭이라도 PC에서 보면 정해 둔 휴대폰 크기다.
    await service.view(1, { width: 820, height: 1_000, scale: 1, touch: "tablet" }); await until(() => frames.at(-1)?.width === 390);
    await service.view(1, { width: 820, height: 600, scale: 1, touch: null }); await until(() => frames.at(-1)?.width === 390 && frames.at(-1)!.height === 844);
    // 가로로 놓은 태블릿은 채팅 옆 칸이 좁아도 태블릿이라, 줄여 보이지 않고 칸을 꽉 채운다.
    await service.command(1, "device", undefined, "tablet"); await service.view(1, { width: 494, height: 900, scale: 1, touch: "tablet" }); await until(() => frames.at(-1)?.width === 494 && frames.at(-1)!.height === 900);
    expect(context.pages()).toHaveLength(1);
  }, 60_000);

  outside("글을 쓰거나 누른 페이지와 폼을 보낸 결과는 다시 열지 않고, 새로고침하면 맞는 페이지가 열린다고 알린다 (#370)", async () => {
    await service.open(1, `${external}/sniff`, 1); await service.view(1, { width: 900, height: 700, scale: 1 }); const { page } = (service as any).sessions.get(1);
    const notice = (): string => JSON.stringify(service.state(1).notice ?? "");
    await page.evaluate(() => { document.querySelector("input")!.focus(); }); service.input(1, { kind: "text", text: "쓰던 글" }); await vi.waitFor(async () => expect(await page.evaluate(() => document.querySelector("input")!.value)).toBe("쓰던 글"));
    await service.command(1, "device", undefined, "phone"); await until(() => frames.at(-1)?.width === 390); expect(await page.evaluate(() => document.querySelector("input")!.value)).toBe("쓰던 글"); expect(notice()).toContain("새로고침하면");
    // 도로 돌려도 그대로이고, 안내도 사라진다.
    await service.command(1, "device", undefined, "fit"); expect(await page.evaluate(() => document.querySelector("input")!.value)).toBe("쓰던 글"); expect(notice()).not.toContain("새로고침하면");
    // 폼을 보낸 결과는 두 번 보내지 않는다.
    posted = 0; await page.evaluate(() => { document.querySelector("form")!.submit(); }); await until(() => posted === 1); await page.waitForLoadState(); await kinds(page, "PC용");
    await service.command(1, "device", undefined, "phone"); await new Promise((resolve) => setTimeout(resolve, 500)); expect(posted).toBe(1); await kinds(page, "PC용"); expect(notice()).toContain("새로고침하면");
    // 다른 곳으로 가면 휴대폰용이 열리고 안내가 사라진다.
    await page.goto(`${external}/sniff`); await kinds(page, "휴대폰용"); expect(notice()).not.toContain("새로고침하면");
  }, 40_000);

  outside("다른 탭으로 옮기거나 새 창 링크를 눌러도 휴대폰용 페이지가 열린다 (#370)", async () => {
    await service.open(1, `${external}/sniff`, 1); await service.view(1, { width: 900, height: 700, scale: 1 }); const session = (service as any).sessions.get(1); const first = session.page;
    await service.command(1, "newTab"); const second = session.page; await second.goto(`${external}/sniff`); await kinds(second, "PC용");
    await service.command(1, "device", undefined, "phone"); await kinds(second, "휴대폰용"); expect(await first.title()).toBe("PC용");
    await service.command(1, "selectTab", session.launched.pages().indexOf(first)); await kinds(first, "휴대폰용");
    // 크롬은 사람이 누른 것이 아니면 새 창을 막으므로 진짜 마우스로 누른다.
    await pressOn(first, "a");
    await until(() => session.launched.pages().length === 3); await until(() => ![first, second].includes(session.page)); await kinds(session.page, "휴대폰용");
  }, 40_000);

  outside("연 창과 이어진 새 창은 그 안에서 옮긴 뒤에도 다시 열지 않는다 (#370)", async () => {
    await service.open(1, `${external}/sniff`, 1); await service.view(1, { width: 900, height: 700, scale: 1 }); const session = (service as any).sessions.get(1); const first = session.page;
    await pressOn(first, "button"); await until(() => session.launched.pages().length === 2 && session.page !== first); const popup = session.page; await kinds(popup, "PC용"); expect(popup.tied).toBe(true);
    // 로그인 창이 다음 단계로 넘어간 것과 같다. 한 번만 쓰는 주소일 수 있다.
    await popup.evaluate(() => { location.href = "/sniff?step2"; }); await until(() => popup.url().includes("step2")); await popup.waitForLoadState(); asked = [];
    await service.command(1, "device", undefined, "phone"); await until(() => frames.at(-1)?.width === 390); await new Promise((resolve) => setTimeout(resolve, 500)); expect(asked).toEqual([]); expect(JSON.stringify(service.state(1).notice)).toContain("새로고침하면");
    await service.command(1, "reload"); await kinds(popup, "휴대폰용"); expect(service.state(1).notice).toBeNull();
  }, 40_000);

  outside("다시 여는 동안에는 글자와 누르기를 받지 않아 쓴 글이 사라지지 않고, 굴려도 새 페이지가 끝까지 열린다 (#370)", async () => {
    await service.open(1, `${external}/sniff?slow`, 1); await service.view(1, { width: 900, height: 700, scale: 1 }); const session = (service as any).sessions.get(1); const { page } = session;
    let release!: () => void; asked = []; hold = new Promise((resolve) => { release = resolve; }); await page.evaluate(() => { document.querySelector("input")!.focus(); });
    // 답이 오지 않는 동안에도 바뀐 크기의 화면이 나오고, 다시 여는 중이라고 알린다. 크롬은 그동안 옛 페이지로 가는 명령을 붙잡아 두므로 옛 페이지에 묻지 않는다.
    await service.command(1, "device", undefined, "phone"); await until(() => asked.length === 1); await until(() => frames.at(-1)?.width === 390); expect(service.state(1)).toMatchObject({ notice: null, renewing: true });
    const { userInputs } = session; service.input(1, { kind: "text", text: "쓰던 글" }); service.input(1, { kind: "mouse", type: "down", x: 20, y: 20, button: "left", clicks: 1 }); expect(session.userInputs).toBe(userInputs);
    // 넘어가는 순간까지 쉬지 않고 굴린다.
    // 옛 화면을 보고 굴린 것이 새 페이지에 한꺼번에 들어가면 중간부터 보인다. 새 문서가 온 뒤에 굴린 몫만 움직인다.
    let late = 0; const old = page.documentKey(); const rolling = setInterval(() => { if (page.documentKey() !== old) late += 10; service.input(1, { kind: "wheel", x: 100, y: 100, dx: 0, dy: 10 }); }, 15); await new Promise((resolve) => setTimeout(resolve, 200));
    release(); await kinds(page, "늦게 온 것"); clearInterval(rolling); await session.inputQueue; await until(() => !service.state(1).renewing); expect(service.state(1).notice).toBeNull(); expect(page.document.touched).toBe(false); await new Promise((resolve) => setTimeout(resolve, 200)); expect(await page.evaluate(() => scrollY)).toBeLessThanOrEqual(late);
    // 다 열린 뒤에는 다시 쓸 수 있고, 만지지 않은 다른 탭으로 옮겨도 글을 쓴 탭은 다시 열지 않는다.
    await page.goto(`${external}/sniff`); await kinds(page, "휴대폰용"); const memo = (): Promise<string> => page.evaluate(() => document.querySelector("input")!.value);
    await page.evaluate(() => { document.querySelector("input")!.focus(); }); service.input(1, { kind: "text", text: "쓰던 글" }); await vi.waitFor(async () => expect(await memo()).toBe("쓰던 글"));
    await service.command(1, "newTab"); const second = session.page; await second.goto(`${external}/sniff`); await kinds(second, "휴대폰용"); await service.command(1, "selectTab", 0); await service.command(1, "device", undefined, "tablet"); void service.command(1, "device", undefined, "fit"); void service.command(1, "device", undefined, "phone"); await service.command(1, "selectTab", 1);
    await new Promise((resolve) => setTimeout(resolve, 500)); expect(await memo()).toBe("쓰던 글"); await kinds(second, "휴대폰용");
  }, 40_000);

  outside("다른 주소로 가는 중에 크기를 바꾸면 가던 곳이 고른 기기용으로 열린다. 그 주소가 새 문서를 주지 않으면 보던 것을 다시 연다 (#370)", async () => {
    await service.open(1, `${external}/sniff`, 1); await service.view(1, { width: 900, height: 700, scale: 1 }); const { page } = (service as any).sessions.get(1); await kinds(page, "PC용");
    let release!: () => void; asked = []; hold = new Promise((resolve) => { release = resolve; });
    const going = page.goto(`${external}/sniff?slow`); await until(() => asked.length === 1); const picked = service.command(1, "device", undefined, "phone"); await new Promise((resolve) => setTimeout(resolve, 300));
    expect(asked).toHaveLength(1); expect(page.url().split("#")[0]).toBe(`${external}/sniff`); release(); await Promise.all([going, picked]); await kinds(page, "휴대폰용"); expect(page.url().split("#")[0]).toBe(`${external}/sniff?slow`);
    // 가던 곳이 답을 주지 않고 끝나면(204) 미뤄 둔 일을 이어서 한다.
    gone = 1; hold = null; asked = []; await page.evaluate(() => { location.href = "/sniff?gone"; }); await until(() => gone === 2); await service.command(1, "device", undefined, "fit"); await kinds(page, "PC용"); expect(page.url().split("#")[0]).toBe(`${external}/sniff?slow`);
    // 크롬 창에서 직접 누른 페이지는 WAM이 보지 못했어도 다시 열지 않는다.
    // 크롬은 새 페이지를 처음 그리기 전의 누르기를 버리므로, 받을 때까지 누른다.
    await vi.waitFor(async () => {
      for (const type of ["mousePressed", "mouseReleased"]) await page.mainSession.send("Input.dispatchMouseEvent", { type, x: 5, y: 300, button: "left", clickCount: 1 });
      expect(await page.evaluate(() => (navigator as any).userActivation.hasBeenActive)).toBe(true);
    }, { timeout: 5_000 }); asked = [];
    await service.command(1, "device", undefined, "phone"); await new Promise((resolve) => setTimeout(resolve, 400)); expect(asked).toEqual([]); expect(JSON.stringify(service.state(1).notice)).toContain("새로고침하면");
  }, 40_000);

  outside("AI가 크기를 확인하고 돌려놓으면 사용자가 고른 휴대폰 크기로 돌아간다 (#370)", async () => {
    await openAsPhone(`${external}/sniff`); await service.view(1, { width: 384, height: 700, scale: 1, touch: "phone" }); const session = (service as any).sessions.get(1); const { page } = session; await until(() => frames.at(-1)?.width === 384); await kinds(page, "휴대폰용");
    // 로그인해 둔 사이트라 물어야 하면, 허용하기 전에는 다시 열지 않는다.
    await service.command(1, "markSignedIn"); asked = []; const looking = service.agentAct(1, { action: "set_device", device: "desktop" }); await until(() => last().approval); await new Promise((resolve) => setTimeout(resolve, 200)); expect(asked).toEqual([]); expect(service.state(1).device).toBe("phone");
    // 허용하면 다 열린 PC용 페이지를 돌려준다.
    service.decide(1, last().approval!.id, true, 1); expect(await looking).toMatchObject({ title: "PC용" }); await until(() => frames.at(-1)?.width === 1_440); expect(service.state(1)).toMatchObject({ device: "desktop", deviceByAgent: true });
    expect(await service.agentAct(1, { action: "set_device", device: "fit" })).toMatchObject({ title: "휴대폰용" }); await until(() => frames.at(-1)?.width === 384); expect(service.state(1).device).toBe("phone");
    // 다시 열 수 없는 페이지면 옛 페이지라고 알린다.
    page.touch(); expect((await service.agentAct(1, { action: "set_device", device: "desktop" })).sizeNotice).toContain("그대로"); await service.agentAct(1, { action: "set_device", device: "fit" });
    // AI가 휴대폰으로 볼 때는 사용자의 화면과 상관없이 정해 둔 크기다.
    session.agentDevice = "phone"; await (service as any).resize(session); await until(() => frames.at(-1)?.width === 390); await service.command(1, "device", undefined, "phone"); await until(() => frames.at(-1)?.width === 384); expect(session.agentDevice).toBeNull();
  }, 40_000);

  outside("날짜만 고른 페이지도 지키고, 그대로 둔 페이지가 주소를 고쳐도 장면을 끊지 않으며, 새 문서를 주지 않는 주소는 한 번만 다시 연다 (#370)", async () => {
    await service.open(1, `${external}/sniff`, 1); await service.view(1, { width: 900, height: 700, scale: 1 }); const session = (service as any).sessions.get(1); const { page } = session;
    await page.locator("input[type=date]").fill("2026-12-30"); await service.command(1, "device", undefined, "phone"); await until(() => frames.at(-1)?.width === 390);
    const value = (): Promise<string> => page.evaluate(() => document.querySelector<HTMLInputElement>("input[type=date]")!.value); expect(await value()).toBe("2026-12-30");
    const { stopFrames } = session; for (let turn = 0; turn < 3; turn += 1) await page.evaluate((at: number) => history.replaceState(null, "", `/sniff?at=${at}`), turn);
    await until(() => page.url().includes("at=2")); await new Promise((resolve) => setTimeout(resolve, 200)); expect(session.stopFrames).toBe(stopFrames);
    await service.command(1, "device", undefined, "fit"); gone = 0; await page.goto(`${external}/sniff?gone`);
    await service.command(1, "device", undefined, "phone"); await until(() => gone === 2); await until(() => JSON.stringify(service.state(1).notice).includes("새로고침하면")); await service.view(1, { width: 800, height: 700, scale: 1 }); await new Promise((resolve) => setTimeout(resolve, 300)); expect(gone).toBe(2);
  }, 40_000);

  outside("확인창이 떠 있을 때 크기를 바꿔도 멈추지 않고, 닫은 뒤에 이어서 바꾼다. 잇달아 바꾸면 마지막 것이 남는다 (#370)", async () => {
    await service.open(1, `${external}/sniff`, 1); await service.view(1, { width: 900, height: 700, scale: 1 }); const session = (service as any).sessions.get(1); const { page } = session;
    await page.evaluate(() => { setTimeout(() => alert("잠깐"), 0); }); await until(() => session.dialog);
    const from = Date.now(); await service.command(1, "device", undefined, "phone"); expect(Date.now() - from).toBeLessThan(3_000);
    await service.answerDialog(1, true, undefined); await kinds(page, "휴대폰용");
    void service.command(1, "device", undefined, "tablet"); void service.command(1, "device", undefined, "phone"); await service.command(1, "device", undefined, "fit");
    await kinds(page, "PC용"); await new Promise((resolve) => setTimeout(resolve, 500)); await page.goto(`${external}/sniff`); await kinds(page, "PC용");
  }, 40_000);

  outside("휴대폰을 고르고 주소를 열면 처음부터 휴대폰용을 연다 (#370)", async () => {
    asked = []; expect((await openAsPhone(`${external}/sniff`)).device).toBe("phone"); const { page } = (service as any).sessions.get(1); await kinds(page, "휴대폰용"); expect(asked).toEqual([true]);
    // 처음 도는 스크립트부터 휴대폰의 폭을 본다. 그 폭으로 배치를 정하는 사이트가 있다.
    expect(await page.evaluate(() => (window as any).first)).toBe(390);
    await service.command(1, "device", undefined, "fit"); await kinds(page, "PC용"); expect((await service.open(1, `${external}/sniff`, 1)).device).toBe("fit"); await kinds(page, "PC용");
  }, 40_000);

  it("개발 중인 로컬 페이지는 크기를 바꿔도 다시 열지 않아 채우던 내용이 남는다 (#370)", async () => {
    await service.open(1, `${local}/sniff`, 1); await service.view(1, { width: 900, height: 700, scale: 1 }); const { page } = (service as any).sessions.get(1);
    await page.evaluate(() => { (window as any).kept = "남음"; }); await service.command(1, "device", undefined, "phone"); await until(() => frames.at(-1)?.width === 390);
    expect(await page.evaluate(() => (window as any).kept)).toBe("남음"); expect(service.state(1).notice).toBeNull();
  }, 30_000);

  it("폭 980으로 줄어 보이는 페이지도 굴린 만큼 움직이고, 쉬지 않고 굴려도 빠뜨리지 않는다 (#369, #370)", async () => {
    await service.open(1, `${local}/names`, 1); await service.view(1, { width: 900, height: 700, scale: 2 }); const { page } = (service as any).sessions.get(1); const top = (): Promise<number> => page.evaluate(() => scrollY * visualViewport!.scale);
    await page.evaluate(() => { document.body.style.cssText = "height:9000px;background:linear-gradient(red,blue)"; });
    const roll = (dy: number): void => service.input(1, { kind: "wheel", x: 100, y: 300, dx: 0, dy }); const reach = (want: number): Promise<void> => vi.waitFor(async () => expect(Math.abs(await top() - want)).toBeLessThan(3), { timeout: 5_000 });
    roll(120.5); await reach(120.5);
    // 크기를 바꾼 바로 뒤에 굴려도 새 배율로 움직인다.
    await service.command(1, "device", undefined, "phone"); await vi.waitFor(async () => expect(await page.evaluate(() => visualViewport!.scale)).toBeLessThan(0.5), { timeout: 5_000 });
    const from = await top(); roll(120); await reach(from + 120); await until(() => Math.abs((frames.at(-1)?.scrollY ?? 0) - from - 120) < 3); expect(frames.at(-1)!.page).toBe(page.documentKey());
    for (let turn = 0; turn < 15; turn += 1) { roll(20); await new Promise((resolve) => setTimeout(resolve, 12)); } await reach(from + 420);
    // 페이지가 바빠도 굴린 만큼 모두 굴러간다.
    await page.evaluate(() => { const busy = (): void => { const end = performance.now() + 180; while (performance.now() < end); requestAnimationFrame(busy); }; requestAnimationFrame(busy); }); for (let turn = 0; turn < 5; turn += 1) roll(20); await reach(from + 520);
  }, 40_000);

  // 손가락 시험용 페이지. 아래로 길고, 안쪽으로 굴러가는 칸과 단추가 있다. 받은 신호를 차례로 적는다.
  const openTouch = async (): Promise<any> => {
    await service.open(1, `${local}/names`, 1); await service.view(1, { width: 900, height: 700, scale: 1 }); const session = (service as any).sessions.get(1); const { page } = session;
    await page.evaluate(() => {
      document.body.innerHTML = "<div id=inner style='height:200px;overflow:auto'><div style='height:3000px'>안쪽</div></div><button style='display:block;width:100%;height:100px' onclick='document.title+=`눌림`'>누르기</button><p>글</p>"; document.body.style.cssText = "margin:0;height:9000px";
      const seen: string[] = (window as any).seen = []; for (const type of ["touchstart", "touchend", "touchcancel", "click"]) addEventListener(type, () => seen.push(type));
    });
    await until(() => frames.length); const seen = (): Promise<string[]> => page.evaluate(() => (window as any).seen);
    const touch = (id: string, type: "start" | "move" | "end" | "cancel", y: number, t: number, key = page.documentKey()): void => service.input(1, { kind: "touch", type, id, page: key, x: 300, y, t });
    const swipe = async (from: number, to: number): Promise<void> => { touch("s", "start", from, 0); for (let step = 1; step <= 8; step += 1) { await new Promise((resolve) => setTimeout(resolve, 16)); touch("s", "move", from + (to - from) * step / 8, step * 16); } touch("s", "end", to, 140); };
    return { session, page, seen, touch, swipe };
  };

  it("손가락은 댄 화면과 댄 문서에서만 움직이고 떼며, 회선이 막혔다가 한꺼번에 와도 폰의 시간대로 튕긴다", async () => {
    const { session, page, seen, touch } = await openTouch(); const clear = (): Promise<void> => page.evaluate(() => { (window as any).seen.length = 0; });
    touch("a", "start", 600, 0); for (let step = 1; step <= 8; step += 1) touch("a", "move", 600 - step * 40, 200 + step * 16); touch("a", "end", 280, 330);
    await vi.waitFor(async () => expect(await page.evaluate(() => scrollY)).toBeGreaterThan(400), { timeout: 5_000 }); expect(session.finger).toBeNull(); await new Promise((resolve) => setTimeout(resolve, 1_500));
    // 0.3초보다 오래 막혔던 것도 지금보다 뒤의 때를 적지 않는다.
    touch("b", "start", 600, 0); touch("b", "move", 560, 900); touch("b", "end", 520, 916); await session.inputQueue; expect(session.fingerAt).toBeLessThanOrEqual(Date.now() / 1_000); await new Promise((resolve) => setTimeout(resolve, 800)); await clear();
    // 다른 화면이 새로 대면 앞의 것은 거두고, 앞의 화면이 떼도 새 손가락은 그대로다.
    touch("c", "start", 600, 0); touch("d", "start", 620, 0); touch("c", "move", 300, 20); touch("c", "end", 300, 30); await session.inputQueue; expect(session.finger).toMatchObject({ id: "d", x: 300, y: 620 });
    await vi.waitFor(async () => expect(await seen()).toEqual(["touchstart", "touchcancel", "touchstart"])); touch("d", "cancel", 0, 0); await vi.waitFor(async () => expect((await seen()).at(-1)).toBe("touchcancel")); expect(session.finger).toBeNull();
    // 앞 문서를 보고 댄 것은 새 문서에 닿지 않고, 댄 채로 문서가 바뀌면 거둔다.
    await clear(); const old = page.documentKey(); touch("e", "start", 600, 0); await service.open(1, `${local}/names?next`, 1); expect(page.documentKey()).not.toBe(old); touch("e", "end", 600, 40, old); await session.inputQueue; expect(session.finger).toBeNull();
    await page.evaluate(() => { const got: string[] = (window as any).seen = []; for (const type of ["touchstart", "click"]) addEventListener(type, () => got.push(type)); });
    touch("f", "start", 20, 0, old); touch("f", "end", 20, 40, old); await session.inputQueue; await new Promise((resolve) => setTimeout(resolve, 300)); expect(await seen()).toEqual([]);
  }, 40_000);

  it("탭을 옮기거나 확인창이 뜨면 대고 있던 손가락을 바로 거두고, 그때 댄 것과 옛 문서에 댄 것은 버린다", async () => {
    const { session, page, seen, touch } = await openTouch(); const tap = (id: string): void => { touch(id, "start", 250, 0); touch(id, "end", 250, 40); };
    touch("a", "start", 250, 0); await vi.waitFor(async () => expect(await seen()).toEqual(["touchstart"])); const first = session.launched.pages().indexOf(page);
    // 옮겼다가 돌아와도 되살아나지 않는다.
    await service.command(1, "newTab"); expect(session.finger).toBeNull(); await service.command(1, "selectTab", first); touch("a", "end", 250, 900); await vi.waitFor(async () => expect(await seen()).toEqual(["touchstart", "touchcancel"]));
    // 옛 문서에 늦게 댄 것은 지금 대고 있는 손가락을 건드리지 않는다.
    touch("b", "start", 600, 0); touch("c", "start", 250, 0, "옛 문서"); await session.inputQueue; expect(session.finger?.id).toBe("b"); touch("b", "cancel", 0, 0); await session.inputQueue;
    // 확인창이 떠 있을 때 누른 것은, 앞의 조작을 기다리는 사이 창이 닫혀도 누르지 않는다.
    touch("d", "start", 600, 0); await session.inputQueue; void page.evaluate(() => { setTimeout(() => confirm("지울까요?"), 0); }); await until(() => session.dialog); expect(session.finger).toBeNull(); let free = (): void => undefined; session.inputQueue = new Promise<void>((resolve) => { free = resolve; }); tap("e"); await service.answerDialog(1, true, undefined); free(); await session.inputQueue; await new Promise((resolve) => setTimeout(resolve, 300));
    // 줄에 선 채로 탭을 옮겼다가 돌아오거나 확인창이 떴다 닫혀도 누르지 않는다.
    const stall = (): (() => void) => { let go = (): void => undefined; session.inputQueue = new Promise<void>((resolve) => { go = resolve; }); return go; };
    let go = stall(); tap("g"); await service.command(1, "newTab"); await service.command(1, "selectTab", first); go(); await session.inputQueue;
    go = stall(); tap("i"); void page.evaluate(() => { setTimeout(() => confirm("또 지울까요?"), 0); }); await until(() => session.dialog); await service.answerDialog(1, true, undefined); go(); await session.inputQueue; await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await seen()).not.toContain("click"); tap("f"); await vi.waitFor(async () => expect(await seen()).toContain("click"));
  }, 40_000);

  it("AI가 읽은 뒤 손가락을 대면 굴리기만 했어도 다시 읽게 하고, 대고 있는 동안에는 뗄 때까지 기다린다", async () => {
    const { session, page, touch, swipe } = await openTouch(); const press = async (between: () => unknown): Promise<unknown> => {
      session.lastUserInputAt = 0; await page.evaluate(() => { scrollTo(0, 0); document.title = ""; }); const button = ref((await service.agentRead(1, false)).content, "누르기"); await between(); session.lastUserInputAt = 0;
      return service.agentAct(1, { action: "click", ref: button }).then(() => page.title(), (error: Error) => error.message);
    };
    expect(await press(() => undefined)).toBe("눌림"); expect(await press(() => swipe(600, 480))).toContain("다시 읽고"); expect(await press(() => { touch("t", "start", 600, 0); touch("t", "end", 600, 40); })).toContain("다시 읽고");
    // 대고 있으면 굴리거나 탭을 옮기는 것도 기다린다.
    await new Promise((resolve) => setTimeout(resolve, 1_500)); await page.evaluate(() => scrollTo(0, 0)); touch("w", "start", 600, 0); await session.inputQueue; session.lastUserInputAt = 0; const acting = service.agentAct(1, { action: "scroll" }); await new Promise((resolve) => setTimeout(resolve, 1_000)); expect(await page.evaluate(() => scrollY)).toBe(0);
    touch("w", "cancel", 0, 0); await session.inputQueue; session.lastUserInputAt = 0; await acting; await vi.waitFor(async () => expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0));
  }, 40_000);

  it("마우스 휠의 한 칸은 나눠 굴려 전체 양은 그대로이고, 손가락을 대면 멈춘다", async () => {
    const { session, page, touch } = await openTouch(); await page.evaluate(() => { const tops: number[] = (window as any).tops = []; addEventListener("scroll", () => tops.push(scrollY)); }); const roll = (dy: number): void => service.input(1, { kind: "wheel", x: 300, y: 500, dx: 0, dy }); const top = (): Promise<number> => page.evaluate(() => scrollY);
    for (let count = 0; count < 5; count += 1) { roll(100); await new Promise((resolve) => setTimeout(resolve, 60)); } await vi.waitFor(async () => expect(await top()).toBe(500)); expect(session.coast).toBeNull(); expect(await page.evaluate(() => (window as any).tops.length)).toBeGreaterThan(9);
    roll(-100); await vi.waitFor(async () => expect(await top()).toBe(400)); roll(20); await vi.waitFor(async () => expect(await top()).toBe(420));
    roll(3_000); await new Promise((resolve) => setTimeout(resolve, 40)); touch("w", "start", 600, 0); expect(session.coast).toBeNull(); await new Promise((resolve) => setTimeout(resolve, 300)); expect(await top()).toBeLessThan(3_300); touch("w", "cancel", 0, 0);
  }, 40_000);

  it("구르던 휠은 손가락을 대거나 누르거나 쓰면 멈추고, 다른 자리의 휠과 합치지 않으며, 숫자 칸은 한 칸에 한 번만 바뀐다", async () => {
    const { session, page, touch } = await openTouch(); const rest = (ms = 400): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)); const top = (): Promise<number> => page.evaluate(() => scrollY); const roll = (dy: number, y = 500): void => service.input(1, { kind: "wheel", x: 300, y, dx: 0, dy });
    // 페이지에 비율을 묻는 답을 기다리는 사이에 손가락을 대면, 답이 온 뒤에도 구르지 않는다.
    const { evaluate } = page; let answer = (): void => undefined; page.evaluate = async (...args: any[]) => { const value = await evaluate.apply(page, args); if (value?.changes !== undefined) await new Promise<void>((resolve) => { answer = resolve; }); return value; };
    roll(3_000); await rest(200); touch("w", "start", 600, 0); answer(); page.evaluate = evaluate; await rest(); expect(await top()).toBe(0); touch("w", "cancel", 0, 0); await session.inputQueue;
    // 줄에 서 있던 휠도 마찬가지다.
    let go = (): void => undefined; session.inputQueue = new Promise<void>((resolve) => { go = resolve; }); roll(3_000); touch("v", "start", 600, 0); go(); await session.inputQueue; await rest(); expect(await top()).toBe(0); touch("v", "cancel", 0, 0); await session.inputQueue;
    for (const stop of [() => service.input(1, { kind: "mouse", type: "down", x: 300, y: 600, button: "left", clicks: 1 }), () => service.input(1, { kind: "key", key: "Shift", modifiers: [] })]) {
      await page.evaluate(() => scrollTo(0, 0)); await rest(500); roll(3_000); await rest(60); stop(); await rest(); const at = await top(); expect(at).toBeLessThan(2_900); await rest(300); expect(await top()).toBe(at); service.input(1, { kind: "mouse", type: "up", x: 300, y: 600, button: "left", clicks: 1 }); await session.inputQueue;
    }
    // 바깥을 굴리다 안쪽 칸으로 옮겨 굴리면 저마다 굴린 만큼 간다.
    await page.evaluate(() => { scrollTo(0, 0); (document.activeElement as HTMLElement)?.blur(); }); await rest(500); roll(100, 600); await rest(20); roll(100, 100); await rest(900); const [outside_, inside] = [await top(), await page.evaluate(() => document.querySelector("#inner")!.scrollTop)];
    // 둘이 겹치는 순간의 몇 점은 크롬이 앞의 칸으로 보낼 수 있다.
    expect(outside_ + inside).toBe(200); expect(Math.abs(outside_ - inside)).toBeLessThan(30);
    // 보는 칸의 크기가 바뀌면 구르던 휠도 멈춘다. 같은 크기로 다시 보는 것은 상관없다.
    await service.view(1, { width: 800, height: 700, scale: 1 }); for (const width of [800, 700]) { await page.evaluate(() => scrollTo(0, 0)); await rest(500); roll(3_000); await rest(60); await service.view(1, { width, height: 700, scale: 1 }); await rest(900); if (width === 700) expect(await top()).toBeLessThan(2_900); else expect(await top()).toBe(3_000); }
    await service.view(1, { width: 800, height: 700, scale: 1 }); await rest(300);
    // 고른 숫자 칸은 휠 한 칸에 한 번만 바뀐다. 바로 앞에 같은 자리를 굴리다가 막 고른 것이어도 그렇다.
    await page.evaluate(() => { scrollTo(0, 0); document.body.innerHTML = "<input id=n type=number value=5 style='display:block;width:600px;height:300px'>"; (window as any).wheels = 0; addEventListener("wheel", () => { (window as any).wheels += 1; }); (document.querySelector("#n") as HTMLInputElement).focus(); }); await rest(500);
    const count = (): Promise<string> => page.evaluate(() => (document.querySelector("#n") as HTMLInputElement).value); roll(-100, 150); await rest(600); expect(await page.evaluate(() => (window as any).wheels)).toBe(1); expect(await count()).toBe("6");
    await page.evaluate(() => { (document.activeElement as HTMLElement).blur(); }); await rest(500); roll(-10, 150); await rest(80); service.input(1, { kind: "mouse", type: "down", x: 300, y: 150, button: "left", clicks: 1 }); service.input(1, { kind: "mouse", type: "up", x: 300, y: 150, button: "left", clicks: 1 }); await session.inputQueue;
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("n"); roll(-100, 150); await rest(600); expect(await count()).toBe("7");
    // 확인창이 떠 있는 동안의 휠은 닫힌 뒤에도 굴러가지 않는다. 앞의 조작이 밀려 있어도 그렇다.
    await page.evaluate(() => { document.body.innerHTML = "<div style='height:9000px'></div>"; scrollTo(0, 0); }); await rest(500); let free = (): void => undefined; session.inputQueue = new Promise<void>((resolve) => { free = resolve; }); void page.evaluate(() => { alert("잠깐"); }).catch(() => undefined); await until(() => last().dialog); roll(3_000);
    void (service as any).settleDialog(session, false).then(() => (service as any).publish(session)); await until(() => !last().dialog); free(); await session.inputQueue; await rest(500); expect(await top()).toBe(0);
  }, 60_000);

  it("앞 문서의 그림을 보고 누르거나 굴린 것과, 크기를 바꾸는 사이에 굴린 것은 버린다 (#369)", async () => {
    const { session, page } = await openTouch(); const old = page.documentKey(); const rest = (ms = 400): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)); const top = (): Promise<number> => page.evaluate(() => scrollY);
    await page.goto(`${local}/names`); await page.evaluate(() => { document.body.innerHTML = "<button style='position:fixed;left:0;top:0;width:200px;height:200px' onclick='document.title=`눌림`'>누르기</button><div style='height:9000px'></div>"; }); const now = page.documentKey(); expect(now).not.toBe(old);
    const press = async (seen?: string): Promise<string> => { await page.evaluate(() => { document.title = ""; }); for (const type of ["down", "up"] as const) service.input(1, { kind: "mouse", type, ...(seen ? { page: seen } : {}), x: 50, y: 50, button: "left", clicks: 1 }); await session.inputQueue; await rest(200); return page.title(); };
    expect(await press(old)).toBe(""); expect(await press(now)).toBe("눌림"); expect(await press()).toBe("눌림");
    // 번호를 본 뒤 누르기 전에 기다리는 사이 문서가 바뀌어도 누르지 않는다.
    await page.evaluate(() => { document.title = ""; }); const { waitForPaint } = page; page.waitForPaint = async () => { delete page.waitForPaint; page.documentKey = () => "바뀐 문서"; };
    try { service.input(1, { kind: "mouse", type: "down", page: now, x: 50, y: 50, button: "left", clicks: 1 }); service.input(1, { kind: "mouse", type: "up", page: now, x: 50, y: 50, button: "left", clicks: 1 }); await session.inputQueue; } finally { delete page.documentKey; } expect(page.waitForPaint).toBe(waitForPaint); await rest(200); expect(await page.title()).toBe("");
    const roll = (seen: string): void => service.input(1, { kind: "wheel", page: seen, x: 400, y: 500, dx: 0, dy: 100 }); roll(old); await rest(); expect(await top()).toBe(0); roll(now); await vi.waitFor(async () => expect(await top()).toBe(100));
    // 크기를 다 바꿀 때까지 붙잡아 둔다.
    const inner = service as any; const { resizeWindowToViewport } = inner; let go = (): void => undefined; const held = new Promise<void>((resolve) => { go = resolve; }); let began = false;
    inner.resizeWindowToViewport = async (...args: any[]) => { began = true; await held; return resizeWindowToViewport.apply(inner, args); };
    try { const viewing = service.view(1, { width: 700, height: 600, scale: 1 }); await until(() => began); roll(now); go(); await viewing; } finally { go(); delete inner.resizeWindowToViewport; } await rest(); expect(await top()).toBe(100); roll(now); await vi.waitFor(async () => expect(await top()).toBe(200));
  }, 40_000);

  it("탭을 빨리 옮기면 지나친 탭에 만들던 연결을 남기지 않는다 (#369)", async () => {
    await service.open(1, `${local}/names`, 1); await service.view(1, { width: 800, height: 600, scale: 1 }); await service.command(1, "newTab"); await service.command(1, "newTab"); const session = (service as any).sessions.get(1);
    const { newCDPSession } = session.context; const made: Array<{ page: any; left: any }> = []; let go = (): void => undefined; const held = new Promise<void>((resolve) => { go = resolve; });
    session.context.newCDPSession = async (page: any) => { const cdp = await newCDPSession.call(session.context, page); made.push({ page, left: vi.spyOn(cdp, "detach") }); await held; return cdp; };
    try { const [first, second] = session.launched.pages(); const passing = service.command(1, "selectTab", 0); await until(() => made.length); const staying = service.command(1, "selectTab", 1); await until(() => session.page === second); go(); await Promise.all([passing, staying]);
      const left = (page: any): number[] => made.filter((item) => item.page === page).map((item) => item.left.mock.calls.length); expect(left(first)).toEqual([1]); expect(left(second)).toEqual([0]);
    } finally { go(); session.context.newCDPSession = newCDPSession; }
  }, 40_000);

  it("장면의 크기를 바꾸다 한 번 거절당해도 다시 오고, 브라우저를 닫으면 장면 보내기를 정리한다", async () => {
    const { session, page } = await openTouch(); const wide = (frame: { data: string }): string => imageSize(frame.data).split("x")[0]; await until(() => wide(frames.at(-1)!) === "900"); const { cdp } = session; const { send } = cdp; let refused = 0;
    cdp.send = (method: string, params: any) => method === "Page.startScreencast" && params.maxWidth === 900 && refused < 2 ? (refused += 1, Promise.reject(new Error("새 문서로 바뀌는 중"))) : send.call(cdp, method, params);
    service.input(1, { kind: "wheel", x: 300, y: 500, dx: 0, dy: 100 }); await until(() => refused === 2); await until(() => wide(frames.at(-1)!) === "900"); cdp.send = send;
    const cleared = vi.spyOn(globalThis, "clearInterval"); await service.close(1); expect(page.cast).toBeNull(); expect(cleared.mock.calls.some(([timer]) => (timer as any)?._repeat === 1_500)).toBe(true); cleared.mockRestore();
  }, 40_000);

  it("굴리거나 영상을 보는 동안에는 장면을 작게 받고, 멈추면 본래 크기로 돌아오며, 작은 광고에는 줄이지 않는다", async () => {
    const { page } = await openTouch(); const wide = (frame: { data: string }): number => { const bytes = Buffer.from(frame.data, "base64"); for (let at = 2; ;) { const kind = bytes[at + 1]; if (kind >= 0xc0 && kind <= 0xc2) return bytes.readUInt16BE(at + 7); at += 2 + bytes.readUInt16BE(at + 2); } };
    const last = (): number => wide(frames.at(-1)!); const full = 900; const small = Math.round(full * Math.sqrt(500_000 / (900 * 700))); await until(() => last() === full);
    // 굴리기: 바로 작아지고, 멈추면 끝 모습이 본래 크기로 온다. 알리는 화면의 크기는 그대로라 누르는 자리가 어긋나지 않는다.
    for (let count = 0; count < 5; count += 1) { service.input(1, { kind: "wheel", x: 300, y: 500, dx: 0, dy: 100 }); await new Promise((resolve) => setTimeout(resolve, 60)); }
    const moving = frames.at(-1)!; expect(Math.abs(wide(moving) - small)).toBeLessThan(2); expect(moving).toMatchObject({ width: 900, height: 700 }); await until(() => last() === full); await vi.waitFor(() => expect(frames.at(-1)!.scrollY).toBeCloseTo(500, 1));
    // 쉬지 않고 바뀌는 작은 그림에는 줄이지 않는다.
    await page.evaluate(() => { const box = document.createElement("div"); box.style.cssText = "position:fixed;left:0;top:0;width:120px;height:60px"; document.body.append(box); let count = 0; setInterval(() => { box.style.background = `rgb(${count = (count + 9) % 255},0,0)`; }, 30); });
    await new Promise((resolve) => setTimeout(resolve, 3_500)); expect(last()).toBe(full);
    // 큰 영상은 틀고 있는 동안 작게 받고, 멈추면 되돌린다.
    await page.evaluate(async () => { const canvas = document.createElement("canvas"); canvas.width = 600; canvas.height = 400; const pen = canvas.getContext("2d")!; let count = 0; setInterval(() => { pen.fillStyle = `rgb(0,${count = (count + 9) % 255},0)`; pen.fillRect(0, 0, 600, 400); }, 30); const video = document.createElement("video"); video.muted = true; video.style.cssText = "position:fixed;left:100px;top:100px;width:600px;height:400px"; video.srcObject = canvas.captureStream(30); document.body.append(video); await video.play(); });
    await vi.waitFor(() => expect(Math.abs(last() - small)).toBeLessThan(2), { timeout: 8_000 }); await page.evaluate(() => document.querySelector("video")!.pause()); await vi.waitFor(() => expect(last()).toBe(full), { timeout: 8_000 });
    // 틀 안에서 트는 영상은 그 틀이 화면에 보일 때만 센다.
    await page.evaluate(async () => { document.querySelector("video")!.remove(); const box = document.createElement("iframe"); box.id = "box"; box.style.cssText = "position:absolute;left:0;top:5000px;width:800px;height:500px"; box.srcdoc = "<body style='margin:0'>"; document.body.append(box); await new Promise((resolve) => { box.onload = resolve; });
      const inside = box.contentDocument!; const canvas = inside.createElement("canvas"); canvas.width = 700; canvas.height = 450; const pen = canvas.getContext("2d")!; let count = 0; setInterval(() => { pen.fillStyle = `rgb(0,${count = (count + 9) % 255},0)`; pen.fillRect(0, 0, 700, 450); }, 30); const video = inside.createElement("video"); video.muted = true; video.srcObject = canvas.captureStream(30); inside.body.append(video); await video.play(); });
    const seen = (): Promise<boolean> => (service as any).watchingVideo(page, 900 * 700); expect(await seen()).toBe(false); await page.evaluate(() => document.querySelector("#box")!.scrollIntoView()); await vi.waitFor(async () => expect(await seen()).toBe(true));
  }, 60_000);

  it("페이지를 여는 동안에는 여는 중이라고 알리고 장면을 작게 쉬며 받으며, 다 열리거나 새 문서가 없으면 되돌린다", async () => {
    const { page } = await openTouch(); const wide = (frame: { data: string }): number => { const bytes = Buffer.from(frame.data, "base64"); for (let at = 2; ;) { const kind = bytes[at + 1]; if (kind >= 0xc0 && kind <= 0xc2) return bytes.readUInt16BE(at + 7); at += 2 + bytes.readUInt16BE(at + 2); } };
    const small = Math.round(900 * Math.sqrt(500_000 / (900 * 700))); await until(() => wide(frames.at(-1)!) === 900 && !last().opening);
    // 옛 화면이 쉬지 않고 바뀌어도 새 페이지를 기다리는 동안에는 작게, 1초에 16번쯤까지만 받는다.
    await page.evaluate(() => { const box = document.createElement("div"); box.style.cssText = "position:fixed;left:0;top:0;width:120px;height:60px"; document.body.append(box); let count = 0; setInterval(() => { box.style.background = `rgb(${count = (count + 9) % 255},0,0)`; }, 10); });
    let release!: () => void; hold = new Promise((resolve) => { release = resolve; }); await page.evaluate(() => { location.href = "/sniff?slow"; }); await until(() => last().opening); await until(() => Math.abs(wide(frames.at(-1)!) - small) < 2);
    const before = frames.length; await new Promise((resolve) => setTimeout(resolve, 1_000)); expect(frames.length - before).toBeGreaterThan(3); expect(frames.length - before).toBeLessThan(25);
    // 여는 동안에도 손가락을 움직이면 쉬지 않고 받는다.
    const waiting = frames.length; for (let step = 0; step < 50; step += 1) { service.input(1, { kind: "touch", type: "move", id: "여는 중", page: page.documentKey(), x: 200, y: 300 - step, t: step * 20 }); await new Promise((resolve) => setTimeout(resolve, 20)); } expect(frames.length - waiting).toBeGreaterThan(25); release();
    await until(() => !last().opening); await until(() => wide(frames.at(-1)!) === 900 && frames.at(-1)!.page === page.documentKey()); expect(await page.title()).toBe("늦게 온 것");
    gone = 1; await page.evaluate(() => { location.href = "/sniff?gone"; }); await until(() => gone === 2); await until(() => !last().opening);
    // 주소의 # 뒤만 바뀌는 이동에는 뜨지 않는다.
    const count = states.length; await page.evaluate(() => { location.hash = "b"; }); await until(() => last().url.endsWith("#b")); expect(states.slice(count).some((state) => state.opening)).toBe(false);
  }, 60_000);

  it("읽은 뒤 페이지가 같은 주소를 스스로 다시 적으면 누르지 않고 새로 읽은 화면을 바로 주고, 사용자가 손댔으면 다시 읽게 한다", async () => {
    await service.open(1, `${local}/names`, 1); const { page } = (service as any).sessions.get(1); let heard = 0; page.on("framenavigated", () => { heard += 1; });
    const refIn = (result: any): string => /button.*\[ref=(\w+)\]/.exec(String(result.content))![1]; const ref = async (): Promise<string> => refIn(await service.agentRead(1, false)); const press = (at: string): Promise<any> => service.agentAct(1, { action: "click", ref: at });
    // 목록의 항목만 바꿔 같은 단추를 다시 쓰는 페이지. 단추의 이름은 그대로다.
    await page.evaluate(() => { document.body.innerHTML = "<p>항목 A</p><button>삭제</button>"; (window as any).gone = []; document.querySelector("button")!.onclick = () => { (window as any).gone.push(document.querySelector("p")!.textContent); }; });
    const first = await ref(); await page.evaluate(() => { document.querySelector("p")!.textContent = "항목 B"; history.pushState({}, "", location.href); }); await until(() => heard === 1);
    const seen = await press(first); expect(seen).toMatchObject({ acted: false }); expect(seen.content).toContain("항목 B"); expect(await page.evaluate(() => (window as any).gone)).toEqual([]);
    // 앞의 조작이 새로 읽기 전에 이미 보낸 조작은, 새 화면을 보고 고른 것이 아니라 누르지 않는다.
    await page.evaluate(() => { history.pushState({}, "", location.href); }); await until(() => heard === 2); const both = await Promise.allSettled([press(refIn(seen)), press(refIn(seen))]); expect(both[0]).toMatchObject({ status: "fulfilled", value: { acted: false } }); expect(both[1]).toMatchObject({ status: "rejected" }); expect(await page.evaluate(() => (window as any).gone)).toEqual([]);
    // 받은 화면으로 바로 이어서 한다.
    await press(refIn((both[0] as any).value)); expect(await page.evaluate(() => (window as any).gone)).toEqual(["항목 B"]);
    await service.view(1, { width: 800, height: 600, scale: 1 }); const last_ = await ref(); service.input(1, { kind: "key", key: "Shift", modifiers: [] }); await expect(press(last_)).rejects.toThrow("다시 읽고"); expect(await page.evaluate(() => (window as any).gone)).toHaveLength(1);
  }, 30_000);

  it("새 탭의 장면을 켜지 못해도 고른 탭을 알리고 앞 탭을 놓으며, 스스로 다시 켠다 (#369)", async () => {
    await service.open(1, `${local}/names`, 1); await service.view(1, { width: 800, height: 600, scale: 1 }); const session = (service as any).sessions.get(1); const first = session.page; const before = session.cdp; const left = vi.spyOn(before, "detach");
    // 앞 탭이 끄라는 명령에 답하지 않아도 기다리지 않는다.
    const plain = before.send.bind(before); before.send = (method: string, params?: object) => method === "Page.stopScreencast" ? new Promise(() => undefined) : plain(method, params);
    const { newCDPSession } = session.context; let refused = 0; session.context.newCDPSession = async (page: any) => { const cdp = await newCDPSession.call(session.context, page); const send = cdp.send.bind(cdp); cdp.send = (method: string, params?: object) => method === "Page.startScreencast" && refused < 11 ? (refused += 1, Promise.reject(new Error("새 문서로 바뀌는 중"))) : send(method, params); return cdp; };
    try {
      const at = Date.now(); await service.command(1, "newTab"); expect(Date.now() - at).toBeLessThan(8_000); expect(session.page).not.toBe(first); expect(left).toHaveBeenCalled(); expect(states.at(-1)!.tabs.map((tab) => tab.active)).toEqual([false, true]);
      frames.length = 0; await until(() => frames.length); expect(refused).toBe(11);
    } finally { session.context.newCDPSession = newCDPSession; }
  }, 40_000);

  it("미리 켠 빈 화면은 보내지 않고, 연 페이지부터 보낸다", async () => {
    await service.warm(1, 1); await service.view(1, { width: 900, height: 700, scale: 1 }); await new Promise((resolve) => setTimeout(resolve, 1_000)); expect(frames).toHaveLength(0);
    await service.open(1, `${local}/names`, 1); await until(() => frames.length); expect(frames[0].page).toBe((service as any).sessions.get(1).page.documentKey());
  }, 30_000);

  it("모두 직접 그려 장면을 만들지 않는 동안에도 크기, 기기, 탭, 확인창, AI의 조작이 되고, 필요해지면 다시 켠다 (#376)", async () => {
    try {
      await openAsPhone(`${local}/names`); await service.view(1, { width: 384, height: 700, scale: 2, touch: "phone" }); const session = (service as any).sessions.get(1); const { page: first } = session; await until(() => frames.length);
      const move = (page: any): Promise<void> => page.evaluate(() => { document.body.innerHTML = "<button onclick='document.title=`눌림`'>누르기</button><b id=n></b>"; let count = 0; const step = (): void => { document.querySelector("#n")!.textContent = String(count += 1); requestAnimationFrame(step); }; step(); });
      const steps = (page: any): Promise<number> => page.evaluate(() => Number(document.querySelector("#n")!.textContent));
      // 크롬이 장면을 만들지 않는지는 크롬에서 직접 듣는다. 페이지는 계속 움직인다.
      const quiet = async (): Promise<void> => {
        await session.castQueue; expect(session.stopFrames).toBeNull(); expect(session.page.cast).toBeNull(); await move(session.page); await new Promise((resolve) => setTimeout(resolve, 200)); let made = 0; const count = (): void => { made += 1; };
        session.cdp.on("Page.screencastFrame", count); const sent = frames.length; const from = await steps(session.page); await new Promise((resolve) => setTimeout(resolve, 700)); session.cdp.off("Page.screencastFrame", count);
        expect([made, frames.length - sent]).toEqual([0, 0]); expect(await steps(session.page) - from).toBeGreaterThan(5);
      };
      wanted = false; service.reframe(1, false); await quiet();
      await service.view(1, { width: 412, height: 640, scale: 2, touch: "phone" }); await vi.waitFor(async () => expect(await session.page.evaluate(() => `${Math.round(visualViewport!.width * visualViewport!.scale)} ${/Mobile/.test(navigator.userAgent)}`)).toBe("412 true"), { timeout: 5_000 }); await quiet();
      await service.command(1, "device", undefined, "desktop"); await vi.waitFor(async () => expect(await session.page.evaluate(() => `${window.innerWidth} ${/Mobile/.test(navigator.userAgent)}`)).toBe("1440 false"), { timeout: 8_000 }); await quiet();
      await service.command(1, "newTab"); const second = session.page; expect(second).not.toBe(first); await second.goto(`${local}/names`); await quiet(); expect(await second.evaluate(() => document.visibilityState)).toBe("visible");
      await service.command(1, "selectTab", session.launched.pages().indexOf(first)); expect(session.page).toBe(first); await quiet(); expect(await first.evaluate(() => document.visibilityState)).toBe("visible");
      // 확인창
      void first.evaluate(() => { setTimeout(() => { document.title = confirm("지울까요?") ? "예" : "아니요"; }, 0); }); await until(() => states.at(-1)?.dialog?.message === "지울까요?"); await service.answerDialog(1, true, undefined); await vi.waitFor(async () => expect(await first.title()).toBe("예"), { timeout: 5_000 });
      // AI의 읽기, 누르기, 캡처. 캡처가 장면을 다시 켜지 않는다.
      const { content, image } = await service.agentRead(1, true); expect(image!.data.length).toBeGreaterThan(1_000); await service.agentAct(1, { action: "click", ref: ref(content, "누르기") }); await vi.waitFor(async () => expect(await first.title()).toBe("눌림"), { timeout: 5_000 });
      await first.screenshot({ type: "png" }); await quiet();
      // 하나라도 장면이 필요해지면 지금 화면부터 온다. 받는 화면이 남아 있으면 줄었다는 알림에 다시 켜지 않는다.
      const before = frames.length; wanted = true; service.reframe(1, true); await until(() => frames.length > before + 3); const { stopFrames } = session; service.reframe(1, false); await new Promise((resolve) => setTimeout(resolve, 200)); expect(session.stopFrames).toBe(stopFrames);
      // 마지막 화면이 나가도 멈춘다.
      service.unview(1); await until(() => session.stopFrames === null);
    } finally { wanted = true; }
  }, 60_000);

  it("확인창이 떠 있을 때 굴린 것은 버리고, 닫은 뒤에는 다시 굴러간다 (#369)", async () => {
    await service.open(1, `${local}/names`, 1); await service.view(1, { width: 900, height: 700, scale: 1 }); const session = (service as any).sessions.get(1); const { page } = session;
    await page.evaluate(() => { document.body.style.height = "9000px"; setTimeout(() => confirm("지울까요?"), 0); }); await until(() => session.dialog);
    for (let turn = 0; turn < 3; turn += 1) service.input(1, { kind: "wheel", x: 100, y: 300, dx: 0, dy: 50 }); await until(() => session.inputPending === 0);
    await service.answerDialog(1, false, undefined); service.input(1, { kind: "wheel", x: 100, y: 300, dx: 0, dy: 50 }); await vi.waitFor(async () => expect(await page.evaluate(() => scrollY)).toBe(50), { timeout: 5_000 });
  }, 40_000);

  it("크기를 바꾼 뒤 옛 크기의 장면이 마지막으로 와도 옛 그림이 남지 않는다 (#292)", async () => {
    await service.open(1, `${local}/list`, 1); await service.view(1, { width: 900, height: 700, scale: 1 });
    await service.command(1, "device", undefined, "phone"); await until(() => frames.at(-1)?.width === 390);
    const { cdp } = (service as any).sessions.get(1);
    // 크롬을 막 켠 때처럼 옛 장면이 늦게 온다. 화면은 멈춰 있어 새 장면이 저절로 오지 않는다.
    cdp.emit("Page.screencastFrame", { data: "", sessionId: 0, metadata: { deviceWidth: 900, deviceHeight: 700 } });
    expect(frames.at(-1)?.width).toBe(900); await until(() => frames.at(-1)?.width === 390);
  }, 30_000);

  it("고른 자리의 요소를 위치와 사진으로 주고, 입력한 값은 담지 않으며 안쪽 틀에도 들어간다 (#292)", async () => {
    await service.open(1, `${local}/broken`, 1);
    await service.view(1, { width: 900, height: 700, scale: 1 });
    const { page } = (service as any).sessions.get(1);
    const box = await page.locator("h1").boundingBox();
    const heading = await service.pick(1, box.x + 5, box.y + 5);
    expect(heading).toMatchObject({ url: `${local}/broken`, selector: "body > main.cart.wide > h1", text: "장바구니", html: "<h1></h1>" });
    expect(heading.rect).toMatchObject({ x: box.x, y: box.y });
    expect(Buffer.from(heading.image, "base64").subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    // 사진은 촘촘하게 그려도 페이지 크기 그대로고, 화면을 내렸어도 고른 곳을 담는다(#364).
    const [width, height] = imageSize(heading.image).split("x").map(Number); expect(width).toBeLessThanOrEqual(Math.ceil(box.width) + 48); expect(height).toBeLessThanOrEqual(Math.ceil(box.height) + 48);
    await page.evaluate(() => { document.body.insertAdjacentHTML("beforeend", '<div id="deep" style="position:absolute;top:3000px;left:100px;width:200px;height:200px;background:#000"></div>'); window.scrollTo(0, 9_999); });
    const deep = await service.pick(1, 200, 600); expect(deep).toMatchObject({ rect: { x: 100, y: 500, width: 200, height: 200 } });
    expect(await page.evaluate(async (data: string) => { const image = new Image(); image.src = `data:image/jpeg;base64,${data}`; await image.decode(); const canvas = document.createElement("canvas"); canvas.width = image.width; canvas.height = image.height; const context = canvas.getContext("2d")!; context.drawImage(image, 0, 0); return context.getImageData(image.width / 2, image.height / 2, 1, 1).data[0]; }, deep.image)).toBeLessThan(20);
    await page.evaluate(() => { document.getElementById("deep")!.remove(); window.scrollTo(0, 0); });
    const input = await page.locator("input").boundingBox();
    const picked = await service.pick(1, input.x + 5, input.y + 5);
    expect(JSON.stringify({ ...picked, image: "" })).not.toContain("4111");
    const inner = await service.pick(1, 50 + 5 + 10 + 5, 200 + 5 + 20 + 5);
    expect(inner).toMatchObject({ selector: "button#pay", text: "결제", rect: { x: 65, y: 225, width: 80, height: 30 } });
    await expect(service.pick(1, "1", 2)).rejects.toThrow("고른 자리");
  }, 30_000);

  it("여는 즉시 뜬 확인창을 바로 알리고, 다른 탭의 확인창이 겹쳐도 멈추지 않는다", async () => {
    const started = Date.now();
    expect(await service.agentOpen(1, `${local}/alert1`)).toMatchObject({ status: "dialog", dialog: { message: "/alert1" } });
    expect(Date.now() - started).toBeLessThan(10_000);
    const { context } = (service as any).sessions.get(1);
    const first = context.pages()[0];
    void context.newPage().then((page: any) => page.goto(`${local}/alert2`)).catch(() => undefined);
    await until(() => last().dialog?.message === "/alert2");
    await until(() => first.url().endsWith("/alert1"));
    expect(await first.title()).toBe("끝");
    await service.answerDialog(1, true, undefined);
    expect((await service.agentRead(1, false)).content).toContain("확인 뒤");
  }, 30_000);

  it("크기를 잇달아 바꿔도 장면을 이중으로 보내지 않고, 보는 화면이 없으면 멈춘다", async () => {
    await service.open(1, local, 1);
    await Promise.all([600, 700, 800].map((width) => service.view(1, { width, height: 600, scale: 1 })));
    const session = (service as any).sessions.get(1);
    expect(session.cdp.listenerCount("Page.screencastFrame")).toBe(1);
    await until(() => frames.at(-1)?.width === 800);
    service.unview(1);
    await session.castQueue;
    expect(session.cdp.listenerCount("Page.screencastFrame")).toBe(0);
  }, 30_000);

  it("껐다 켜도 로그인이 남고, 프로젝트끼리 나뉘며, 지우면 사라진다", async () => {
    await service.open(1, `${local}/login`, 1);
    await service.close(1);
    // 암호문에는 따옴표가 없다. 값만 찾으면 암호문의 글자와 우연히 겹친다.
    expect(database.prepare("SELECT encrypted_value AS v FROM credential_vault_entries").all().map((row: any) => String(row.v)).join()).not.toContain(`"abc"`);
    expect((await service.agentOpen(1, `${local}/who`)).content).toContain("session=abc");
    expect((await service.agentOpen(2, `${local}/who`)).content).toContain("없음");
    await service.clear(1, 1);
    expect(fs.existsSync(path.join(root, "browser-profiles", "project-1"))).toBe(false);
    expect(database.prepare("SELECT 1 FROM credential_vault_entries WHERE owner_id = '1'").get()).toBeUndefined();
    expect((await service.agentOpen(1, `${local}/who`)).content).toContain("없음");
  }, 40_000);

  it("전용 브라우저와 설치된 브라우저를 오가도 로그인이 따라가고, 전용이 켜지지 않으면 설치된 것으로 연다 (#355)", async () => {
    const { app } = service as any; const original = app.choose; const use = (own: string | null, file = executable, fallback = own && executable): void => { app.choose = () => ({ file, own, fallback }); };
    const folders = (): string[] => fs.readdirSync(path.join(root, "browser-profiles")).filter((name) => name.startsWith("project-1")).sort();
    const page = (): any => (service as any).sessions.get(1).page; const context = (): any => (service as any).sessions.get(1).context;
    const names = async (): Promise<string[]> => (await context().cookies()).map((cookie: { name: string; value: string }) => `${cookie.name}=${cookie.value}`).sort();
    const keep = (name: string, value: string): object => ({ name, value, domain: "127.0.0.1", path: "/", expires: Math.floor(Date.now() / 1_000) + 3_600 });
    try {
      await service.clear(1, 1); await service.open(1, `${local}/login`, 1); await context().addCookies([keep("long", "2")]); await page().evaluate(() => localStorage.setItem("memo", "남음")); await service.close(1);
      // 처음 전용 브라우저로 열 때는 쿠키 밖에 저장된 것도 옮겨 온다.
      use("999.0.0.0"); await service.open(1, local, 1); expect(folders()).toEqual(["project-1", "project-1-own"]);
      expect(await names()).toEqual(["long=2", "session=abc"]); expect(await page().evaluate(() => localStorage.getItem("memo"))).toBe("남음");
      // 전용에서 바꾼 로그인이 설치된 브라우저로 돌아와도 그대로다. 지운 것은 되살아나지 않는다.
      await context().clearCookies(); await context().addCookies([keep("long", "new")]); await service.close(1);
      use(null); await service.open(1, local, 1); expect(await names()).toEqual(["long=new"]); await service.close(1);
      // 켜지지 않으면 설치된 것으로 열고, 다른 화면으로 옮겨 가도 알린다. 한동안은 다시 시도하지 않는다.
      use("998.0.0.0", process.execPath); const state = await service.open(1, local, 1); expect(state).toMatchObject({ running: true, notice: expect.stringContaining("전용 브라우저가 켜지지 않아") });
      await service.open(1, `${local}/who`, 1); expect(last().notice).toContain("전용 브라우저가 켜지지 않아"); expect(await names()).toEqual(["long=new"]); await service.close(1);
      use("998.0.0.0"); await service.open(1, local, 1); expect((service as any).sessions.get(1).kind).toBe("installed"); await service.close(1);
      use("998.0.0.0", process.execPath, null); await expect(service.open(1, local, 1)).rejects.toThrow(/./);
      await service.clear(1, 1); expect(folders()).toEqual([]);
    } finally { app.choose = original; }
  }, 120_000);

  it("앞 버전에서 쓰던 로그인은 온전히 옮길 수 있을 때만 전용 브라우저로 옮기고, 옮기는 중에 꺼져도 잃지 않는다 (#355)", async () => {
    const inner = service as any; const original = inner.app.choose; const use = (own: string | null, file = executable): void => { inner.app.choose = () => ({ file, own, fallback: own && executable }); };
    const names = async (): Promise<string[]> => (await inner.sessions.get(1).context.cookies()).map((cookie: { name: string }) => cookie.name).sort();
    const from = async (): Promise<string> => (await inner.savedCookies(1)).from;
    // 앞 버전은 만료일이 없는 쿠키만 배열로 적었다.
    const asOld = async (clear = true): Promise<void> => {
      if (clear) await service.clear(1, 1);
      use(null); await service.open(1, `${local}/login`, 1); await inner.sessions.get(1).context.addCookies([{ name: "long", value: "1", domain: "127.0.0.1", path: "/", expires: Math.floor(Date.now() / 1_000) + 3_600 }]); await service.close(1);
      const { cookies } = await inner.savedCookies(1); inner.dependencies.vault.put("project", "1", "browser", "session-cookies", JSON.stringify(cookies.filter((cookie: { expires: number }) => cookie.expires === -1)));
      expect(await from()).toBe("old");
    };
    try {
      await asOld(); use("999.0.0.0"); await service.open(1, local, 1); expect(inner.sessions.get(1).kind).toBe("own"); expect(await names()).toEqual(["long", "session"]);
      // 바로 적어 두어, 갑자기 꺼졌다 켜져도 다시 옮기지 않는다.
      expect(await from()).toBe("own"); await service.close(1);
      // 복사할 수 없으면 로그인이 빠진 채로 열지 않는다. 설치된 브라우저로 한 번 열어 모두 적은 뒤에 옮긴다.
      await asOld(); use("1.0.0.0"); await service.open(1, local, 1); expect(inner.sessions.get(1).kind).toBe("installed"); expect(await names()).toEqual(["long", "session"]); await service.close(1);
      await service.open(1, local, 1); expect(inner.sessions.get(1).kind).toBe("own"); expect(await names()).toEqual(["long", "session"]); await service.close(1);
      use(null); await service.open(1, local, 1); expect(await names()).toEqual(["long", "session"]);
      // 옮기다 실패하면 열지 않고, 다음에 다시 옮긴다.
      await service.close(1); use("1.0.0.0"); const restore = inner.restoreCookies; inner.restoreCookies = async (session: any) => { await session.context.clearCookies(); throw new Error("끊김"); };
      await expect(service.open(1, local, 1)).rejects.toThrow("끊김"); inner.restoreCookies = restore; await service.open(1, local, 1); expect(await names()).toEqual(["long", "session"]);
      // 사이트 기록이 깨져도 전용 브라우저의 로그인은 그대로다.
      await inner.sessions.get(1).context.addCookies([{ name: "kept", value: "1", domain: "127.0.0.1", path: "/", expires: Math.floor(Date.now() / 1_000) + 3_600 }]); await service.close(1);
      fs.writeFileSync(path.join(root, "browser-profiles", "project-1", "wam-sites.json"), ""); await service.open(1, local, 1); expect(await names()).toEqual(["kept", "long", "session"]);
      // 앞 버전으로 되돌렸다 다시 올리면 그동안 쓴 로그인을 따른다. 그동안 지웠으면 지워진 채로 연다.
      await inner.sessions.get(1).context.addCookies([{ name: "own", value: "1", domain: "127.0.0.1", path: "/", expires: Math.floor(Date.now() / 1_000) + 3_600 }]); await service.close(1);
      await asOld(false); inner.dependencies.vault.put("project", "1", "browser", "session-cookies", "[]"); use("999.0.0.0"); await service.open(1, local, 1); expect(await names()).toContain("long"); expect(inner.sessions.get(1).kind).toBe("own"); await service.close(1);
      fs.rmSync(path.join(root, "browser-profiles", "project-1"), { recursive: true, force: true }); inner.dependencies.vault.removeAll("project", "1", "browser"); await service.open(1, local, 1); expect(inner.sessions.get(1).kind).toBe("own"); expect(await names()).toEqual([]);
      // 방금 복사한 전용 브라우저가 켜지지 않으면 복사한 것을 남기지 않는다. 다른 프로젝트는 그대로 전용으로 연다.
      await asOld(); use("997.0.0.0", process.execPath); await service.open(1, local, 1); expect(inner.sessions.get(1).kind).toBe("installed"); expect(await names()).toEqual(["long", "session"]);
      expect(fs.existsSync(path.join(root, "browser-profiles", "project-1-own"))).toBe(false); await service.close(1);
      use("997.0.0.0"); await service.open(2, local, 1); expect(inner.sessions.get(2).kind).toBe("own"); await service.close(2);
    } finally { inner.app.choose = original; }
  }, 120_000);

  outside("쓰던 브라우저에서 받은 로그인을 꺼져 있으면 켤 때, 켜져 있으면 바로 넣고, 로그아웃도 따라간다 (#290)", async () => {
    const cookie = { name: "session", value: "IMPORTED", domain: "0.0.0.0", path: "/", secure: false, httpOnly: true, expires: -1 };
    const send = (cookies: object[], projectId = 1): Promise<void> => service.importLogin(projectId, { kind: "site", site: "0.0.0.0", cookies });
    const body = (): Promise<string> => (service as any).sessions.get(1).page.textContent("body");
    await service.clear(1, 1);
    await send([cookie]);
    // 꺼져 있는 동안에는 암호화된 곳에만 둔다.
    const file = path.join(root, "browser-profiles", "project-1", "wam-sites.json");
    expect(fs.readFileSync(file, "utf8")).not.toContain("IMPORTED");
    expect(service.imports(1).sites).toMatchObject([{ site: "0.0.0.0" }]);
    await service.open(1, `${external}/who`, 1);
    expect(await body()).toContain("session=IMPORTED");
    expect(service.state(1).signedIn).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).imported["0.0.0.0"].credential).toBeUndefined();
    // 켜져 있을 때 바뀐 로그인은 바로 바뀐다.
    await send([{ ...cookie, value: "RENEWED" }]);
    await service.open(1, `${external}/who`, 1);
    expect(await body()).toContain("session=RENEWED");
    await send([]);
    await service.open(1, `${external}/who`, 1);
    expect(await body()).toContain("쿠키 없음");
    expect(service.imports(1).sites).toEqual([]);
    // 이미 열린 화면에 내용이 남아 있을 수 있어, 로그인을 지운 뒤에도 허용받지 않은 채팅은 먼저 묻는다.
    expect(service.state(1).signedIn).toBe(true);
    const reading = service.agentRead(3, false);
    await until(() => last().approval?.chatId === 3);
    service.decide(3, last().approval!.id, false, 1);
    expect(await reading).toMatchObject({ status: "denied" });
    // 껐다 켠 뒤에도 지우라는 요청이 지켜진다.
    await send([cookie]); await service.close(1);
    await service.importLogin(1, { kind: "bookmarks", bookmarks: [{ title: "a", url: "https://a.com" }] });
    expect(service.imports(1).bookmarks).toHaveLength(1);
    await service.importLogin(1, { kind: "clear" });
    expect(service.imports(1).bookmarks).toEqual([]);
    await service.open(1, `${external}/who`, 1);
    expect(await body()).toContain("쿠키 없음");
    // WAM 자신과 이 컴퓨터의 주소, 없는 프로젝트에는 넣지 않는다.
    await expect(service.importLogin(1, { kind: "site", site: "127.0.0.1", cookies: [] })).rejects.toThrow("받을 수 없습니다");
    await expect(send([cookie], 9)).rejects.toThrow("프로젝트를 찾을 수 없습니다");
    // 같은 브라우저가 로그아웃 없이 값만 갱신했을 때만 허용을 남긴다. 다른 계정일 수 있으면 다시 묻는다.
    const sync = (extra: object, cookies: object[] = [{ ...cookie, value: "NEXT" }]): Promise<void> => service.importLogin(1, { kind: "site", site: "0.0.0.0", cookies, sender: "one", ...extra });
    await sync({ renewed: true }, [cookie]);
    for (const [kept, change] of [
      [true, () => sync({ renewed: true })], [false, () => sync({ renewed: false })], [false, () => sync({})], [true, () => sync({ renewed: true })],
      [false, () => sync({ renewed: true, sender: "two" })], [false, () => sync({ renewed: true, sender: "two" }, [cookie, { ...cookie, name: "new" }])], [false, () => sync({ renewed: true, sender: "two" }, [])],
    ] as Array<[boolean, () => Promise<void>]>) {
      permit(3, "0.0.0.0"); await change(); expect(granted(3)).toEqual(kept ? ["site 0.0.0.0"] : []); service.revokeSite(3, "site", "0.0.0.0", 1);
    }
    // 겹쳐 온 요청은 받은 차례대로 넣는다.
    await Promise.all([send([cookie]), send([])]);
    await service.open(1, `${external}/who`, 1);
    expect(await body()).toContain("쿠키 없음");
  }, 40_000);

  it("고른 사이트의 쿠키만 지우고, 사이트를 나누는 규칙이 바뀌기 전에 저장한 것도 지금 규칙으로 옮긴다 (#290)", async () => {
    await service.clear(1, 1);
    const folder = path.join(root, "browser-profiles", "project-1"); fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "wam-sites.json"), JSON.stringify({ signedIn: ["www.net.fr", "github.io"], imported: { "github.io": { at: "2026-12-28" } } }));
    await service.open(1, local, 1);
    const session = (service as any).sessions.get(1); const { context } = session;
    const cookie = (domain: string): object => ({ name: "s", value: "v", domain, path: "/" });
    const send = (site: string, domains: string[]): Promise<void> => service.importLogin(1, { kind: "site", site, cookies: domains.map(cookie) });
    const left = async (): Promise<string[]> => (await context.cookies()).map((item: { domain: string }) => item.domain).sort();
    await context.addCookies([cookie("bucket.s3.amazonaws.com"), cookie(".amazonaws.com"), cookie("console.amazonaws.com"), cookie("a.github.io"), cookie("b.github.io")]);
    // s3 아래의 이름은 저마다 다른 사이트라 amazonaws.com을 바꿔도 남는다.
    await send("amazonaws.com", []);
    expect(await left()).toEqual(["a.github.io", "b.github.io", "bucket.s3.amazonaws.com"]);
    await send("a.github.io", []);
    expect(await left()).toEqual(["b.github.io", "bucket.s3.amazonaws.com"]);
    // 넓게 저장된 표시에서 한 곳만 꺼도 다른 곳은 계속 먼저 묻는다.
    const mark = (host: string, on: boolean): void => { session.page = { url: () => `https://${host}/` }; (service as any).markByUser(session, on); };
    const asks = (host: string): Promise<boolean> => (service as any).mustAsk(session, 3, `https://${host}/`, "read");
    const { page } = session; (service as any).lookup = async () => [];
    try {
      expect([await asks("www.net.fr"), await asks("a.github.io"), await asks("b.github.io")]).toEqual([true, true, true]);
      mark("b.github.io", false);
      expect([await asks("a.github.io"), await asks("b.github.io")]).toEqual([true, false]);
      mark("b.github.io", true); mark("www.net.fr", false);
      expect([await asks("b.github.io"), await asks("www.net.fr")]).toEqual([true, false]);
    } finally { session.page = page; }
  }, 40_000);

  it("예전 규칙으로 받아 둔 로그인 가운데 지금은 다른 사이트인 것은 되살리지 않고, 지금도 한 사이트인 것만 넣는다 (#290)", async () => {
    await service.clear(1, 1);
    const { vault } = (service as any).dependencies;
    const cookies = (...domains: string[]): string => JSON.stringify(domains.map((domain) => ({ name: "s", value: "v", domain, path: "/", expires: -1, secure: false, httpOnly: false, sameSite: "Lax" })));
    const keep = (name: string, value: string): string => vault.put("project", "1", "browser", `imported:${name}`, value);
    const shared = keep("github.io", cookies("a.github.io", "b.github.io"));
    const folder = path.join(root, "browser-profiles", "project-1"); fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "wam-sites.json"), JSON.stringify({ signedIn: ["github.io"], imported: { "github.io": { at: "2026-12-28", credential: shared }, "amazonaws.com": { at: "2026-12-28", credential: keep("amazonaws.com", cookies("console.amazonaws.com", "bucket.s3.amazonaws.com")) } } }));
    await service.open(1, local, 1);
    const left = async (): Promise<string[]> => (await (service as any).sessions.get(1).context.cookies()).map((item: { domain: string }) => item.domain).sort();
    expect(await left()).toEqual(["console.amazonaws.com"]);
    expect(vault.has(shared)).toBe(false);
    // 한 번만 치운다. 그 뒤에 새로 받은 로그인은 다시 켜도 남는다.
    await service.importLogin(1, { kind: "site", site: "a.github.io", cookies: [{ name: "s", value: "v", domain: "a.github.io", path: "/", expires: Date.now() / 1_000 + 3_600 }] });
    await service.close(1); await service.open(1, local, 1);
    expect(await left()).toContain("a.github.io");
  }, 40_000);

  it("예전에 받은 쿠키가 모두 다른 사이트의 것이면 로그인을 받아 둔 것으로 치지 않아, 새 로그인이 오면 다시 묻는다 (#290)", async () => {
    await service.clear(1, 1);
    const { vault } = (service as any).dependencies; const folder = path.join(root, "browser-profiles", "project-1"); fs.mkdirSync(folder, { recursive: true });
    const item = (domain: string): object => ({ name: "s", value: "v", domain, path: "/", expires: Date.now() / 1_000 + 3_600, secure: false, httpOnly: false, sameSite: "Lax" });
    fs.writeFileSync(path.join(folder, "wam-sites.json"), JSON.stringify({ signedIn: [], imported: { "amazonaws.com": { at: "2026-12-28", credential: vault.put("project", "1", "browser", "imported:amazonaws.com", JSON.stringify([item("bucket.s3.amazonaws.com")])) } } }));
    await service.open(1, local, 1); const session = (service as any).sessions.get(1);
    expect(session.sites.imported).toEqual({});
    permit(1, "amazonaws.com");
    await service.importLogin(1, { kind: "site", site: "amazonaws.com", cookies: [item("console.amazonaws.com")] });
    expect(granted(1)).toEqual([]); expect(Object.keys(session.sites.imported)).toEqual(["amazonaws.com"]);
  }, 40_000);

  it("예전 로그인을 치운 뒤 브라우저를 강제로 끝냈으면 다시 켤 때도 치워 되살아나지 않는다 (#290)", async () => {
    await service.clear(1, 1);
    const { vault } = (service as any).dependencies; const folder = path.join(root, "browser-profiles", "project-1"); fs.mkdirSync(folder, { recursive: true });
    const cookieCredential = vault.put("project", "1", "browser", "session-cookies", JSON.stringify([{ name: "s", value: "v", domain: "a.github.io", path: "/", expires: -1, secure: false, httpOnly: false, sameSite: "Lax" }]));
    fs.writeFileSync(path.join(folder, "wam-sites.json"), JSON.stringify({ signedIn: [], cookieCredential, imported: { "github.io": { at: "2026-12-28" } } }));
    const left = async (): Promise<string[]> => (await (service as any).sessions.get(1).context.cookies()).map((cookie: { domain: string }) => cookie.domain);
    const saved = (): any => JSON.parse(fs.readFileSync(path.join(folder, "wam-sites.json"), "utf8"));
    (service as any).saveCookies = async () => { throw new Error("저장 실패"); };
    await service.open(1, local, 1); expect(await left()).toEqual([]);
    // 지운 것이 저장되지 않은 채 꺼지면 보관함의 옛 로그인이 다시 들어온다. 그래도 치우고, 그사이 새로 한 로그인은 남긴다.
    const session = (service as any).sessions.get(1); const fresh = { name: "s", value: "새 로그인", domain: "a.github.io", path: "/", expires: Date.now() / 1_000 + 3_600 };
    expect(saved()).not.toHaveProperty("legacy"); expect(saved().removed).toHaveLength(1); expect(JSON.stringify(saved().removed)).not.toContain("github");
    await service.close(1); delete (service as any).saveCookies;
    await service.open(1, local, 1); expect(await left()).toEqual([]); expect(saved().removed).toHaveLength(1);
    expect(session).not.toBe((service as any).sessions.get(1)); await (service as any).sessions.get(1).context.addCookies([fresh]);
    // 켰을 때 하나도 없으면 그만 치운다.
    await service.close(1); await service.open(1, local, 1); expect(await left()).toEqual(["a.github.io"]); expect(saved()).not.toHaveProperty("removed");
  }, 40_000);

  it("예전 로그인을 치우다 실패하면 기록을 남겨 다음에 켤 때 다시 치운다 (#290)", async () => {
    await service.clear(1, 1); const folder = path.join(root, "browser-profiles", "project-1"); fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "wam-sites.json"), JSON.stringify({ signedIn: [], imported: { "github.io": { at: "2026-12-28" } } }));
    const saved = (): any => JSON.parse(fs.readFileSync(path.join(folder, "wam-sites.json"), "utf8"));
    const inner = service as any; const apply = inner.applyImports;
    inner.applyImports = (session: any) => { const { context } = session; const read = context.cookies; context.cookies = async () => { context.cookies = read; throw new Error("읽지 못함"); }; return apply.call(service, session); };
    await service.open(1, local, 1); delete inner.applyImports; await service.close(1);
    expect(saved()).toHaveProperty("legacy");
    await service.open(1, local, 1); expect(saved()).not.toHaveProperty("legacy"); expect(saved()).not.toHaveProperty("removed");
  }, 40_000);

  outside("다른 사이트의 확인창은 그 사이트를 허용받지 않은 채팅에 보이지 않고, 보고 있는 탭이 달라도 그 사이트의 규칙을 따른다", async () => {
    await service.clear(1, 1); await service.open(1, local, 1); const session = (service as any).sessions.get(1); (service as any).markSignedIn(session, external);
    // 외부 사이트의 탭에서 확인창이 뜨고, 사용자는 개발 화면의 탭을 보고 있다.
    const front = session.page; const other = await session.context.newPage(); void other.goto(`${external}/alert9`).catch(() => undefined);
    await until(() => last().dialog?.message === "/alert9"); await (service as any).show(session, front); expect(session.page.url()).toContain("127.0.0.1");
    const reading = service.agentRead(3, false); await until(() => last().approval?.chatId === 3); expect(last().approval!.site).toBe("0.0.0.0");
    service.decide(3, last().approval!.id, false, 1); const refused = await reading; expect(refused.status).toBe("denied"); expect(JSON.stringify(refused)).not.toContain("/alert9");
    permit(3, "0.0.0.0"); expect(await service.agentRead(3, false)).toMatchObject({ status: "dialog", dialog: { message: "/alert9" } });
    expect(await service.agentAct(3, { action: "dismiss_dialog" })).toHaveProperty("content"); expect(session.dialog).toBeNull();
  }, 40_000);

  outside("읽는 사이 로그인이 바뀌면 읽은 것을 주지 않고 다시 묻는다 (#290)", async () => {
    await service.clear(1, 1); await service.open(1, external, 1); const inner = service as any;
    const send = (value: string | null): Promise<void> => service.importLogin(1, { kind: "site", site: "0.0.0.0", cookies: value ? [{ name: "session", value, domain: "0.0.0.0", path: "/" }] : [] });
    await send("one"); const first = service.agentRead(1, true); await until(() => last().approval); service.decide(1, last().approval!.id, true, 1); expect(await first).toHaveProperty("content");
    const collect = inner.collect;
    inner.collect = async (...args: unknown[]) => { delete inner.collect; const result = await collect.apply(service, args); await send(null); await send("two"); return result; };
    const second = service.agentRead(1, true); await until(() => last().approval);
    service.decide(1, last().approval!.id, false, 1);
    const result = await second; expect(result).toMatchObject({ status: "denied" }); expect(result).not.toHaveProperty("content"); expect(result).not.toHaveProperty("image");
  }, 40_000);

  outside("승인을 기다리는 사이 페이지가 안쪽 틀을 스스로 바꾸면 앞선 승인으로 실행하지 않는다 (#291)", async () => {
    await service.clear(1, 1); await service.agentOpen(1, external); const { page } = (service as any).sessions.get(1);
    await page.evaluate(() => new Promise((resolve) => { const frame = document.createElement("iframe"); frame.src = "/inner"; frame.onload = resolve; document.body.append(frame); }));
    const click = async (): Promise<{ done: Promise<any> }> => { const { content } = await service.agentRead(1, false); const done = service.agentAct(1, { action: "click", ref: ref(content, "결제") }); done.catch(() => undefined); return { done }; };
    const allow = async (kind: string): Promise<void> => { await until(() => last().approval?.kind === kind); service.decide(1, last().approval!.id, true, 1); };
    let { done } = await click(); await allow("site"); await until(() => last().approval?.kind === "action");
    await page.evaluate(() => new Promise((resolve) => { const frame = document.querySelector("iframe")!; frame.onload = resolve; frame.src = "/who"; }));
    await allow("action"); await expect(done).rejects.toThrow("바뀌었"); expect(await page.title()).toBe("시험");
    ({ done } = await click()); await until(() => last().approval?.kind === "action");
    await page.evaluate(() => document.querySelector("iframe")!.remove());
    await allow("action"); await expect(done).rejects.toThrow("바뀌었"); expect(await page.title()).toBe("시험");
    ({ done } = await click()); await allow("action"); await done; expect(await page.title()).toBe("결제됨");
  }, 40_000);

  outside("로그인을 지우거나 바꾸면 이미 답한 허용도 거두고 다시 묻는다 (#290)", async () => {
    await service.clear(1, 1); await service.open(1, external, 1);
    const cookie = { name: "session", value: "one", domain: "0.0.0.0", path: "/" };
    const send = (cookies: object[]): Promise<void> => service.importLogin(1, { kind: "site", site: "0.0.0.0", cookies });
    const ask = async (): Promise<{ reading: Promise<any> }> => { (service as any).sessions.get(1).lastUserInputAt = 0; const reading = service.agentRead(1, false); reading.catch(() => undefined); await until(() => last().approval); return { reading }; };
    await send([cookie]);
    // 요청이 먼저 끝난 뒤에 허용했다. 그사이 로그인을 지웠으면 그 허용을 쓰지 않는다.
    const first = (await ask()).reading;
    for (const settle of (service as any).sessions.get(1).approval.settle.splice(0)) settle();
    expect(await first).toMatchObject({ status: "waiting_for_user" });
    service.decide(1, last().approval!.id, true, 1);
    await send([]);
    const second = (await ask()).reading;
    // 로그인이 없을 때 받은 허용은 새로 들어온 로그인에 쓰지 않는다.
    service.decide(1, last().approval!.id, true, 1);
    expect(await second).toHaveProperty("content");
    await send([{ ...cookie, value: "two" }]);
    const third = (await ask()).reading;
    // 답하기 전에 로그인이 바뀌어도 앞선 물음을 거두고 다시 묻게 한다.
    await send([]);
    expect(await third).toMatchObject({ status: "waiting_for_user", message: expect.stringContaining("거뒀습니다") });
    expect(last().approval).toBeNull();
  }, 40_000);

  outside("쓰던 크롬에 연결하면 WAM이 연 탭만 쓰고, 모든 사이트를 묻고, 로그인을 저장하지 않으며, 끊어도 크롬은 켜져 있다 (#291)", async () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "wam-daily-"));
    const chrome = spawn(executable!, ["--headless=new", "--no-sandbox", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", `${external}/login`], { stdio: "ignore" });
    try {
      const portFile = path.join(profile, "DevToolsActivePort");
      await until(() => fs.existsSync(portFile) && fs.readFileSync(portFile, "utf8").includes("\n/"));
      const [debugPort, target] = fs.readFileSync(portFile, "utf8").split("\n");
      attachUrl = `ws://127.0.0.1:${debugPort}${target}`;
      const tabs = async (): Promise<string[]> => ((await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()) as Array<{ type: string; url: string }>).filter((item) => item.type === "page").map((item) => item.url);
      await until(async () => (await tabs()).includes(`${external}/login`));
      await service.clear(1, 1);
      const state = await service.attach(1, "chrome", 1);
      expect(state).toMatchObject({ running: true, attached: "chrome", url: "" });
      expect(state.tabs).toHaveLength(1);
      // 이 컴퓨터의 주소도 로그인해 둔 것일 수 있어 묻는다.
      const own = service.agentOpen(1, `${local}/who`); await until(() => last().approval); expect(last().approval!.site).toBe("127.0.0.1");
      service.decide(1, last().approval!.id, false, 1); expect(await own).toMatchObject({ status: "denied" });
      // 사용자가 로그인해 둔 상태를 그대로 쓴다. 에이전트는 처음 보는 사이트라도 묻고 기다린다.
      const waiting = service.agentOpen(1, `${external}/who`);
      await until(() => last().approval);
      expect(last().approval!.summary).toContain("쓰던 브라우저에서");
      service.decide(1, last().approval!.id, true, 1);
      const read = await waiting;
      expect(read.content).toContain("session=abc");
      expect(read.tabs).toHaveLength(1);
      // 승인을 기다리는 사이 사용자가 크롬 창에서 직접 고치면, 고친 내용으로는 실행하지 않는다.
      const opened = await service.agentOpen(1, external);
      const removing = service.agentAct(1, { action: "click", ref: ref(opened.content, "결제") });
      removing.catch(() => undefined);
      await until(() => last().approval?.kind === "action");
      const { page } = (service as any).sessions.get(1);
      await page.locator("[name=id]").pressSequentially("x");
      service.decide(1, last().approval!.id, true, 1);
      await expect(removing).rejects.toThrow("바뀌었");
      expect(await page.title()).toBe("시험");
      // 다시 읽고 손대지 않았으면 그대로 실행한다.
      const again = service.agentAct(1, { action: "click", ref: ref((await service.agentRead(1, false)).content, "결제") });
      await until(() => last().approval?.kind === "action");
      service.decide(1, last().approval!.id, true, 1);
      await again;
      // 사용자가 보고 있는 브라우저이므로 찍느라 창의 그림을 키우지 않는다. 키웠으면 사진이 WAM 화면의 배율을 따라 1400x1000이 된다 (#364).
      await service.view(1, { width: 700, height: 500, scale: 2 }); expect(imageSize((await service.agentRead(1, true)).image!.data)).toBe("700x500");
      expect(await page.title()).toBe("결제됨");
      // 답을 늦게 해 요청이 끝난 뒤에 승인했어도, 그사이 직접 고쳤으면 다시 읽더라도 앞선 승인을 쓰지 않는다.
      const click = async (): Promise<Promise<any>> => { const { content } = await service.agentRead(1, false); return service.agentAct(1, { action: "click", ref: ref(content, "결제") }); };
      for (const change of [
        () => page.locator("[name=id]").pressSequentially("y"),
        // 고친 안쪽 틀이 사라져도 안다.
        async () => { await page.frameLocator("iframe").locator("#pay").click(); await page.evaluate(() => document.querySelector("iframe")!.remove()); },
      ]) {
        await service.agentOpen(1, `${external}/`);
        await page.evaluate(() => new Promise((resolve) => { const frame = document.createElement("iframe"); frame.src = "/inner"; frame.onload = resolve; document.body.append(frame); }));
        const first = click(); first.catch(() => undefined);
        await until(() => last().approval?.kind === "action");
        const { approval } = (service as any).sessions.get(1); const { id } = approval;
        // 기다리는 시간이 끝난 것처럼 요청을 먼저 돌려보낸다.
        for (const settle of approval.settle.splice(0)) settle();
        expect(await first).toMatchObject({ status: "waiting_for_user" });
        service.decide(1, id, true, 1);
        await change();
        const second = click(); second.catch(() => undefined);
        await until(() => last().approval && last().approval!.id !== id);
        service.decide(1, last().approval!.id, false, 1);
        expect(await second).toMatchObject({ status: "denied" });
        expect(await page.title()).toBe("시험");
      }
      // 안쪽 틀이 늦게 답하는 사이 바깥에서 고쳐도, 읽은 뒤 생긴 틀에서 고쳐도 안다.
      const session = (service as any).sessions.get(1);
      const typing = async (): Promise<unknown> => { const { content } = await service.agentRead(1, false); return ref(content, "아이디"); };
      const listeners = (): any => [...session.listeners.get(page).values()][0];
      let field = await typing(); const cdp = await listeners(); const evaluate = cdp.send.bind(cdp);
      cdp.send = async (method: string, params: unknown) => { const result = await evaluate(method, params); if (method === "Runtime.evaluate") { cdp.send = evaluate; await page.locator("[name=id]").pressSequentially("z"); } return result; };
      const value = await page.inputValue("[name=id]");
      await expect(service.agentAct(1, { action: "type", ref: field, text: "덮어쓰기" })).rejects.toThrow("바뀌었");
      expect(await page.inputValue("[name=id]")).toBe(`${value}z`);
      field = await typing();
      await page.evaluate(() => new Promise((resolve) => { const frame = document.createElement("iframe"); frame.src = "/inner"; frame.onload = resolve; document.body.append(frame); }));
      await page.frameLocator("iframe").last().locator("#pay").click();
      await expect(service.agentAct(1, { action: "type", ref: field, text: "덮어쓰기" })).rejects.toThrow("바뀌었");
      // 손대지 않은 틀이 생긴 것만으로는 막지 않는다.
      field = await typing();
      await page.evaluate(() => new Promise((resolve) => { const frame = document.createElement("iframe"); frame.src = "/inner"; frame.onload = resolve; document.body.append(frame); }));
      expect(await service.agentAct(1, { action: "type", ref: field, text: "됨" })).toHaveProperty("content");
      expect(await page.inputValue("[name=id]")).toBe("됨");
      // 페이지는 신호를 보거나 부를 수 없다.
      expect(await page.evaluate(() => "webAgentManagerInput" in window)).toBe(false);
      // WAM의 탭에서 열린 새 창은 함께 쓴다.
      await service.open(1, external, 1);
      await (service as any).sessions.get(1).page.click("text=새 창");
      await until(() => last().tabs.length === 2);
      expect(await tabs()).toHaveLength(3);
      await service.close(1);
      expect(chrome.exitCode).toBeNull();
      expect(await tabs()).toContain(`${external}/login`);
      expect(database.prepare("SELECT COUNT(*) AS n FROM credential_vault_entries WHERE purpose = 'browser' AND owner_id = '1'").get()).toEqual({ n: 0 });
      await service.open(1, `${external}/who`, 1);
      expect(service.state(1).attached).toBeNull();
      expect(await (service as any).sessions.get(1).page.textContent("body")).toContain("쿠키 없음");
      attachUrl = "ws://127.0.0.1:1/devtools/browser";
      await expect(service.attach(1, "chrome", 1)).rejects.toThrow("chrome://inspect/#remote-debugging");
      await expect(service.attach(1, "firefox", 1)).rejects.toThrow("Chrome과 Edge");
    } finally { chrome.kill("SIGKILL"); await new Promise((resolve) => setTimeout(resolve, 300)); fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  }, 60_000);

  it("쓰던 브라우저의 탭을 바꿀 때 창을 앞으로 꺼내지 않고, 고른 탭을 그리고 누른다 (#355)", async () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "wam-daily-"));
    const chrome = spawn(executable!, ["--headless=new", "--no-sandbox", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", local], { stdio: "ignore" });
    try {
      const portFile = path.join(profile, "DevToolsActivePort");
      await until(() => fs.existsSync(portFile) && fs.readFileSync(portFile, "utf8").includes("\n/"));
      attachUrl = `ws://127.0.0.1:${fs.readFileSync(portFile, "utf8").split("\n").join("")}`;
      await service.attach(1, "chrome", 1); await service.view(1, { width: 700, height: 500, scale: 1 }); await service.command(1, "newTab");
      const session = (service as any).sessions.get(1);
      for (const [index, page] of session.launched.pages().entries()) {
        page.bringToFront = vi.fn(async () => undefined); await service.command(1, "selectTab", index); await drawsAndPresses(session, page); expect(page.bringToFront).not.toHaveBeenCalled();
      }
    } finally { await service.close(1); chrome.kill("SIGKILL"); await new Promise((resolve) => setTimeout(resolve, 300)); fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  }, 40_000);

  it("페이지가 연 새 탭에서 앞 탭으로 돌아오면 그 탭을 골라 그리고 누른다 (#355)", async () => {
    await service.open(1, local, 1); await service.view(1, { width: 700, height: 500, scale: 1 });
    const session = (service as any).sessions.get(1); const first = session.page; first.bringToFront = vi.fn(first.bringToFront.bind(first));
    await first.click("text=새 창"); await until(() => last().tabs.length === 2 && session.page !== first);
    await service.command(1, "selectTab", 0); await service.view(1, { width: 640, height: 480, scale: 1 });
    await drawsAndPresses(session, first);
    await until(() => frames.at(-1)?.width === 640);
    expect(first.bringToFront).toHaveBeenCalledTimes(1);
  }, 40_000);

  it("서버가 갑자기 꺼져 남은 크롬은 서버가 다시 켜질 때와 기록을 지울 때 닫는다 (#318)", async () => {
    await service.open(1, `${local}/login`, 1);
    const left = (service as any).sessions.get(1); const closed = vi.fn(); left.context.on("close", closed);
    // 새 서버는 남은 크롬을 모른다. 켜자마자 기록을 지워도 크롬이 남지 않아야 한다.
    const next = create();
    try {
      await next.clear(1, 1);
      await until(() => closed.mock.calls.length);
      expect(fs.existsSync(path.join(root, "browser-profiles", "project-1"))).toBe(false);
    } finally { await next.shutdown(); }
  }, 40_000);

  it("마지막 탭을 닫으면 새 탭이 열리고, 크롬 창이 닫히면 꺼진 것으로 보인다 (#318)", async () => {
    await service.open(1, local, 1);
    await service.command(1, "closeTab", 0);
    await until(() => { const state = service.state(1); return state.running && state.tabs.length === 1 && state.url === ""; });
    await (service as any).sessions.get(1).page.close();
    await until(() => !service.state(1).running);
    expect((await service.open(1, local, 1)).running).toBe(true);
  }, 40_000);

  it("새 탭을 열어 검색하고, 장면은 답이 늦어도 몇 장까지 이어 보낸다 (#333)", async () => {
    await service.open(1, local, 1);
    await service.command(1, "newTab");
    expect(service.state(1)).toMatchObject({ url: "", tabs: [{ active: false }, { active: true }] });
    const session = (service as any).sessions.get(1);
    room = 5;
    // 화면이 계속 바뀌는 페이지
    await session.page.evaluate(() => { let count = 0; setInterval(() => { document.body.textContent = String(count += 1); }, 20); });
    await service.view(1, { width: 800, height: 600, scale: 1 });
    // 받을 화면이 없으면 멈춘다. 크롬이 답을 기다리지 않고 보내는 한두 장까지는 더 올 수 있다.
    await until(() => frames.length >= 5);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const sent = frames.length;
    expect(sent).toBeLessThanOrEqual(8);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(frames.length).toBe(sent);
    // 자리가 났다고 알리면 1초 자동 해제를 기다리지 않고 바로 이어 보낸다.
    room = Infinity;
    const at = Date.now();
    service.frameSeen(1);
    await until(() => frames.length > sent + 2);
    expect(Date.now() - at).toBeLessThan(450);
  }, 40_000);

  it("새 창으로 옮겨 가고 닫으면 돌아온다", async () => {
    const opened = await service.agentOpen(1, local);
    await service.agentAct(1, { action: "click", ref: ref(opened.content, "새 창") });
    await until(() => last().url.endsWith("/two") && last().tabs.length === 2);
    await service.command(1, "closeTab", 1);
    await until(() => last().tabs.length === 1 && last().url === `${local}/`);
    await service.command(1, "closeTab", 0);
    await until(() => last().running && last().url === "" && last().tabs.length === 1);
  }, 30_000);

  it("확인창에 답하려던 요청이 그사이 끊기거나 사용자가 멈추면 답하지 않는다 (#396)", async () => {
    await service.agentOpen(1, local); const inner = service as any; const { page } = inner.sessions.get(1);
    const ends: Array<[string, (gone: AbortController) => unknown, string]> = [["첫째", (gone) => gone.abort(), "연결이 끊겨"], ["둘째", () => service.command(1, "pause"), "화면이 바뀌었습니다"]];
    for (const [text, end, reason] of ends) {
      void page.evaluate((said: string) => { setTimeout(() => { document.title = `${said} ${confirm(said)}`; }, 0); }, text); await until(() => last().dialog?.message === text);
      expect(await service.agentRead(1, false)).toMatchObject({ status: "dialog" });
      // 그 사이트를 조작해도 되는지 살피는 동안 일어난 일이다.
      let pass = (): void => undefined; const held = vi.spyOn(inner, "mustAsk").mockImplementationOnce(() => new Promise<boolean>((resolve) => { pass = () => resolve(false); }));
      const gone = new AbortController(); const answering = service.agentAct(1, { action: "accept_dialog" }, gone.signal); answering.catch(() => undefined); await vi.waitFor(() => expect(held).toHaveBeenCalledOnce(), { timeout: 8_000 });
      await end(gone); pass(); await expect(answering).rejects.toThrow(reason); held.mockRestore();
      // 확인창은 그대로 떠 있고, 사용자가 답한 것이 쓰인다. 떠 있는 동안에는 페이지의 제목을 읽을 수 없다.
      expect(last().dialog?.message).toBe(text); await service.command(1, "resume"); await service.answerDialog(1, false, undefined); await vi.waitFor(async () => expect(await page.title()).toBe(`${text} false`), { timeout: 5_000 });
    }
  }, 40_000);

  it("읽는 사이 요청한 쪽이 끊긴 화면은 에이전트가 본 것으로 적지 않는다 (#396)", async () => {
    await service.agentOpen(1, local); const inner = service as any; const seen = (): unknown => inner.sessions.get(1).readAt.get(1); const before = seen(); const gone = new AbortController();
    const held = vi.spyOn(inner, "collect").mockImplementationOnce(async () => { gone.abort(); return { url: local }; });
    try { await expect(service.agentRead(1, false, gone.signal)).rejects.toThrow("연결이 끊겨"); expect(seen()).toBe(before); } finally { held.mockRestore(); }
    await service.agentRead(1, false); expect(seen()).not.toBe(before);
  }, 20_000);

  it("이미 답한 승인도, 화면을 견주는 사이 요청이 끊기면 쓰지 않고 카드를 거둔다 (#396)", async () => {
    await service.agentOpen(1, local); const inner = service as any; const session = inner.sessions.get(1); const gone = new AbortController();
    const card = (key: string): object => ({ id: key, chatId: 1, chatTitle: "", kind: "action", site: "shop.example", summary: "결제", signature: JSON.stringify([1, "action", "shop.example", key]), decision: "allow", expiresAt: Date.now() + 60_000, look: inner.look(session), payment: null, settle: [] });
    let pass = (): void => undefined; const held = vi.spyOn(inner, "compare").mockImplementationOnce(() => new Promise<string>((resolve) => { pass = () => resolve("same"); }));
    try {
      session.gone = gone.signal; session.approval = card("pay");
      const asking = inner.askUser(session, { chatId: 1, kind: "action", site: "shop.example", summary: "결제" }, "pay"); asking.catch(() => undefined); expect(held).toHaveBeenCalledOnce();
      gone.abort(); pass(); await expect(asking).rejects.toThrow("연결이 끊겨"); expect(session.approval).toBeNull();
      // 이 요청이 묻던 것이 아닌 카드는 건드리지 않는다.
      const other = session.approval = card("other"); await expect(inner.askUser(session, { chatId: 1, kind: "action", site: "shop.example", summary: "결제" }, "pay")).rejects.toThrow("연결이 끊겨"); expect(session.approval).toBe(other);
    } finally { held.mockRestore(); session.gone = null; session.approval = null; }
  }, 20_000);
});
