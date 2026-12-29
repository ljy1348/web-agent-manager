import { describe, expect, it } from "vitest";
import { findBrowserExecutable, isLocalPage, isOwnPage, isRiskyLabel, maskSnapshot, normalizeBrowserUrl, siteOf } from "../src/server/services/browser-rules";
import { parseBrowserInput } from "../src/shared/browser";

const OWN = ["https://wam.example.com", "http://127.0.0.1:14003", "http://192.168.0.5:14003"];

describe("WAM 브라우저 규칙 (#288, #289)", () => {
  it("주소를 정리하고 파일·내부 주소와 WAM 자신은 막는다", () => {
    expect(normalizeBrowserUrl("localhost:3000/a", OWN)).toBe("http://localhost:3000/a");
    expect(normalizeBrowserUrl("example.com", OWN)).toBe("https://example.com/");
    for (const url of ["file:///etc/passwd", "chrome://settings", "javascript:alert(1)", "data:text/html,x", "", "https://wam.example.com/x", "localhost:14003", "http://[::1]:14003", "http://192.168.0.5:14003"]) expect(() => normalizeBrowserUrl(url, OWN), url).toThrow();
    expect(isOwnPage("http://localhost:3000", OWN)).toBe(false);
  });

  it("같은 로그인을 쓰는 주소를 한 사이트로 본다", () => {
    expect(siteOf("https://mail.example.com/x")).toBe("example.com");
    expect(siteOf("https://shop.example.co.kr")).toBe("example.co.kr");
    expect(siteOf("http://192.168.0.7:80")).toBe("192.168.0.7");
    expect(isLocalPage("http://127.0.0.1:3000")).toBe(true);
    expect(isLocalPage("http://localhost.evil.com")).toBe(false);
  });

  it("되돌리기 어려운 단추를 알아본다", () => {
    for (const label of ["결제하기", "댓글 삭제", "게시", "Place order", "Delete repository", "Send"]) expect(isRiskyLabel(label), label).toBe(true);
    for (const label of ["검색", "다음", "로그인", "Search", "Open menu"]) expect(isRiskyLabel(label), label).toBe(false);
  });

  it("비밀 칸의 값은 같은 줄과 아래 줄 모두 가린다", () => {
    const masked = maskSnapshot('- form [ref=e1]:\n  - textbox "비밀번호" [ref=e2]: SECRET\n  - textbox "PIN" [ref=e3]:\n    - /placeholder: 숫자\n    - text: SECRET\n  - textbox "이름" [ref=e4]: 홍길동', new Set(["e2", "e3"]));
    expect(masked).not.toContain("SECRET");
    expect(masked).toContain("홍길동");
  });

  it("화면에서 온 조작 중 아는 것만 받는다", () => {
    expect(parseBrowserInput({ kind: "key", key: "a", modifiers: ["ControlOrMeta"] })).toEqual({ kind: "key", key: "a", modifiers: ["ControlOrMeta"] });
    expect(parseBrowserInput({ kind: "mouse", type: "down", x: 1, y: 2, button: "left", clicks: 9 })).toMatchObject({ clicks: 3 });
    for (const bad of [null, {}, { kind: "key", key: "a", modifiers: [] }, { kind: "key", key: "F12", modifiers: [] }, { kind: "mouse", type: "down", x: Number.NaN, y: 1, button: "left" }, { kind: "text", text: "" }]) expect(parseBrowserInput(bad)).toBeNull();
  });

  it("운영체제마다 설치된 브라우저를 찾는다", () => {
    const mac = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
    expect(findBrowserExecutable("darwin", { HOME: "/Users/a" }, (file) => file === mac)).toBe(mac);
    const win = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
    expect(findBrowserExecutable("win32", { PROGRAMFILES: "C:\\Program Files" }, (file) => file === win)).toBe(win);
    expect(findBrowserExecutable("linux", { PATH: "/usr/bin" }, () => false)).toBeNull();
  });
});
