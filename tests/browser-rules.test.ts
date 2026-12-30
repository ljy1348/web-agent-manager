import { describe, expect, it } from "vitest";
import { addressOrSearch, fieldKind, findBrowserExecutable, isLocalPage, isOwnPage, isInternalPage, leadsToBlockedPage, maskSnapshot, readPayment, normalizeBrowserUrl, paymentWords, siteOf } from "../src/server/services/browser-rules";
import { parseBrowserInput } from "../src/shared/browser";

const OWN = ["https://wam.example.com", "http://127.0.0.1:14003", "http://192.168.0.5:14003"];

describe("WAM 브라우저 규칙 (#288, #289)", () => {
  it("주소를 정리하고 파일·내부 주소와 WAM 자신은 막는다", () => {
    expect(normalizeBrowserUrl("localhost:3000/a", OWN)).toBe("http://localhost:3000/a");
    expect(normalizeBrowserUrl("example.com", OWN)).toBe("https://example.com/");
    for (const url of ["file:///etc/passwd", "chrome://settings", "javascript:alert(1)", "data:text/html,x", "", "https://wam.example.com/x", "localhost:14003", "http://[::1]:14003", "http://192.168.0.5:14003"]) expect(() => normalizeBrowserUrl(url, OWN), url).toThrow();
    expect(isOwnPage("http://localhost:3000", OWN)).toBe(false);
    // 같은 곳을 가리키는 다른 표기와 클라우드 내부 주소(#303)
    for (const url of ["http://localhost.:14003", "http://[::ffff:127.0.0.1]:14003", "http://[::]:14003", "http://0.0.0.0:14003", "https://wam.example.com./", "http://169.254.169.254/latest/meta-data/", "http://[::ffff:169.254.169.254]/", "http://metadata.google.internal/", "http://100.100.100.200/", "http://192.0.0.192/", "http://168.63.129.16/", "http://[fd20:ce::254]/", "http://metadata.goog/"]) expect(() => normalizeBrowserUrl(url, OWN), url).toThrow();
    expect(normalizeBrowserUrl("http://192.168.0.10:8081/dashboard", OWN)).toBe("http://192.168.0.10:8081/dashboard");
  });

  it("같은 로그인을 쓰는 주소를 한 사이트로 본다", () => {
    expect(siteOf("https://mail.example.com/x")).toBe("example.com");
    expect(siteOf("https://shop.example.co.kr")).toBe("example.co.kr");
    expect(siteOf("http://192.168.0.7:80")).toBe("192.168.0.7");
    expect(isLocalPage("http://127.0.0.1:3000")).toBe(true);
    expect(isLocalPage("http://localhost.evil.com")).toBe(false);
  });

  it("돈이 나가는 단추만 알아보고 금액을 읽는다 (#346)", () => {
    for (const label of ["결제하기", "바로 구매", "주문하기", "12,000원 송금", "네이버페이", "Place order", "Buy now", "Pay $12", "Submit your order", "Submit payment", "Make a payment", "Confirm payment", "세금 납부", "提交订单", "今すぐ購入", "お支払い", "立即支付"]) expect(paymentWords([label]).length, label).toBeGreaterThan(0);
    for (const label of ["검색", "로그인", "댓글 삭제", "게시", "보내기", "주문 내역", "주문서 보기", "주문자 이름", "주문/배송조회", "2026 노트북 구매 가이드", "고속충전 보조배터리", "구매 후기", "결제 수단", "고속 충전기", "홈페이지", "아이체험", "Delete repository", "Send", "Payment", "Purchase history", "注文履歴"]) expect(paymentWords([label]), label).toEqual([]);
    const read = (...parts: string[]) => readPayment(parts.map((text) => ({ text: text.replace("(숨음)", ""), shown: !text.startsWith("(숨음)") })));
    const compared = (text: string): string => read(text).compared; const card = (text: string): string => read(text).card;
    // 모르는 표기의 금액도 바뀐 것을 알아야 한다. 저절로 바뀌는 시간과 사람 수는 보지 않는다.
    for (const [before, after] of [["1만 2,000원", "9만 2,000원"], ["3억 5천만원", "9억 5천만원"], ["SGD 12", "SGD 92"], ["12 €", "92 €"], ["12,000 분할결제", "92,000 분할결제"], ["12,000일시불", "92,000일시불"], ["120 초특가", "920 초특가"], ["수량 1개", "수량 9개"], ["수량 \u20601", "수량 \u20609"], ["월 9,900원 연 99,000원 합계 9,900원", "월 9,900원 연 99,000원 합계 99,000원"]]) expect(compared(before), before).not.toEqual(compared(after));
    for (const text of ["남은 시간 600초", "03:12", "02 : 13 : 45", "2h 13m 45s", "2시간 13분 45초", "1,234명이 보는 중", "5분 전", "3개 남음", "120 people viewing", "45.2s"]) expect(compared(`합계 12,000원 ${text} 동의`), text).toBe(compared(`합계 12,000원 ${text.replace(/\d/g, "7")} 동의`));
    // 약관이 길어 금액이 멀리 있어도 카드에 적는다.
    const terms = "약관에 동의합니다. ".repeat(20);
    expect(card(`총 결제금액 12,000원 ${terms}`)).toMatch(/^총 결제금액 12,000원 … .*동의합니다\.$/);
    expect(card("운동화 SGD 89.00 무료 배송")).toBe("운동화 SGD 89.00 무료 배송");
    // 어느 것이 합계인지 고르지 않고 단추에 가까운 금액을 이름과 함께 모두 적는다.
    expect(card(`상품 합계 50,000원 할인 -7,000원 총 주문금액 43,000원 적립 합계 430원 ${terms}`)).toMatch(/^상품 합계 50,000원 · 할인 -7,000원 · 총 주문금액 43,000원 · 적립 합계 430원 … /);
    expect(card(`Total $120.00 Free returns for 30 days ${terms}`)).toMatch(/^Total \$120\.00 … /);
    // 시계 뒤에 단위처럼 보이는 글자가 와도 시계다.
    for (const word of ["개인정보 동의", "장소", "인원", "매수", "권종", "장바구니", "원산지", "만 14세 이상"]) expect(compared(`합계 12,000원 남은 결제 시간 04:32 ${word}`), word).toBe(compared(`합계 12,000원 남은 결제 시간 04:31 ${word}`));
    // 카드에 적은 금액보다 먼 숫자가 바뀐 것은 보지 않고, 카드에 적은 금액은 글이 아무리 길어도 본다.
    const list = (first: string): string => `특가 ${first} A 1,000원 B 2,000원 C 3,000원 합계 6,000원 ${terms.repeat(20)}`;
    expect(compared(list("9,000원"))).toBe(compared(list("8,000원"))); expect(compared(list("9,000원"))).not.toBe(compared(list("9,000원").replace("6,000", "66,000")));
    // 가려져 있던 글이 나타나도 같고, 카드에는 보이는 글만 적는다.
    expect(read("합계 12,000원 ", "(숨음)쿠폰 3,000원 ", "동의합니다").compared).toBe(read("합계 12,000원 ", "쿠폰 3,000원 ", "동의합니다").compared);
    expect(read("합계 12,000원 ", "(숨음)쿠폰 3,000원 ", "동의합니다").card).toBe("합계 12,000원 동의합니다");
  });

  it("이름표로만 알 수 있는 카드와 비밀 칸을 알아본다 (#346)", () => {
    const kind = (label: string): string => fieldKind({ type: "text", name: "", id: ":r1:", placeholder: "", getAttribute: () => null, labels: [{ textContent: label }] } as never);
    for (const label of ["Credit card number", "카드번호 입력", "카드 번호 (숫자만 입력)", "CVC/CVV", "CVC (카드 뒷면 3자리)", "유효기간 *", "Expiry date"]) expect(kind(label), label).toBe("card");
    for (const label of ["휴대폰 인증번호", "OTP 번호", "PIN code", "주민등록번호 뒷자리", "API key", "Access token", "Client secret", "새 비밀번호 확인", "Security code"]) expect(kind(label), label).toBe("secret");
    for (const label of ["비밀번호를 찾을 이메일", "인증번호 받을 휴대폰 번호", "비밀번호 찾기 질문", "여권 유효기간", "이름", "Email to reset password", "Max tokens", "암호화 방식", "Shipping address"]) expect(kind(label), label).toBe("");
  });

  it("비밀 칸의 값은 같은 줄과 아래 줄 모두 가린다", () => {
    const masked = maskSnapshot('- form [ref=e1]:\n  - textbox "비밀번호" [ref=e2]: SECRET\n  - textbox "PIN" [ref=e3]:\n    - /placeholder: 숫자\n    - text: SECRET\n  - textbox "이름" [ref=e4]: 홍길동', new Set(["e2", "e3"]));
    expect(masked).not.toContain("SECRET");
    expect(masked).toContain("홍길동");
  });

  it("화면에서 온 조작 중 아는 것만 받는다", () => {
    expect(parseBrowserInput({ kind: "key", key: "a", modifiers: ["ControlOrMeta"] })).toEqual({ kind: "key", key: "a", modifiers: ["ControlOrMeta"] });
    expect(parseBrowserInput({ kind: "mouse", type: "down", x: 1, y: 2, button: "left", clicks: 9 })).toMatchObject({ clicks: 3 });
    expect(parseBrowserInput({ kind: "mouse", type: "move", x: 1, y: 2, button: "left", clicks: 1, held: "left" })).toMatchObject({ held: "left" });
    expect(parseBrowserInput({ kind: "mouse", type: "move", x: 1, y: 2, button: "left", clicks: 1, held: "x" })).not.toHaveProperty("held");
    for (const bad of [null, {}, { kind: "key", key: "a", modifiers: [] }, { kind: "key", key: "F12", modifiers: [] }, { kind: "mouse", type: "down", x: Number.NaN, y: 1, button: "left" }, { kind: "text", text: "" }]) expect(parseBrowserInput(bad)).toBeNull();
  });

  it("운영체제마다 설치된 브라우저를 찾는다", () => {
    const mac = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
    expect(findBrowserExecutable("darwin", { HOME: "/Users/a" }, (file) => file === mac)).toBe(mac);
    const win = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
    expect(findBrowserExecutable("win32", { PROGRAMFILES: "C:\\Program Files" }, (file) => file === win)).toBe(win);
    expect(findBrowserExecutable("linux", { PATH: "/usr/bin" }, () => false)).toBeNull();
  });

  it("이름이 WAM 자신이나 클라우드 내부 주소를 가리키면 막는다 (#303)", async () => {
    const names: Record<string, string[]> = { "wam.nip.test": ["127.0.0.1"], "lan.test": ["192.168.0.5"], "meta.test": ["169.254.169.254"], "six.test": ["::1"], "site.test": ["93.184.215.14"] };
    const lookup = async (host: string): Promise<string[]> => names[host] ?? Promise.reject(new Error("없음"));
    for (const url of ["http://wam.nip.test:14003/", "http://lan.test:14003/", "http://six.test:14003/", "https://meta.test/"]) expect(await leadsToBlockedPage(url, OWN, lookup), url).toBe(true);
    for (const url of ["http://wam.nip.test:3000/", "https://site.test/", "https://unknown.test/", "about:blank"]) expect(await leadsToBlockedPage(url, OWN, lookup), url).toBe(false);
  });

  it("내부망 화면을 주소와 이름으로 알아보고, 개발 화면과 공개 사이트는 빼놓는다 (#304)", async () => {
    const names: Record<string, string[]> = { "wiki.example.com": ["10.1.2.3"], "six.example.com": ["fd12::1"], "site.test": ["93.184.215.14"], "me.test": ["127.0.0.1"] };
    const lookup = async (host: string): Promise<string[]> => names[host] ?? Promise.reject(new Error("없음"));
    for (const url of ["http://192.168.0.10:8081/dashboard", "http://10.0.0.1", "http://172.16.0.1", "http://172.31.255.1", "http://100.64.0.1", "http://[fd00::1]:3000", "http://[::ffff:192.168.0.5]", "http://nas", "http://grafana.corp", "http://printer.local.", "https://wiki.example.com/", "https://six.example.com/"]) expect(await isInternalPage(url, lookup), url).toBe(true);
    for (const url of ["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000", "http://0.0.0.0:3000", "http://172.32.0.1", "http://100.128.0.1", "http://11.0.0.1", "https://site.test/", "https://unknown.test/", "https://10.example.com/", "http://me.test:3000", "about:blank"]) expect(await isInternalPage(url, lookup), url).toBe(false);
  });

  it("주소가 아닌 글은 Google에서 찾고, 주소는 그대로 연다 (#333)", () => {
    for (const url of ["example.com", "한글.com/a", "localhost", "localhost:3000/a b".replace(" ", ""), "192.168.0.10:8081", "my-server:8080", "intranet/", "[::1]:3000", "https://example.com/a b", "file:///etc/passwd", "javascript:alert(1)", ""]) expect(addressOrSearch(url), url).toBe(url);
    for (const text of ["npm", "서울 날씨", "3.14", "error: cannot find module", "react useEffect example.com", "what is a.b?"]) expect(addressOrSearch(text), text).toBe(`https://www.google.com/search?q=${encodeURIComponent(text)}`);
  });
});
