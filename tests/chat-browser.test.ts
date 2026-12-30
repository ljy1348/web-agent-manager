import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { findBrowserExecutable } from "../src/server/services/browser-rules";
import { ChatBrowserService, PressWatch } from "../src/server/services/chat-browser";
import { CredentialVault } from "../src/server/services/credential-vault";
import type { BrowserState } from "../src/shared/browser";

const executable = findBrowserExecutable();
const PAGE = `<!doctype html><title>시험</title><h1>안녕</h1><label>아이디 <input name=id></label><label>비밀번호 <input type=password name=pw></label>
<button onclick="document.title='검색됨'">검색</button><button onclick="document.title='삭제됨'">삭제</button><button onclick="document.title=confirm('정말?')?'예':'아니요'">묻기</button>
<a href="/two" target=_blank>새 창</a><input type=number name=count value=1>`;

describe.skipIf(!executable)("WAM 브라우저 (#288, #289)", () => {
  let server: http.Server; let port = 0; let root = ""; let database: AppDatabase; let service: ChatBrowserService;
  const states: BrowserState[] = []; const frames: Array<{ data: string; width: number }> = [];
  // 외부 사이트처럼 다루게 하려고 이 컴퓨터로 이어지는 다른 이름을 쓴다.
  let external = ""; let local = ""; let internal = "";
  // Windows의 크롬은 0.0.0.0을 열지 않는다. 승인 판정은 운영체제와 상관없는 코드라 다른 곳에서 확인한다.
  const outside = it.skipIf(process.platform === "win32");
  let attachUrl = "";
  // 이만큼 보낸 뒤에는 받을 화면이 없다고 답한다.
  let room = Infinity;
  const last = (): BrowserState => states.at(-1)!;
  const until = async (check: () => unknown): Promise<void> => { await vi.waitFor(() => { if (!check()) throw new Error("아직"); }, { timeout: 8_000, interval: 30 }); };
  const ref = (content: unknown, name: string): string => new RegExp(`"${name}"[^\\n]*?\\[ref=(\\w+)\\]`).exec(String(content))![1];

  const create = (capacity = { cpuCores: 2, availableMemory: 8e9, cpuUsage: 0 }): ChatBrowserService => new ChatBrowserService({
    database, dataDir: root, ownUrls: ["http://127.0.0.1:1"], vault: new CredentialVault(database, root), capacity: () => capacity,
    attachEndpoint: () => attachUrl,
    transport: { browserFrame: (_ids, frame) => { frames.push(frame); return frames.length < room; }, browserState: (state) => { states.push(state); } },
  });

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.url?.startsWith("/missing.json")) { response.statusCode = 404; return void response.end("{}"); }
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
      if (request.url === "/names") return void response.end(`<title>그대로</title><ul><li aria-label="첫 상품" onclick="document.title='결제됨'"><strong>10,000원</strong> <em>결제하기</em></li></ul><div role="option" aria-label="계정 삭제" onclick="document.title='삭제됨'" style="width:40px"><span>X</span></div><div onclick="document.title='송금됨'" title="송금" style="width:60px"><b role="img" aria-label="화살표">→</b></div><button onclick="document.title='넘김'">다음 쪽</button>`);
      if (request.url === "/label") return void response.end(`<title>칸</title><label for="pw">로그인 키</label><input id="pw" type="password"><label for="tel">연락처</label><input id="tel" oninput="const d = this.value.replace(/\\D/g, ''); this.value = d.slice(0,3) + '-' + d.slice(3,7) + '-' + d.slice(7)">`);
      // 초점을 놓아주지 않는 알림 창. 안쪽 틀의 칸을 골라도 바깥 창이 초점을 가져간다.
      if (request.url === "/trap") return void response.end(`<title>창</title><input aria-label="검색어"><iframe src="http://localhost:${port}/deep" style="display:block;width:300px;height:150px"></iframe><div role="dialog"><textarea aria-label="메모">원래 메모</textarea></div><script>const memo = document.querySelector("textarea"); const keep = () => { if (document.activeElement !== memo) memo.focus(); }; document.addEventListener("focusin", keep); window.addEventListener("blur", () => setTimeout(keep)); memo.focus();</script>`);
      if (request.url === "/panel") return void response.end(`<title>그대로</title><style>.tip span{display:none}.tip:hover span{display:inline}</style><div role="tabpanel" class="page" hidden>다른 탭</div><div role="tabpanel" class="page" tabindex="0"><p id="clock">0</p><ul><li>항목 <button>수정</button> <button>삭제</button></li></ul><button onclick="document.title='넘김'">다음 쪽</button><button class="tip" onclick="document.title='저장됨'">저장 <span>지금 저장합니다</span></button><button class="tip" onclick="document.title='보냄'">보내기 <span>바로 보냅니다</span></button><label for="memo">메모</label> <input id="memo" onfocus="document.title='메모칸'"></div><script>setInterval(() => { clock.textContent = Date.now(); }, 100)</script>`);
      if (request.url === "/keys") return void response.end(`<title>그대로</title><form onsubmit="document.title='조회됨';return false"><input id="word" aria-label="낱말"><button>조회</button><button id="drop" type="button" onclick="document.title='삭제됨'">삭제</button></form><iframe title="댓글" src="http://localhost:${port}/reply"></iframe><script>onmessage = (event) => { document.title = event.data; }</script>`);
      if (request.url === "/reply") return void response.end(`<button onclick="top.postMessage('댓글 삭제됨', '*')">댓글 삭제</button>`);
      if (request.url === "/fields") return void response.end(`<title>칸</title><input id="sum" aria-label="금액" value="-100" onbeforeinput="event.preventDefault()"><input id="key" aria-label="열쇠" onfocus="this.type='password'">`);
      // 항목마다 삭제 단추가 있는 목록. 하나는 표, 하나는 표시 없는 상자, 하나는 누를 수 있는 카드다.
      if (request.url === "/rows") return void response.end(`<title>그대로</title><table><tr><td><a href="#">표 가</a></td><td><button aria-label="표에서 삭제">삭제</button></td></tr></table><div class="r"><b>상자 가</b><p><button aria-label="상자에서 삭제">삭제</button></p></div><div class="r"><b>상자 나</b><p><button>수정</button></p></div><div onclick="1" style="cursor:pointer"><a href="#">카드 가</a><button aria-label="카드에서 삭제">삭제</button></div><script>document.addEventListener("click", (event) => { const row = event.target.closest("tr,.r,[onclick]"); document.title = "삭제됨 " + row.querySelector("a,b").textContent; })</script>`);
      // 항목마다 같은 이름의 단추가 있는 여러 모양의 목록. .w에는 항목 이름, .x에는 누를 단추가 있다.
      if (request.url === "/shapes") return void response.end(`<title>그대로</title><p id="clock">0</p><div id="lists">${([
        ["td", "<table>", (n: string) => `<tr><td class="p">1</td><td class="p"><a href="#" class="w">${n}</a></td><td class="p"><a href="#">수정</a> <a href="#" class="x">삭제</a></td></tr>`],
        ["감싼 단추", "", (n: string) => `<div class="line"><span class="w">${n}</span><div><div class="i"><button>수정</button></div><div class="i"><button class="x">삭제</button></div></div></div>`],
        ["동작 목록", "", (n: string) => `<div class="card"><h3 class="w">${n}</h3><ul><li><a href="#">수정</a></li><li><a href="#" class="x">삭제</a></li></ul></div>`],
        ["가격 옆", "", (n: string) => `<div class="line"><b class="w">${n}</b><div class="cell">12,000원 <button class="x">환불</button></div></div>`],
        ["이름이 단추", "", (n: string) => `<div class="line"><button class="w">${n}</button><button class="x">삭제</button></div>`],
        ["이름이 입력칸", "<table>", (n: string) => `<tr><td><input class="w" value="${n}"></td><td><button class="x">삭제</button></td></tr>`],
        ["아이콘", "", (n: string) => `<div><p class="w">${n}</p><div><button><svg width="9" height="9"><circle r="1"/></svg></button><button class="x"><svg width="9" height="9"><rect/></svg></button></div></div>`],
        ["긴 이름", "", (n: string) => `<div class="line"><p class="w">${"같은 앞부분 ".repeat(20)}${n}</p><button class="x">삭제</button></div>`],
      ] as Array<[string, string, (n: string) => string]>).map(([id, open, row]) => `<section id="${id}">${open}${row("항목 가")}${row("항목 나")}${open ? "</table>" : ""}</section>`).join("")}</div><script>setInterval(() => { clock.textContent = Date.now(); }, 100); document.addEventListener("click", (event) => { const hit = event.target.closest(".x"); if (hit) document.title = "눌림"; event.preventDefault(); })</script>`);
      // 항목의 경계를 알기 어려운 화면들. shift()는 목록이 밀려 같은 자리에 다른 항목이 오는 것이다.
      const scenes: Record<string, string> = {
        product: `<main><h1>운동화</h1><p>남은 시간 <b id="tick">600</b></p><div class="bar"><span>89,000원</span><button class="x">구매하기</button></div></main><div class="fixed"><button>구매하기</button></div><script>let n = 600; setInterval(() => { tick.textContent = --n; }, 1000); shift = () => { document.querySelector("h1").textContent = "가방"; }</script>`,
        banner: `<p id="ad">광고 0</p><h1>운동화</h1><button class="x">구매하기</button><script>let n = 0; setInterval(() => { ad.textContent = "광고 " + ++n; }, 1600); shift = () => { document.querySelector("h1").textContent = "가방"; }</script>`,
        fares: `${["10:00 제주행", "11:00 제주행"].map((name) => `<div class="flight"><h3 class="w">${name}</h3><div class="fares"><div class="fare">일반석 50,000원 <button class="x">구매</button></div><div class="fare">우대석 90,000원 <button>구매</button></div></div></div>`).join("")}`,
        orders: `${["주문 A", "주문 B"].map((name, index) => `<div class="order"><b class="w">${name}</b><div class="state">${index ? "배송됨" : "준비중"}${index ? "" : ' <button class="x">주문 취소</button>'}</div><div class="state">영수증</div></div>`).join("")}`,
        comments: `<div class="post"><h1>제목</h1><button>삭제</button></div><ul>${["홍길동", "김철수", "나"].map((name) => `<li><b class="w">${name}</b> 댓글입니다 ${name === "나" ? '<button class="x">삭제</button>' : ""}</li>`).join("")}</ul>`,
        posts: `${["글 A", "글 B"].map((name) => `<div class="post"><h3 class="w">${name}</h3><p>${"본문 문장이 이어집니다 ".repeat(400)}</p><button class="x">삭제</button></div>`).join("")}`,
        marks: `<div class="row"><b class="w">항목 가</b><button class="x"><svg width="9" height="9"><circle r="1"/></svg></button><button class="x"><svg width="9" height="9"><rect/></svg></button></div>`,
        grid: `<div>${["10:00 열차", "11:00 열차", "12:00 열차"].map((name) => `<p class="w">${name}</p><p>서울에서 부산</p><button class="x">결제</button>`).join("")}</div>`,
        long: `${["상품 A", "상품 B"].map((name) => `<div class="card"><h3 class="w">${name}</h3><p>${"설명이 이어집니다 ".repeat(80)}</p><button class="x">구매하기</button></div>`).join("")}`,
        deal: `<div><h3 class="w">특가 상품 0</h3><p>10,000원</p><button class="x">구매하기</button></div>`,
        clock: `<ul>${["특가 상품", "다른 상품"].map((name) => `<li><b class="w">${name}</b> 남은 시간 <i>600</i> <button class="x">구매하기 <i>600</i></button></li>`).join("")}</ul><script>let n = 600; setInterval(() => { n--; for (const item of document.querySelectorAll("i")) item.textContent = n; }, 1000)</script>`,
        news: `<p id="news">소식 0</p><h1>운동화</h1><button class="x">구매하기</button><script>let n = 0; const timer = setInterval(() => { news.textContent = "소식 " + ++n; }, 2600); stopNews = () => clearInterval(timer)</script>`,
        indent: `<main>${Array.from({ length: 700 }, (_, n) => `<div class="line">${"\n            ".repeat(8)}<span class="w">항목 ${n}</span>${"\n            ".repeat(8)}<button class="x">삭제</button></div>`).join("")}</main>`,
        bubble: `<h1>글 가</h1><button class="x">삭제</button><script>const x = document.querySelector(".x"); let tip; x.onmouseenter = () => { tip = document.createElement("div"); tip.textContent = "되돌릴 수 없습니다"; tip.style = "position:fixed;top:300px"; document.body.append(tip); }; x.onmouseleave = () => tip.remove()</script>`,
        slowbubble: `<h1>글 가</h1><button class="x">삭제</button><script>const x = document.querySelector(".x"); let tip, timer; x.onmouseenter = () => { timer = setTimeout(() => { tip = document.createElement("div"); tip.textContent = "되돌릴 수 없습니다"; tip.style = "position:fixed;top:300px"; document.body.append(tip); }, 300); }; x.onmouseleave = () => { clearTimeout(timer); tip?.remove(); }</script>`,
        swap: `<h1>글 가</h1><button class="x" onmouseenter="this.firstChild.style.color='red'" onmouseleave="this.firstChild.style.color=''"><svg width="20" height="20"><rect width="9" height="9"/></svg></button>`,
        live: `<ul>${[0, 1].map((index) => `<li><b class="w">댓글 ${index}</b> <button class="x">삭제</button></li>`).join("")}</ul><script>let n = 1; const names = document.querySelectorAll(".w"); const timer = setInterval(() => { n++; names[0].textContent = "댓글 " + n; names[1].textContent = "댓글 " + (n + 1); }, 1000); stopLive = (name) => { clearInterval(timer); names[0].textContent = name; }</script>`,
        order: `<h1>주문서</h1><p id="ago">3분 전</p><p>합계 <b id="price">12,000원</b></p><div><p>받는 곳</p><button class="x">결제하기</button></div>`,
        timer: `<h1>주문서</h1><input type="button" class="x" value="결제하기 (299초)"><script>let n = 299; setInterval(() => { document.querySelector(".x").value = "결제하기 (" + --n + "초)"; }, 1000)</script>`,
        slowbanner: `<p id="ad">광고 0</p><h1>운동화</h1><button class="x">구매하기</button><script>let n = 0; setInterval(() => { ad.textContent = "광고 " + ++n; }, 3000)</script>`,
        quick: `<div class="x card" style="cursor:pointer;width:200px;height:90px"><b class="w">운동화 A</b></div><div class="card">가방 B</div><script>const card = document.querySelector(".x"); card.onmouseenter = () => card.insertAdjacentHTML("beforeend", "<i>바로 구매</i>"); card.onmouseleave = () => card.querySelector("i").remove(); shift = () => { document.querySelector(".w").textContent = "가방 B"; }</script>`,
        quicklink: `<a href="#" class="x" style="display:block;width:200px;height:90px;position:relative"><b class="w">운동화 A</b></a><script>const card = document.querySelector(".x"); card.onmouseenter = () => card.insertAdjacentHTML("beforeend", "<button style='position:absolute;inset:0'>바로 구매</button>"); card.onmouseleave = () => card.querySelector("button").remove()</script>`,
        hovername: `<h1 class="w">글 가</h1><button class="x"><svg width="20" height="20"></svg></button><script>const x = document.querySelector(".x"); x.onmouseenter = () => x.setAttribute("aria-label", "영구 삭제"); x.onmouseleave = () => x.removeAttribute("aria-label")</script>`,
        chat: `<h1 class="w">라이브</h1><div id="talk"><p>첫 글</p></div><button class="x">구매하기</button><script>let n = 0; setInterval(() => { const line = document.createElement("p"); line.textContent = "대화 " + ++n; talk.append(line); }, 1000)</script>`,
        sold: `<h1 class="w">운동화</h1><div class="x" style="cursor:pointer">구매하기 <i>가나님이 샀어요</i></div><script>let n = 0; setInterval(() => { document.querySelector("i").textContent = String.fromCharCode(44032 + 97 * ++n, 45208 + 55 * n) + "님이 샀어요"; }, 1000)</script>`,
        rowhover: `<style>.r{height:40px} .r .x{visibility:hidden} .r:hover .x{visibility:visible}</style><div class="r"><b class="w">글 가</b> <button class="x">삭제</button></div><div class="r">글 나</div>`,
        rowgone: `<style>.r{height:40px} .r .x{display:none} .r:hover .x{display:inline}</style><div class="r"><b class="w">글 가</b> <button class="x">삭제</button></div><div class="r">글 나</div>`,
        hovermenu: `<div id="wrap" style="display:inline-block;position:relative;margin:60px"><button id="more">더보기</button></div><script>wrap.onmouseenter = () => { if (!wrap.querySelector(".menu")) wrap.insertAdjacentHTML("beforeend", '<div class="menu" style="position:absolute;top:100%;left:0;width:160px"><button class="x">프로젝트 삭제</button></div>'); }; wrap.onmouseleave = () => wrap.querySelector(".menu")?.remove()</script>`,
        twostep: `<h1>글 가</h1><button id="two">삭제</button><script>two.onclick = () => { if (two.textContent === "정말 삭제") document.title = "눌림"; else two.textContent = "정말 삭제"; }; two.onmouseleave = () => { two.textContent = "삭제"; }</script>`,
        photos: `<div id="wrap" style="width:300px;height:200px"><b>사진</b></div><script>let n = 1; wrap.onmouseenter = () => { const next = document.createElement("button"); next.id = "next"; next.textContent = "다음 사진"; next.onclick = () => { document.title = "사진" + ++n; }; wrap.append(next); }; wrap.onmouseleave = () => document.querySelector("#next").remove()</script>`,
        arrow: `<h1>운동화</h1><button class="x" style="width:100px" onmouseenter="this.textContent='→'" onmouseleave="this.textContent='구매하기'">구매하기</button>`,
        picture: `<h1>운동화</h1><button class="x" style="width:100px;height:30px" onmouseenter="this.innerHTML='<svg width=9 height=9></svg>'" onmouseleave="this.textContent='구매하기'">구매하기</button>`,
        late: `<div class="x" style="cursor:pointer;width:260px;height:90px"><b>삭제 예정 상품</b></div><script>tip = "자세히"; const x = document.querySelector(".x"); x.onmouseenter = () => x.insertAdjacentHTML("beforeend", "<i>" + tip + "</i>"); x.onmouseleave = () => x.querySelector("i").remove()</script>`,
        slides: `<style>section{display:none} section.on{display:block}</style><section class="on">운동화 10,000원</section><section>노트북 2,000,000원</section><button class="x">구매하기</button>`,
        fades: `<style>section{opacity:0} section.on{opacity:1}</style><section class="on">운동화 10,000원</section><section>노트북 2,000,000원</section><button class="x">구매하기</button>`,
        cssarrow: `<style>.x:hover .a,.x:not(:hover) .b{display:none}</style><h1>운동화</h1><button class="x" style="width:100px"><span class="a">구매하기</span><span class="b">→</span></button>`,
        goods: `<style>.x:hover .a,.x:not(:hover) .b{display:none} section{height:600px}</style>${[1, 2, 3, 4].map((n) => `<section><h2>상품 ${n}</h2><button class="x" id="go${n}" style="width:120px"><span class="a">구매하기</span><span class="b">→</span></button></section>`).join("")}`,
        slowarrow: `<h1>운동화</h1><button class="x" style="width:100px" onmouseenter="setTimeout(() => { this.textContent='→'; }, 300)" onmouseleave="this.textContent='구매하기'">구매하기</button>`,
        priced: `<h1>운동화</h1><select id="size" aria-label="크기" onchange="price.textContent = this.value"><option value="89,000원">250</option><option value="92,000원">260</option></select><style>.x:hover .a,.x:not(:hover) .b{display:none}</style><button class="x" style="width:100px"><span class="a">구매하기</span><span class="b" id="price">89,000원</span></button>`,
        form: `<style>.x:hover .a,.x:not(:hover) .b{display:none}</style><form onsubmit="document.title='눌림'; return false"><input id="memo" aria-label="메모"><button class="x" type="button" style="width:100px"><span class="a">구매하기</span><span class="b">→</span></button></form>`,
        named: `<h1>운동화</h1><button class="x" style="width:100px;height:30px" onmouseenter="this.textContent='확대'" onmouseleave="this.innerHTML='<svg width=9 height=9></svg>'"><svg width="9" height="9"></svg></button>`,
        images: `<style>img{display:none} img.on{display:block}</style><section class="on"><img class="on" alt="운동화 10,000원"></section><section><img alt="노트북 2,000,000원"></section><button class="x">구매하기</button>`,
        stacked: `<style>section{opacity:0} section.on{opacity:1}</style><article><section class="on">운동화 10,000원</section><section>노트북 2,000,000원</section><button class="x">구매하기</button></article>`,
        flip: `<style>li{display:none} li.on{display:block}</style><h1>운동화</h1><ul>${Array.from({ length: 10 }, (_, index) => `<li class="${index ? "" : "on"}">${index}초</li>`).join("")}</ul><button class="x">구매하기</button><script>let n = 0; setInterval(() => { n = (n + 9) % 10; document.querySelectorAll("li").forEach((item, index) => item.classList.toggle("on", index === n)); }, 1000)</script>`,
        pay: `<input id="sum" aria-label="금액" value="10000"><button class="x">송금하기</button>`,
      };
      const scene = scenes[request.url?.split("/scene/")[1] ?? ""];
      // doctype이 없으면 크롬이 :hover를 링크에만 맞춰, 실제 사이트와 다르게 움직인다.
      if (scene) return void response.end(`<!doctype html><title>그대로</title>${scene}<script>window.shift ??= () => { const names = [...document.querySelectorAll(".w")]; names.forEach((item, index) => { item.textContent = index ? names[index - 1].dataset.was : "새 항목"; }); }; for (const item of document.querySelectorAll(".w")) item.dataset.was = item.textContent; document.addEventListener("click", (event) => { if (event.target.closest(".x")) document.title = "눌림"; })</script>`);
      if (request.url === "/hover") return void response.end(`<title>그대로</title><div class="r"><b>항목 가</b><button id="go" title="바로 삭제합니다" onclick="document.title='눌림'">삭제</button></div><div class="r"><b>항목 나</b><button>삭제</button></div><script>const row = document.querySelector(".r"); row.onmouseenter = () => { row.classList.add("on"); go.removeAttribute("title"); go.insertAdjacentHTML("beforeend", "<i> 설명</i>"); }; row.onmouseleave = () => { row.classList.remove("on"); go.title = "바로 삭제합니다"; go.querySelector("i").remove(); }</script>`);
      if (request.url === "/parts") return void response.end(`<title>그대로</title><script>customElements.define("x-button", class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: "open" }).innerHTML = "<button><slot></slot></button>"; } })</script>${["다음", "<span>이전</span>", "글 삭제"].map((name, index) => `<x-button id="b${index}" onclick="document.title='눌림${index}'">${name}</x-button>`).join("")}`);
      if (request.url === "/icons") return void response.end(`<title>그대로</title><article onclick="1" style="cursor:pointer"><h2>여름 여행 사진</h2><button id="bin" onclick="document.title='지워짐'"><svg width="20" height="20"></svg></button></article><button aria-label="Share" onclick="document.title='공유됨'">Shared with 3</button><div role="tablist"><button role="tab" id="orders">주문 내역</button></div><div role="tabpanel" tabindex="0" aria-labelledby="orders"><button onclick="document.title='넘김'">다음 쪽</button><input placeholder="검색어" onfocus="document.title='검색칸'"></div>`);
      if (request.url === "/menu") return void response.end(`<title>그대로</title><div id="menu" role="menu" tabindex="0" aria-label="옵션" aria-activedescendant="m1"><div role="menuitem" id="m0">수정</div><div role="menuitem" id="m1">프로젝트 삭제</div></div><div id="plain" role="menu" tabindex="0" aria-label="옵션"><div role="menuitem">프로젝트 삭제</div></div><input id="palette" aria-label="명령" aria-activedescendant="p1"><div role="listbox"><div role="option" id="p0">설정 열기</div><div role="option" id="p1">저장소 삭제</div></div><form onsubmit="return false"><button>파일 첨부</button><textarea id="chat" aria-label="내용"></textarea><button>보내기</button></form><form onsubmit="document.title='찾음';return false"><input id="find" aria-label="주문 번호"><button>조회</button></form><script>document.addEventListener("keydown", (event) => { if (event.key === "Enter" && event.target.id !== "find") document.title = "실행됨"; })</script>`);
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
    const address = Object.values(os.networkInterfaces()).flatMap((items) => items ?? []).find((item) => item.family === "IPv4" && !item.internal)?.address;
    local = `http://127.0.0.1:${port}`; external = `http://0.0.0.0:${port}`; internal = address ? `http://${address}:${port}` : "";
    root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-browser-"));
    database = openDatabase({ dataDir: root } as AppConfig);
    database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')");
    database.exec("INSERT INTO projects(id, name, path) VALUES (1, 'a', '/tmp/a'), (2, 'b', '/tmp/b')");
    database.exec("INSERT INTO chats(id, project_id, provider, title, tmux_name) VALUES (1, 1, 'claude', 'a', 't1'), (2, 2, 'codex', 'b', 't2'), (3, 1, 'grok', 'c', 't3')");
    service = create();
  });
  afterEach(async () => { await service.close(1); await service.close(2); states.length = 0; frames.length = 0; room = Infinity; });
  afterAll(async () => { await service.shutdown(); server.close(); database.close(); fs.rmSync(root, { recursive: true, force: true }); });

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
    expect((await service.agentAct(1, { action: "click", ref: ref(opened.content, "삭제") })).title).toBe("삭제됨");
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

  outside("위험한 이름이 고른 요소나 그 바깥에만 있어도 승인을 받는다 (#342)", async () => {
    const opened = await service.agentOpen(1, `${external}/names`); const content = String(opened.content); let site = true;
    for (const [name, risky] of [["첫 상품", "결제하기"], ["계정 삭제", "계정 삭제"], ["화살표", "송금"]]) {
      const act = service.agentAct(1, { action: "click", ref: ref(content, name) });
      if (site) { await until(() => last().approval?.kind === "site"); service.decide(1, last().approval!.id, true, 1); site = false; }
      await until(() => last().approval?.kind === "action"); expect(last().approval!.summary).toContain(risky);
      service.decide(1, last().approval!.id, false, 1); expect(await act).toMatchObject({ status: "denied" });
    }
    // 위험하지 않은 단추는 묻지 않는다.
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

  outside("옆에 위험한 단추가 있거나 설명이 떠도 묻지 않고, 시계가 도는 화면에서도 한 번 승인하면 누른다 (#342)", async () => {
    const opened = await service.agentOpen(1, `${external}/panel`); const content = String(opened.content); const click = (name: string) => service.agentAct(1, { action: "click", ref: ref(content, name) });
    const first = click("다음 쪽"); await until(() => last().approval?.kind === "site"); service.decide(1, last().approval!.id, true, 1); expect((await first).title).toBe("넘김");
    for (const [name, title] of [["저장", "저장됨"], ["메모", "메모칸"]]) expect((await click(name)).title).toBe(title);
    const send = click("보내기"); await until(() => last().approval?.kind === "action"); expect(last().approval!.summary).not.toContain("삭제");
    // 시계가 여러 번 바뀐 뒤에 답한다.
    await new Promise((resolve) => setTimeout(resolve, 600)); service.decide(1, last().approval!.id, true, 1); expect((await send).title).toBe("보냄");
  }, 60_000);

  // 카드가 바뀐 바로 뒤에는 허용을 받지 않으므로, 사용자처럼 다시 보고 누른다.
  const approve = async (yes = true): Promise<string> => {
    for (;;) {
      await until(() => last().approval?.kind === "action"); const { id, summary } = last().approval!;
      try { service.decide(1, id, yes, 1); return summary; } catch (error) { if (!String(error).includes("요청의 내용도 바뀌었습니다")) throw error; await new Promise((resolve) => setTimeout(resolve, 100)); }
    }
  };
  // 옛 화면을 보고 허용하면 누르지 않고 바뀐 내용의 카드를 다시 보여 준다. 그 카드의 글을 돌려주고 거절한다.
  const refuseNew = async (old: string): Promise<string> => { await until(() => last().approval && last().approval!.id !== old); return approve(false); };

  outside("허용한 뒤 목록이 바뀌어 같은 단추가 다른 항목의 것이 되면 누르지 않는다 (#342)", async () => {
    const opened = await service.agentOpen(1, `${external}/rows`); const content = String(opened.content); const { page } = (service as any).sessions.get(1); let site = true;
    for (const [name, item, cell] of [["표에서 삭제", "표 가", "td a"], ["상자에서 삭제", "상자 가", ".r b"], ["카드에서 삭제", "카드 가", "[onclick] a"]]) for (const changed of [true, false]) {
      const act = service.agentAct(1, { action: "click", ref: ref(content, name) }).then((result: any) => result.title, (error: Error) => error.message);
      if (site) { await until(() => last().approval?.kind === "site"); service.decide(1, last().approval!.id, true, 1); site = false; }
      // 무엇을 지우는지 승인 카드에 보인다.
      await until(() => last().approval?.kind === "action"); expect(last().approval!.summary).toContain(item);
      const write = (value: string) => page.evaluate(([where, text]: string[]) => { document.querySelector(where)!.textContent = text; }, [cell, value]);
      const { id } = last().approval!; if (changed) await write("다른 항목"); service.decide(1, id, true, 1);
      if (changed) { expect(await refuseNew(id)).toContain("다른 항목"); await act; expect(await page.title()).not.toContain("다른 항목"); await write(item); } else expect(await act).toBe(`삭제됨 ${item}`);
    }
  }, 60_000);

  // 시험 화면의 요소를 읽기 결과의 번호로 바꾼다.
  const refAt = async (page: any, selector: string, inside = false): Promise<string> => {
    const { handle, frame } = await page.locator(selector).resolve(2_000); const target = inside ? await handle.find((el: Element) => el.shadowRoot!.querySelector("button")) : handle;
    const { node } = await target.session.send("DOM.describeNode", { objectId: target.objectId }); return page.refOf(frame, node.backendNodeId);
  };
  const allow = async (kind: "site" | "action", yes = true): Promise<string> => { await until(() => last().approval?.kind === kind); const { id, summary } = last().approval!; service.decide(1, id, yes, 1); return summary; };

  outside("목록의 모양과 상관없이 허용한 항목이 바뀌면 누르지 않고, 그대로면 누른다 (#342)", async () => {
    await service.agentOpen(1, `${external}/shapes`); const { page } = (service as any).sessions.get(1); let site = true;
    for (const shape of await page.evaluate(() => [...document.querySelectorAll("section")].map((item) => item.id))) for (const changed of [true, false]) {
      await page.evaluate(() => { document.title = "그대로"; }); await service.agentRead(1, false);
      const act = service.agentAct(1, { action: "click", ref: await refAt(page, `section[id="${shape}"] .x`) }).then((result: any) => result.title, (error: Error) => error.message);
      if (site) { await allow("site"); site = false; }
      await until(() => last().approval?.kind === "action"); if (shape !== "긴 이름") expect(last().approval!.summary, shape).toContain("항목 가");
      if (changed) await page.evaluate((id: string) => { const name: any = document.getElementById(id)!.querySelector(".w"); if (name.matches("input")) name.value = "다른 것"; else name.textContent = `${name.textContent} 다른 것`; }, shape);
      const { id } = last().approval!; await approve(); if (changed) await refuseNew(id); expect(await act, shape).toBe(changed ? undefined : "눌림");
      if (changed) { expect(await page.title(), shape).toBe("그대로"); await page.evaluate((id: string) => { const name: any = document.getElementById(id)!.querySelector(".w"); if (name.matches("input")) name.value = "항목 가"; else name.textContent = name.textContent.replace(" 다른 것", ""); }, shape); }
    }
  }, 120_000);

  outside("늦게 허용해도 허용한 항목에만 쓰고, 다른 항목이면 다시 묻는다 (#342)", async () => {
    await service.agentOpen(1, `${external}/shapes`); const { page } = (service as any).sessions.get(1); const session = (service as any).sessions.get(1);
    const [first, second] = [await refAt(page, `section[id="긴 이름"] .x`), await refAt(page, `section[id="긴 이름"] > :last-child .x`)]; const click = (id: string) => service.agentAct(1, { action: "click", ref: id });
    const act = click(first); await allow("site"); await until(() => last().approval?.kind === "action"); const { id } = last().approval!;
    // 기다리는 시간이 끝나 먼저 돌아간 뒤에 허용했다.
    for (const settle of session.approval.settle.splice(0)) settle(); expect(await act).toMatchObject({ status: "waiting_for_user" });
    service.decide(1, id, true, 1); const other = click(second); await until(() => last().approval && last().approval!.id !== id); await allow("action", false); expect(await other).toMatchObject({ status: "denied" });
    const again = click(first); await until(() => last().approval?.kind === "action"); const later = last().approval!.id; for (const settle of session.approval.settle.splice(0)) settle(); await again;
    service.decide(1, later, true, 1); expect((await click(first) as any).title).toBe("눌림");
  }, 60_000);

  outside("항목의 경계를 알기 어려운 화면에서도, 그대로면 누르고 바뀐 바로 뒤면 누르지 않는다 (#342)", async () => {
    let site = true;
    for (const [scene, said] of [["product", "구매하기"], ["banner", "구매하기"], ["fares", "10:00 제주행"], ["orders", "주문 A"], ["comments", "나 댓글입니다"], ["posts", "글 A"], ["grid", "10:00 열차"], ["clock", "특가 상품"]] as const) for (const changed of [true, false]) {
      await service.agentOpen(1, `${external}/scene/${scene}`); const { page } = (service as any).sessions.get(1);
      const act = service.agentAct(1, { action: "click", ref: await refAt(page, ".x") }).then((result: any) => result.title, (error: Error) => error.message);
      if (site) { await allow("site"); site = false; }
      await until(() => last().approval?.kind === "action"); expect(last().approval!.summary, scene).toContain(said); expect(last().approval!.summary, scene).not.toContain("홍길동");
      // 시계나 배너처럼 빨리 바뀌는 글은 카드에 밝히고 뺀다.
      if (scene === "banner") await until(() => last().approval?.summary.includes("계속 바뀌는 글: 광고"));
      if (scene === "clock" || scene === "product") expect(last().approval!.summary).toContain("계속 바뀌는 글: ");
      if (!changed) { await approve(); expect(await act, scene).toBe("눌림"); continue; }
      // 카드가 따라오기 전에 허용한 것은 옛 화면의 허용이다.
      const { id } = last().approval!; await page.evaluate(() => (window as any).shift());
      try { service.decide(1, id, true, 1); } catch { /* 카드가 먼저 따라왔다. */ }
      await refuseNew(id); expect(await act, scene).toBeUndefined(); expect(await page.title(), scene).toBe("그대로");
    }
  }, 180_000);

  outside("기다리는 동안 화면이 천천히 바뀌면 카드가 따라가고, 그때 카드에 적힌 것을 누른다 (#342)", async () => {
    let site = true;
    for (const [scene, asks] of [["fares", ["10:00 제주행", "첫째", "둘째", "셋째"]], ["long", ["상품 A", "첫째", "둘째", "셋째"]], ["grid", ["10:00 열차", "첫째", "둘째", "셋째"]], ["deal", ["특가 상품 0", "첫째", "둘째", "셋째"]]] as const) {
      await service.agentOpen(1, `${external}/scene/${scene}`); const { page } = (service as any).sessions.get(1);
      const act = service.agentAct(1, { action: "click", ref: await refAt(page, ".x") }).then((result: any) => result.title, (error: Error) => error.message);
      if (site) { await allow("site"); site = false; }
      await until(() => last().approval?.kind === "action"); expect(last().approval!.summary, scene).toContain(asks[0]); const first = last().approval!.id;
      for (const name of asks.slice(1)) {
        await page.evaluate((value: string) => { document.querySelector(".w")!.textContent = value; }, name);
        await until(() => last().approval?.summary.includes(name)); expect(last().approval!.summary, scene).not.toContain("계속 바뀌는 글");
        // 읽지 못한 내용을 누르지 않게, 바뀐 바로 뒤와 옛 카드의 허용은 받지 않는다.
        for (const id of [last().approval!.id, first]) expect(() => service.decide(1, id, true, 1)).toThrow("다시 눌러 주세요");
        await new Promise((resolve) => setTimeout(resolve, 2_600));
      }
      expect(await approve()).toContain("셋째"); expect(await act, scene).toBe("눌림");
    }
  }, 120_000);

  // 단추를 누르려다 승인을 기다리는 데까지 간다. 결과는 제목이나 오류의 글이다.
  const askOn = async (scene: string, first: boolean, selector = ".x"): Promise<{ page: any; act: Promise<any> }> => {
    await service.agentOpen(1, scene.startsWith("/") ? `${external}${scene}` : `${external}/scene/${scene}`); const { page } = (service as any).sessions.get(1);
    const act = service.agentAct(1, { action: "click", ref: await refAt(page, selector) }).then((result: any) => result.title ?? result.status, (error: Error) => error.message);
    if (first) await allow("site"); await until(() => last().approval?.kind === "action"); return { page, act };
  };
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  // 기다리는 시간이 끝난 것처럼 요청을 먼저 돌려보낸다.
  const giveUp = async (act: Promise<any>): Promise<void> => { for (const settle of (service as any).sessions.get(1).approval.settle.splice(0)) settle(); expect(await act).toBe("waiting_for_user"); };

  outside("기다리는 동안 마우스가 지나가 설명이 사라져도 허용한 것을 누른다 (#342)", async () => {
    let site = true;
    for (const [scene, selector] of [["/hover", "#go"], ["bubble", ".x"], ["slowbubble", ".x"], ["swap", ".x"]]) for (const late of [false, true]) {
      let { page, act } = await askOn(scene, site, selector); site = false;
      await page.mouse.move(600, 500); await sleep(1_500);
      if (late) { await giveUp(act); await approve(); act = service.agentAct(1, { action: "click", ref: await refAt(page, selector) }).then((result: any) => result.title ?? result.status, (error: Error) => error.message); } else await approve();
      // 마우스를 올린 채로 다시 읽으면 설명이 떠 있어 한 번 더 물을 수 있다.
      const asked = await Promise.race([act.then(() => false), until(() => last().approval).then(() => true, () => false)]); if (asked) { expect(late, scene).toBe(true); await approve(); }
      expect(await act, `${scene} ${late}`).toBe("눌림");
    }
  }, 120_000);

  outside("빨리 바뀌는 글도 카드에는 지금 값을 적고, 멈춘 뒤에는 다시 견준다 (#342)", async () => {
    const shown = (page: any): Promise<string> => page.evaluate(() => document.querySelector(".w")!.textContent);
    let { page, act } = await askOn("live", true); expect(last().approval!.summary).toContain("계속 바뀌는 글: 댓글");
    const { id } = last().approval!; await sleep(5_000);
    const now = Number((await shown(page)).split(" ")[1]); const said = Number(/댓글 (\d+)/.exec(last().approval!.summary)![1]); expect(now - said).toBeLessThanOrEqual(2); expect(said).toBeGreaterThan(3); expect(last().approval!.id).toBe(id);
    // 바뀌는 동안 늦게 허용하고, 멈춘 뒤에 다시 부른다.
    await giveUp(act); await approve(); await page.evaluate(() => (window as any).stopLive("댓글 99")); await sleep(500);
    act = service.agentAct(1, { action: "click", ref: await refAt(page, ".x") }).then((result: any) => result.status); await until(() => last().approval?.summary.includes("댓글 99")); await approve(false); expect(await act).toBe("denied");
    // 단추가 화면 밖에 있어도, 멈춘 글을 계속 빼지는 않는다.
    ({ page, act } = await askOn("live", false)); await page.evaluate(() => { document.body.style.paddingBottom = "4000px"; scrollTo(0, 3_000); (window as any).stopLive("댓글 50"); });
    await vi.waitFor(() => { if (last().approval!.summary.includes("계속 바뀌는")) throw new Error("아직"); }, { timeout: 12_000 });
    const old = last().approval!.id; await page.evaluate(() => { document.querySelector(".w")!.textContent = "댓글 77"; }); await sleep(800); await approve(); expect(await refuseNew(old)).toContain("댓글 77"); expect(await act).toBe("denied");
  }, 120_000);

  outside("물은 뒤 바뀐 금액은 다른 글이 또 바뀌어도 카드에 남고, 단추의 이름에 시계가 있어도 누른다 (#342)", async () => {
    let { page, act } = await askOn("order", true);
    await page.evaluate(() => { document.querySelector("#price")!.textContent = "120,000원"; }); await until(() => last().approval?.summary.includes("바뀐 글: 120,000원"));
    await page.evaluate(() => { document.querySelector("#ago")!.textContent = "4분 전"; }); await until(() => last().approval?.summary.includes("4분 전")); expect(last().approval!.summary).toContain("120,000원");
    await approve(); expect(await act).toBe("눌림");
    ({ act } = await askOn("timer", false)); await sleep(2_500); await approve(); expect(await act).toBe("눌림");
    // 몇 초마다 바뀌는 배너가 있어도, 바뀐 카드를 다시 보여 줄 뿐 허용이 버려지지 않는다.
    for (let round = 0; round < 4; round += 1) {
      ({ act } = await askOn("slowbanner", false)); await sleep(700 * round); let taps = 0; const done = act.then(() => true);
      while (!await Promise.race([done, sleep(150).then(() => false)])) if (last().approval) { await approve(); taps += 1; }
      expect(await act).toBe("눌림"); expect(taps).toBeLessThan(4);
    }
  }, 120_000);

  outside("마우스를 올려야 나타나는 위험한 단추는 마우스가 떠나도 카드에 남고, 허용하면 누른다 (#342)", async () => {
    let site = true;
    for (const [scene, risk, item] of [["quick", "구매", "운동화 A"], ["quicklink", "구매", "운동화 A"], ["hovername", "삭제", "글 가"], ["rowhover", "삭제", "글 가"], ["rowgone", "삭제", "글 가"]]) for (const over of [false, true]) {
      if (over) await sleep(100);
      const { page, act } = await askOn(scene, site); site = false; expect(last().approval!.summary, scene).toContain(risk);
      // 휴대폰에서는 화면을 굴리기만 해도 마우스가 옮겨진다. 다시 와서 멈춰 있기도 한다.
      await page.mouse.move(600, 500); await sleep(1_400); if (over) { await page.mouse.move(60, 20); await sleep(1_400); }
      expect(last().approval!.summary, scene).toContain(risk); expect(last().approval!.summary, scene).toContain(item);
      let taps = 0; const done = act.then(() => true); while (!await Promise.race([done, sleep(150).then(() => false)])) if (last().approval) { await approve(); taps += 1; }
      expect(await act, `${scene} ${over}`).toBe("눌림"); expect(taps, scene).toBeLessThan(3);
    }
  }, 120_000);

  outside("마우스가 떠나면 사라지거나 처음으로 돌아가는 단추도 이어서 누른다 (#342)", async () => {
    const click = async (page: any, selector: string): Promise<any> => service.agentAct(1, { action: "click", ref: await refAt(page, selector) }).then((result: any) => result.title ?? result.status, (error: Error) => error.message);
    await service.agentOpen(1, `${external}/scene/hovermenu`); let { page } = (service as any).sessions.get(1);
    const more = click(page, "#more"); await allow("site"); await more;
    // 답이 늦어 요청이 먼저 돌아갔다.
    const act = click(page, ".x"); await until(() => last().approval?.kind === "action"); await giveUp(act); await approve(); expect(await click(page, ".x")).toBe("눌림");
    await service.agentOpen(1, `${external}/scene/twostep`); ({ page } = (service as any).sessions.get(1));
    for (const title of ["그대로", "눌림"]) { const step = click(page, "#two"); expect(await approve()).toContain(title === "눌림" ? "정말 삭제" : "삭제"); expect(await step).toBe(title); }
    await service.agentOpen(1, `${external}/scene/photos`); ({ page } = (service as any).sessions.get(1)); await page.mouse.move(100, 100);
    for (const title of ["사진2", "사진3", "사진4"]) expect(await click(page, "#next")).toBe(title);
  }, 60_000);

  outside("마우스를 올리면 글이 바뀌는 단추도 묻고, 카드에 없는 위험한 말이나 보이지 않던 상품이면 다시 묻는다 (#342)", async () => {
    let site = true;
    for (const scene of ["arrow", "picture"]) { const { act } = await askOn(scene, site); site = false; expect(last().approval!.summary, scene).toContain("구매"); await approve(); expect(await act, scene).toBe("눌림"); }
    let { page, act } = await askOn("late", false); await giveUp(act); const old = last().approval!.id; await page.mouse.move(600, 500); await page.evaluate(() => { (window as any).tip = "바로 구매"; });
    act = service.agentAct(1, { action: "click", ref: await refAt(page, ".x") }).then((result: any) => result.title); await until(() => last().approval && last().approval!.id !== old && last().approval!.summary.includes("구매"));
    await page.mouse.move(600, 500); await sleep(1_400); expect(await approve()).toContain("구매"); expect(await act).toBe("눌림");
    for (const scene of ["slides", "fades", "images", "stacked"]) {
      ({ page, act } = await askOn(scene, false)); expect(last().approval!.summary, scene).toContain("운동화 10,000원"); expect(last().approval!.summary, scene).not.toContain("노트북"); const { id } = last().approval!;
      await page.evaluate(() => { for (const item of document.querySelectorAll("section, img")) item.classList.toggle("on"); }); try { service.decide(1, id, true, 1); } catch { /* 카드가 먼저 따라왔다. */ }
      expect(await refuseNew(id), scene).toContain("노트북 2,000,000원"); expect(await act, scene).toBe("denied");
    }
  }, 60_000);

  outside("마우스가 올라가 있어 위험한 이름이 보이지 않아도, 거절하거나 허용해 쓴 뒤에는 다시 묻는다 (#342)", async () => {
    let site = true;
    for (const scene of ["arrow", "cssarrow", "slowarrow"]) {
      const { page, act } = await askOn(scene, site); site = false; // 카드가 뜬 것을 본 뒤에 답한다.
      const again = async (yes: boolean, press = false): Promise<any> => {
        const asked = service.agentAct(1, press ? { action: "press", key: "Enter" } : { action: "click", ref: await refAt(page, ".x") }).then((result: any) => result.title ?? result.status, (error: Error) => error.message);
        await until(() => last().approval?.kind === "action"); expect(last().approval!.summary, scene).toContain("구매"); await approve(yes); return asked;
      };
      // 답하지 않은 채 돌아간 요청, 거절한 요청, 허용해 한 번 누른 요청을 차례로 다시 부른다.
      await giveUp(act); expect(await again(false), scene).toBe("denied"); expect(await page.title(), scene).toBe("그대로");
      expect(await again(true), scene).toBe("눌림");
      for (const press of [false, true]) { await page.evaluate(() => { document.title = "그대로"; }); await service.agentRead(1, false); expect(await again(false, press), scene).toBe("denied"); expect(await page.title(), scene).toBe("그대로"); }
    }
    // 마우스가 제출 단추 위에 있을 때 글 칸에서 누르는 Enter도 그 단추를 누른다.
    { const { page, act } = await askOn("form", false); await approve(false); await act; await page.evaluate(() => { document.querySelector<HTMLButtonElement>(".x")!.type = "submit"; }); await page.focus("#memo"); await service.agentRead(1, false);
      const enter = service.agentAct(1, { action: "press", key: "Enter" }); await until(() => last().approval?.kind === "action"); expect(await approve(false)).toContain("구매"); expect(await enter).toMatchObject({ status: "denied" }); expect(await page.title()).toBe("그대로"); }
    // 올리면 이름이 나오는 아이콘은 무엇인지 알 수 있으므로 묻지 않는다.
    await service.agentOpen(1, `${external}/scene/named`); const { page } = (service as any).sessions.get(1); expect((await service.agentAct(1, { action: "click", ref: await refAt(page, ".x") })).title).toBe("눌림");
  }, 60_000);

  outside("화면을 옮겨 단추가 마우스 밑으로 들어오거나, 올렸을 때의 글이 달라져도 묻는다 (#342)", async () => {
    await service.agentOpen(1, `${external}/scene/goods`); let { page } = (service as any).sessions.get(1); await page.mouse.move(60, 300); let site = true;
    for (const n of [1, 2, 3, 4]) {
      const act = service.agentAct(1, { action: "click", ref: await refAt(page, `#go${n}`) }).then((result: any) => result.title ?? result.status); if (site) await allow("site"); site = false;
      await until(() => last().approval?.kind === "action"); expect(await approve(false)).toMatch(new RegExp(`구매.*상품 ${n}`)); expect(await act).toBe("denied");
    }
    let act: Promise<any>; ({ page, act } = await askOn("priced", false)); await approve(false); expect(await act).toBe("denied");
    await service.agentRead(1, false); await service.agentAct(1, { action: "select", ref: await refAt(page, "#size"), text: "92,000원" });
    act = service.agentAct(1, { action: "click", ref: await refAt(page, ".x") }).then((result: any) => result.title ?? result.status); await until(() => last().approval?.kind === "action"); expect(await approve(false)).toMatch(/구매.*92,000원/); expect(await act).toBe("denied");
  }, 60_000);

  outside("숫자를 모두 그려 두고 하나만 보이는 시계 옆에서도 한 번 허용하면 누른다 (#342)", async () => {
    let site = true;
    for (const wait of [300, 1_200, 3_100]) {
      const { act } = await askOn("flip", site); site = false; await sleep(wait); const { id, summary } = last().approval!; expect(summary).toContain("계속 바뀌는 글"); service.decide(1, id, true, 1); expect(await act, String(wait)).toBe("눌림");
    }
  }, 60_000);

  outside("견준 뒤 마우스를 올리는 사이에 목록이 밀려도 다른 항목을 누르지 않는다 (#342)", async () => {
    let site = true;
    for (const scene of ["fares", "posts", "quick"]) {
      const { page, act } = await askOn(scene, site); site = false; const move = page.mouse.move;
      page.mouse.move = async (...args: unknown[]) => { page.mouse.move = move; await move(...args); await page.evaluate(() => (window as any).shift()); };
      const old = last().approval!.id; await approve(); await refuseNew(old); expect(await act, scene).toBe("denied"); expect(await page.title(), scene).toBe("그대로");
    }
  }, 60_000);

  outside("줄이 계속 늘어나는 대화나 단추 안에서 바뀌는 이름이 있어도 허용하면 누른다 (#342)", async () => {
    let site = true;
    for (const scene of ["chat", "sold"]) for (const wait of [300, 2_300, 4_700]) {
      const { act } = await askOn(scene, site); site = false; expect(last().approval!.summary, scene).toContain("계속 바뀌는 글: "); await sleep(wait);
      await approve(); expect(await act, scene).toBe("눌림");
    }
  }, 60_000);

  outside("요청 하나가 답을 기다리는 시간은 다시 물어도 늘지 않는다 (#342)", async () => {
    const { page, act } = await askOn("deal", true); const session = (service as any).sessions.get(1); const { id } = last().approval!;
    expect(session.askUntil - Date.now()).toBeLessThan(35_000); session.askUntil = 0;
    await page.evaluate(() => { document.querySelector(".w")!.textContent = "특가 상품 1"; }); try { service.decide(1, id, true, 1); } catch { await approve(); }
    // 새 카드는 남기고 바로 답한다. 허용한 뒤 다시 부르면 누른다.
    expect(await act).toMatch(/waiting_for_user|눌림/); if (await page.title() === "그대로") { await approve(); expect((await service.agentAct(1, { action: "click", ref: await refAt(page, ".x") }) as any).title).toBe("눌림"); }
  }, 60_000);

  it("읽는 데 오래 걸려 드물게 본 화면에서도 시계를 알아본다 (#342)", () => {
    vi.useFakeTimers();
    try {
      const at = (text: string): any => ({ id: "1", names: ["구매"], nameless: false, around: { "/1/1": text, "/2/1": "운동화" }, at: "/3", label: "구매" }); const watch = new PressWatch(at("0"));
      for (let n = 1; n <= 6; n += 1) { vi.advanceTimersByTime(6_600); watch.see(at(String(n))); } expect([...watch.target().moving]).toEqual(["/1/1"]);
      for (let n = 0; n < 4; n += 1) watch.miss(); expect(watch.target().moving.size).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  outside("둘레의 글이 몇 초에 한 번 바뀌어도 허용이 버려지지 않는다 (#342)", async () => {
    let site = true;
    for (const wait of [2_000, 5_600]) {
      await service.agentOpen(1, `${external}/scene/news`); const { page } = (service as any).sessions.get(1);
      const act = service.agentAct(1, { action: "click", ref: await refAt(page, ".x") }).then((result: any) => result.title, (error: Error) => error.message);
      if (site) { await allow("site"); site = false; }
      await until(() => last().approval?.kind === "action"); await new Promise((resolve) => setTimeout(resolve, wait));
      await page.evaluate(() => (window as any).stopNews()); await new Promise((resolve) => setTimeout(resolve, 1_300));
      await approve(); expect(await act, String(wait)).toBe("눌림");
    }
  }, 60_000);

  outside("들여쓰기가 많은 화면에서도 둘레는 가까운 글까지만 본다 (#342)", async () => {
    await service.agentOpen(1, `${external}/scene/indent`); const { page } = (service as any).sessions.get(1);
    const act = service.agentAct(1, { action: "click", ref: await refAt(page, ".x") }); await allow("site");
    await until(() => last().approval?.kind === "action"); const { target } = (service as any).sessions.get(1).approval;
    expect(Object.values(target.info.around)).toContain("항목 0"); expect(Object.values(target.info.around)).not.toContain("항목 300");
    await approve(); expect((await act).title).toBe("눌림");
  }, 60_000);

  outside("늦게 받은 허용은 물었던 단추와 그때의 화면에만 쓴다 (#342)", async () => {
    let site = true;
    // 요청이 먼저 돌아간 뒤에 허용하고, 사이에 다른 일을 한 다음 다시 부른다.
    const late = async (scene: string, between: (page: any) => Promise<unknown>, again: string): Promise<string> => {
      await service.agentOpen(1, `${external}/scene/${scene}`); const session = (service as any).sessions.get(1); const { page } = session; const click = async (selector: string) => service.agentAct(1, { action: "click", ref: await refAt(page, selector) });
      const act = click(".x"); if (site) { await allow("site"); site = false; } await until(() => last().approval?.kind === "action"); const { id } = last().approval!;
      for (const settle of session.approval.settle.splice(0)) settle(); expect(await act).toMatchObject({ status: "waiting_for_user" });
      await between(page); service.decide(1, id, true, 1);
      const retry = click(again).then((result: any) => result.title ?? result.status); const asked = until(() => last().approval && last().approval!.id !== id).then(() => "새로 물음", () => "");
      const result = await Promise.race([retry, asked]); if (result === "새로 물음") { await allow("action", false); await retry; expect(await page.title(), scene).toBe("그대로"); } return result;
    };
    const nothing = async (): Promise<void> => undefined;
    expect(await late("fares", nothing, ".flight:nth-of-type(2) .x")).toBe("새로 물음");
    expect(await late("posts", nothing, ".post:nth-of-type(2) .x")).toBe("새로 물음");
    expect(await late("marks", nothing, ".x:last-child")).toBe("새로 물음");
    expect(await late("fares", (page) => page.evaluate(() => (window as any).shift()), ".x")).toBe("새로 물음");
    expect(await late("pay", async (page) => service.agentAct(1, { action: "type", ref: await refAt(page, "#sum"), text: "9000000" }), ".x")).toBe("새로 물음");
    expect(await late("pay", nothing, ".x")).toBe("눌림");
    // 답하지 않은 카드가 다른 요청의 카드로 바뀐 바로 뒤에도 허용을 받지 않는다.
    await service.agentOpen(1, `${external}/scene/fares`); const session = (service as any).sessions.get(1);
    const one = service.agentAct(1, { action: "click", ref: await refAt(session.page, ".x") }); await until(() => last().approval?.kind === "action"); const old = last().approval!.id;
    for (const settle of session.approval.settle.splice(0)) settle(); await one;
    const two = service.agentAct(1, { action: "click", ref: await refAt(session.page, ".flight:nth-of-type(2) .x") }); await until(() => last().approval && last().approval!.id !== old);
    for (const id of [last().approval!.id, old]) expect(() => service.decide(1, id, true, 1)).toThrow("다시 눌러 주세요");
    expect(await approve()).toContain("11:00 제주행"); expect((await two).title).toBe("눌림");
    // 다른 채팅이 금액을 바꿨으면 화면을 다시 읽어야 한다.
    await service.agentOpen(1, `${external}/scene/pay`); const { page } = (service as any).sessions.get(1); await service.agentAct(1, { action: "press", key: "Tab" });
    const read = service.agentRead(3, false); await until(() => last().approval).then(() => service.decide(3, last().approval!.id, true, 1), () => undefined); await read;
    const typing = service.agentAct(3, { action: "type", ref: await refAt(page, "#sum"), text: "7000000" }); await until(() => last().approval).then(() => service.decide(3, last().approval!.id, true, 1), () => undefined); await typing;
    await expect(service.agentAct(1, { action: "click", ref: await refAt(page, ".x") })).rejects.toThrow("다시 읽고");
  }, 120_000);

  outside("마우스를 올리면 바뀌는 행도 한 번 허용하면 누르고, 웹 컴포넌트의 단추도 이름대로 다룬다 (#342)", async () => {
    await service.agentOpen(1, `${external}/hover`); let { page } = (service as any).sessions.get(1);
    const act = service.agentAct(1, { action: "click", ref: await refAt(page, "#go") }); await allow("site"); expect(await allow("action")).toContain("항목 가"); expect((await act as any).title).toBe("눌림");
    await service.agentOpen(1, `${external}/parts`); ({ page } = (service as any).sessions.get(1));
    for (const index of [0, 1]) expect((await service.agentAct(1, { action: "click", ref: await refAt(page, `#b${index}`, true) }) as any).title).toBe(`눌림${index}`);
    const risky = service.agentAct(1, { action: "click", ref: await refAt(page, "#b2", true) }); expect(await allow("action", false)).toContain("글 삭제"); expect(await risky).toMatchObject({ status: "denied" });
  }, 60_000);

  outside("이름 없는 단추와 이름표만 위험한 단추는 묻고, 탭 이름 때문에는 묻지 않는다 (#342)", async () => {
    const opened = await service.agentOpen(1, `${external}/icons`); const content = String(opened.content); const { page } = (service as any).sessions.get(1); const click = (id: string) => service.agentAct(1, { action: "click", ref: id });
    const first = click(ref(content, "다음 쪽")); await until(() => last().approval?.kind === "site"); service.decide(1, last().approval!.id, true, 1); expect((await first).title).toBe("넘김");
    expect((await click(ref(content, "검색어"))).title).toBe("검색칸");
    const { handle, frame } = await page.locator("#bin").resolve(2_000); const { node } = await handle.session.send("DOM.describeNode", { objectId: handle.objectId });
    for (const [id, said] of [[page.refOf(frame, node.backendNodeId), "이름 없는 항목 여름 여행 사진"], [ref(content, "Share"), "Shared with 3"]]) {
      await service.agentRead(1, false); const act = click(id); await until(() => last().approval?.kind === "action"); expect(last().approval!.summary).toContain(said);
      service.decide(1, last().approval!.id, false, 1); expect(await act).toMatchObject({ status: "denied" });
    }
    expect(await page.title()).toBe("검색칸");
  }, 60_000);

  outside("메뉴에서 고른 항목과 여러 줄 칸의 보내기도 Enter를 누르기 전에 묻는다 (#342)", async () => {
    await service.agentOpen(1, `${external}/menu`); const { page } = (service as any).sessions.get(1); const press = async (selector: string, key: string) => { await page.focus(selector); await service.agentRead(1, false); return service.agentAct(1, { action: "press", key }); };
    const find = press("#find", "Enter"); await until(() => last().approval?.kind === "site"); service.decide(1, last().approval!.id, true, 1); expect((await find).title).toBe("찾음");
    for (const [selector, key, said] of [["#menu", "Enter", "프로젝트 삭제"], ["#menu", "Space", "프로젝트 삭제"], ["#plain", "Enter", "옵션"], ["#palette", "Enter", "저장소 삭제"], ["#chat", "Enter", "보내기"]]) {
      const act = press(selector, key); await until(() => last().approval?.kind === "action"); expect(last().approval!.summary).toContain(said);
      service.decide(1, last().approval!.id, false, 1); expect(await act).toMatchObject({ status: "denied" });
    }
    // 묻는 동안 고른 항목이 바뀌면 누르지 않는다.
    const act = press("#menu", "Enter").catch((error: Error) => error.message); await until(() => last().approval?.kind === "action"); await page.evaluate(() => document.querySelector("#menu")!.setAttribute("aria-activedescendant", "m0"));
    service.decide(1, last().approval!.id, true, 1); expect(await act).toContain("바뀌"); expect(await page.title()).toBe("찾음");
  }, 60_000);

  outside("키도 실제로 눌리는 단추의 이름으로 승인을 받고, 안쪽 틀까지 따라간다 (#342)", async () => {
    await service.agentOpen(1, `${external}/keys`); const { page } = (service as any).sessions.get(1); const press = (key: string) => service.agentAct(1, { action: "press", key });
    const allow = async (): Promise<void> => { await until(() => last().approval?.kind === "site"); service.decide(1, last().approval!.id, true, 1); };
    await page.focus("#word"); const search = press("Enter"); await allow(); expect((await search).title).toBe("조회됨");
    for (const [selector, key] of [["#drop", "Enter"], ["#drop", "Space"]]) {
      await page.focus(selector); await service.agentRead(1, false); const act = press(key);
      await until(() => last().approval?.kind === "action"); expect(last().approval!.summary).toContain("삭제"); service.decide(1, last().approval!.id, false, 1); expect(await act).toMatchObject({ status: "denied" });
    }
    await vi.waitFor(async () => expect(page.frames()).toHaveLength(2)); const inner = page.frames().find((frame: any) => frame !== page.mainFrame());
    await vi.waitFor(async () => { await page.wake(); await page.focus("iframe"); await inner.evaluate(() => document.querySelector("button")!.focus()); const at = await page.focused(); expect(await at?.evaluate((el: Element) => el.textContent)).toBe("댓글 삭제"); }, { timeout: 8_000 });
    await service.agentRead(1, false); const act = press("Enter"); await until(() => last().approval?.kind === "action"); expect(last().approval!.summary).toContain("댓글 삭제");
    service.decide(1, last().approval!.id, false, 1); await act; expect(await page.title()).toBe("조회됨");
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

  outside("외부 사이트는 처음에 허용을 받고, 위험한 단추는 매번 승인을 받는다", async () => {
    const opened = await service.agentOpen(1, external);
    const search = service.agentAct(1, { action: "click", ref: ref(opened.content, "검색") });
    await until(() => last().approval?.kind === "site");
    service.decide(1, last().approval!.id, true, 1);
    expect((await search).title).toBe("검색됨");

    const denied = service.agentAct(1, { action: "click", ref: ref(opened.content, "삭제") });
    await until(() => last().approval?.kind === "action");
    service.decide(1, last().approval!.id, false, 1);
    expect(await denied).toMatchObject({ status: "denied" });

    const allowed = service.agentAct(1, { action: "click", ref: ref(opened.content, "삭제") });
    await until(() => last().approval?.kind === "action");
    service.decide(1, last().approval!.id, true, 1);
    expect((await allowed).title).toBe("삭제됨");
    await expect(service.agentAct(1, { action: "type", ref: ref(opened.content, "비밀번호"), text: "x" })).rejects.toThrow("직접 입력");
  }, 30_000);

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

  outside("승인을 기다리는 사이 사용자가 값을 고치면 실행하지 않고 다시 묻는다 (#308)", async () => {
    await service.open(1, external, 1);
    const session = (service as any).sessions.get(1);
    session.lastUserInputAt = 0;
    await service.view(1, { width: 800, height: 600, scale: 1 });
    session.allowedSites.add("1 0.0.0.0");
    const attempt = async (input: Parameters<typeof service.input>[1]): Promise<unknown> => {
      session.lastUserInputAt = 0;
      const remove = ref((await service.agentRead(1, false)).content, "삭제");
      const acting = service.agentAct(1, { action: "click", ref: remove }).catch((error: Error) => error.message);
      await until(() => last().approval?.kind === "action");
      service.view(1, { width: 800, height: 600, scale: 1 });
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
    session.allowedSites.add("1 0.0.0.0");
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
    // 같은 주소를 다시 열어도 읽은 화면이 아니다.
    await other.goto(external);
    await expect(service.agentAct(1, { action: "press", key: "Tab" })).rejects.toThrow("다시 읽고 시도해 주세요");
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
    session.allowedSites.add("1 0.0.0.0");
    await session.page.focus("[name=pw]");
    service.input(1, { kind: "text", text: "x" });
    await until(() => session.loginUntil > Date.now());
    expect(await service.open(1, external, 1)).toMatchObject({ signedIn: true });
    expect([...session.allowedSites]).toEqual([]);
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
    const read = await service.agentAct(1, { action: "set_device", device: "fit" });
    expect(read.image).toBeTruthy();
    expect(await page.evaluate(() => window.innerWidth)).toBe(700);
    await expect(service.command(1, "device", undefined, "watch")).rejects.toThrow("화면 크기");
    await expect(service.command(1, "device", undefined, "toString")).rejects.toThrow("화면 크기");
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
    expect(database.prepare("SELECT encrypted_value AS v FROM credential_vault_entries").all().map((row: any) => String(row.v)).join()).not.toContain("abc");
    expect((await service.agentOpen(1, `${local}/who`)).content).toContain("session=abc");
    expect((await service.agentOpen(2, `${local}/who`)).content).toContain("없음");
    await service.clear(1, 1);
    expect(fs.existsSync(path.join(root, "browser-profiles", "project-1"))).toBe(false);
    expect(database.prepare("SELECT 1 FROM credential_vault_entries WHERE owner_id = '1'").get()).toBeUndefined();
    expect((await service.agentOpen(1, `${local}/who`)).content).toContain("없음");
  }, 40_000);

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
    const { allowedSites } = (service as any).sessions.get(1);
    const sync = (extra: object, cookies: object[] = [{ ...cookie, value: "NEXT" }]): Promise<void> => service.importLogin(1, { kind: "site", site: "0.0.0.0", cookies, sender: "one", ...extra });
    await sync({ renewed: true }, [cookie]);
    for (const [kept, change] of [
      [true, () => sync({ renewed: true })], [false, () => sync({ renewed: false })], [false, () => sync({})], [true, () => sync({ renewed: true })],
      [false, () => sync({ renewed: true, sender: "two" })], [false, () => sync({ renewed: true, sender: "two" }, [cookie, { ...cookie, name: "new" }])], [false, () => sync({ renewed: true, sender: "two" }, [])],
    ] as Array<[boolean, () => Promise<void>]>) {
      allowedSites.add("3 0.0.0.0"); await change(); expect([...allowedSites]).toEqual(kept ? ["3 0.0.0.0"] : []); allowedSites.clear();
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
    session.allowedSites.add("1 amazonaws.com");
    await service.importLogin(1, { kind: "site", site: "amazonaws.com", cookies: [item("console.amazonaws.com")] });
    expect([...session.allowedSites]).toEqual([]); expect(Object.keys(session.sites.imported)).toEqual(["amazonaws.com"]);
  }, 40_000);

  it("예전 로그인을 치운 뒤 브라우저를 강제로 끝냈으면 다시 켤 때도 치워 되살아나지 않는다 (#290)", async () => {
    await service.clear(1, 1);
    const { vault } = (service as any).dependencies; const folder = path.join(root, "browser-profiles", "project-1"); fs.mkdirSync(folder, { recursive: true });
    const cookieCredential = vault.put("project", "1", "browser", "session-cookies", JSON.stringify([{ name: "s", value: "v", domain: "a.github.io", path: "/", expires: -1, secure: false, httpOnly: false, sameSite: "Lax" }]));
    fs.writeFileSync(path.join(folder, "wam-sites.json"), JSON.stringify({ signedIn: [], cookieCredential, imported: { "github.io": { at: "2026-12-28" } } }));
    const left = async (): Promise<string[]> => (await (service as any).sessions.get(1).context.cookies()).map((cookie: { domain: string }) => cookie.domain);
    const saved = (): any => JSON.parse(fs.readFileSync(path.join(folder, "wam-sites.json"), "utf8"));
    await service.open(1, local, 1); expect(await left()).toEqual([]);
    // 지운 것이 저장되지 않은 채 꺼지면 보관함의 옛 로그인이 다시 들어온다. 그래도 치우고, 그사이 새로 한 로그인은 남긴다.
    const session = (service as any).sessions.get(1); const fresh = { name: "s", value: "새 로그인", domain: "a.github.io", path: "/", expires: Date.now() / 1_000 + 3_600 };
    expect(saved()).not.toHaveProperty("legacy"); expect(saved().removed).toHaveLength(1); expect(JSON.stringify(saved().removed)).not.toContain("github");
    (service as any).saveCookies = async () => { throw new Error("저장 실패"); };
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
    session.allowedSites.add("3 0.0.0.0"); expect(await service.agentRead(3, false)).toMatchObject({ status: "dialog", dialog: { message: "/alert9" } });
    await expect(service.agentAct(3, { action: "accept_dialog" })).rejects.toThrow("사용자가 직접 답해야"); expect(session.dialog).not.toBeNull();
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
    const click = async (): Promise<{ done: Promise<any> }> => { const { content } = await service.agentRead(1, false); const done = service.agentAct(1, { action: "click", ref: ref(content, "삭제") }); done.catch(() => undefined); return { done }; };
    const allow = async (kind: string): Promise<void> => { await until(() => last().approval?.kind === kind); service.decide(1, last().approval!.id, true, 1); };
    let { done } = await click(); await allow("site"); await until(() => last().approval?.kind === "action");
    await page.evaluate(() => new Promise((resolve) => { const frame = document.querySelector("iframe")!; frame.onload = resolve; frame.src = "/who"; }));
    await allow("action"); await expect(done).rejects.toThrow("바뀌었"); expect(await page.title()).toBe("시험");
    ({ done } = await click()); await until(() => last().approval?.kind === "action");
    await page.evaluate(() => document.querySelector("iframe")!.remove());
    await allow("action"); await expect(done).rejects.toThrow("바뀌었"); expect(await page.title()).toBe("시험");
    ({ done } = await click()); await allow("action"); await done; expect(await page.title()).toBe("삭제됨");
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
      const removing = service.agentAct(1, { action: "click", ref: ref(opened.content, "삭제") });
      removing.catch(() => undefined);
      await until(() => last().approval?.kind === "action");
      const { page } = (service as any).sessions.get(1);
      await page.locator("[name=id]").pressSequentially("x");
      service.decide(1, last().approval!.id, true, 1);
      await expect(removing).rejects.toThrow("바뀌었");
      expect(await page.title()).toBe("시험");
      // 다시 읽고 손대지 않았으면 그대로 실행한다.
      const again = service.agentAct(1, { action: "click", ref: ref((await service.agentRead(1, false)).content, "삭제") });
      await until(() => last().approval?.kind === "action");
      service.decide(1, last().approval!.id, true, 1);
      await again;
      expect(await page.title()).toBe("삭제됨");
      // 답을 늦게 해 요청이 끝난 뒤에 승인했어도, 그사이 직접 고쳤으면 다시 읽더라도 앞선 승인을 쓰지 않는다.
      const click = async (): Promise<Promise<any>> => { const { content } = await service.agentRead(1, false); return service.agentAct(1, { action: "click", ref: ref(content, "삭제") }); };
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

  it("서버가 갑자기 꺼져 남은 크롬은 서버가 다시 켜질 때와 기록을 지울 때 닫는다 (#318)", async () => {
    await service.open(1, `${local}/login`, 1);
    const left = (service as any).sessions.get(1); const closed = vi.fn(); left.context.on("close", closed);
    if (left.launched.limited) return;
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
});
