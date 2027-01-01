import { describe, expect, it } from "vitest";
import { TerminalScreen } from "../src/server/services/terminal-screen";

describe("headless 터미널 화면", () => {
  it("ANSI 커서 이동을 적용한 현재 화면만 반환한다", async () => {
    const screen = new TerminalScreen({ cols: 20, rows: 3, scrollback: 10 });
    await new Promise<void>((resolve) => screen.write("첫 줄\r\n둘째 줄\r\n셋째 줄\r\n넷째 줄\u001b[1A\r교체", resolve));

    expect(screen.text()).toContain("첫 줄");
    expect(screen.visibleText()).not.toContain("첫 줄");
    expect(screen.visibleText()).toContain("교체 줄");
    screen.dispose();
  });

  it("새 클라이언트용 화면 초기화와 실제 커서 위치를 함께 반환한다", async () => {
    const screen = new TerminalScreen({ cols: 20, rows: 3, scrollback: 0 });
    await new Promise<void>((resolve) => screen.write("현재 화면\u001b[2;4H", resolve));

    const snapshot = screen.ansiSnapshot();
    expect(snapshot).toContain("\u001b[2J\u001b[H현재 화면");
    expect(snapshot).toMatch(/\u001b\[2;4H$/);
    screen.dispose();
  });

  it("CLI가 켜 둔 마우스와 붙여넣기 방식을 새 클라이언트에도 켠다", async () => {
    const screen = new TerminalScreen({ cols: 20, rows: 3, scrollback: 0 });
    await new Promise<void>((resolve) => screen.write("\u001b[?1006h\u001b[?1000h\u001b[?1002h\u001b[?1003h\u001b[?2004h화면", resolve));
    expect(screen.ansiSnapshot()).toContain("\u001b[?1006h\u001b[?1003h\u001b[?2004h");

    // 새로 연 화면에 그대로 적용해도 같은 방식이 된다.
    const opened = new TerminalScreen({ cols: 20, rows: 3, scrollback: 0 });
    await new Promise<void>((resolve) => opened.write(screen.ansiSnapshot(), resolve));
    expect(opened.ansiSnapshot()).toBe(screen.ansiSnapshot());

    await new Promise<void>((resolve) => screen.write("\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?2004l", resolve));
    expect(screen.ansiSnapshot()).not.toMatch(/\?100[0-3]h|\?2004h/);
    screen.dispose();
    opened.dispose();
  });

  it("리사이즈한 행 수로 새 클라이언트 스냅샷을 만든다", () => {
    const screen = new TerminalScreen({ cols: 20, rows: 3, scrollback: 0 });

    screen.resize(20, 5);

    expect(screen.ansiSnapshot().split("\r\n")).toHaveLength(5);
    screen.dispose();
  });
});

it("전체 화면 프로그램이 떠 있을 때 새로 연 화면도, 닫으면 원래 셸 화면으로 돌아간다(#313)", async () => {
  const write = (screen: TerminalScreen, data: string): Promise<void> => new Promise((resolve) => screen.write(data, resolve));
  const source = new TerminalScreen({ cols: 40, rows: 5 });
  await write(source, "one\r\ntwo\r\n$ vim");
  expect(source.beforeFullScreen()).toBe("");
  await write(source, "\x1b[?1049h\x1b[2J\x1b[Heditor");
  const copy = new TerminalScreen({ cols: 40, rows: 5 });
  await write(copy, `\x1bc${source.beforeFullScreen()}${source.ansiSnapshot()}`);
  expect(copy.text()).toBe("editor");
  await write(copy, "\x1b[?1049l!");
  expect(copy.text()).toBe("one\ntwo\n$ vim!");
  // 폭 때문에 나뉜 줄은 화면을 넓히면 다시 한 줄이 된다.
  const long = new TerminalScreen({ cols: 10, rows: 5 });
  await write(long, "0123456789abcde\r\n$ \x1b[?1049heditor");
  const wide = new TerminalScreen({ cols: 10, rows: 5 });
  await write(wide, `\x1bc${long.beforeFullScreen()}${long.ansiSnapshot()}\x1b[?1049l`);
  wide.resize(40, 5);
  expect(wide.text()).toContain("0123456789abcde");
  long.dispose(); wide.dispose();
  source.dispose(); copy.dispose();
});
