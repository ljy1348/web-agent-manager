import { beforeEach, describe, expect, it, vi } from "vitest";

const spawnSync = vi.fn();

vi.mock("node:child_process", () => ({ spawnSync }));

const { exactTmuxTarget, pastePromptToTmux, sendTmuxEnter, sendTmuxEscape, sendTmuxBackspace, sendTmuxLeft, sendTmuxRight, sendTmuxShiftTab, sendTmuxText, scrollTmuxHistory, exitTmuxCopyMode, resizeTmuxWindow } = await import("../src/server/services/tmux-input");

describe("tmux 입력 전달", () => {
  beforeEach(() => {
    spawnSync.mockReset();
    spawnSync.mockReturnValue({ status: 0, stderr: "" });
  });

  it("프롬프트를 tmux 버퍼로 붙여 넣고 Enter 키를 별도로 보낸다", () => {
    pastePromptToTmux("web_agent_manager_chat_44", "안녕\n두 번째 줄");
    sendTmuxEnter("web_agent_manager_chat_44");

    const bufferName = spawnSync.mock.calls[0][1][2];
    expect(spawnSync.mock.calls).toEqual([
      ["tmux", ["load-buffer", "-b", bufferName, "-"], { input: "안녕\n두 번째 줄", encoding: "utf8" }],
      ["tmux", ["paste-buffer", "-p", "-t", "=web_agent_manager_chat_44:", "-b", bufferName], { encoding: "utf8" }],
      ["tmux", ["delete-buffer", "-b", bufferName], { stdio: "ignore" }],
      ["tmux", ["send-keys", "-t", "=web_agent_manager_chat_44:", "Enter"], { encoding: "utf8" }],
    ]);
  });

  it("붙여넣는 글의 제어 문자를 빼서 나머지가 키 입력이 되지 않게 하고, 줄바꿈과 탭은 지킨다", () => {
    const sent = (text: string) => { spawnSync.mockClear(); pastePromptToTmux("web_agent_manager_chat_44", text); return spawnSync.mock.calls[0][2].input; };
    expect(sent("앞\x1b[201~!id\x7f\x03\x9b뒤")).toBe("앞[201~!id뒤");
    expect(sent("한 줄\r\n\t두 줄\r세 줄\n😀 e\u0301 \u200d")).toBe("한 줄\n\t두 줄\n세 줄\n😀 e\u0301 \u200d");
  });

  it("파일이나 스킬 이름으로 끝나는 글은 빈칸을 붙여 추천 목록이 Enter를 가로채지 않게 한다(#246)", () => {
    const sent = (text: string) => { spawnSync.mockClear(); pastePromptToTmux("web_agent_manager_chat_44", text); return spawnSync.mock.calls[0][2].input; };
    expect(sent("이 파일 봐줘 @src/index.ts")).toBe("이 파일 봐줘 @src/index.ts ");
    expect(sent("둘째 줄\n@README.md")).toBe("둘째 줄\n@README.md ");
    expect(sent("$demo-skill")).toBe("$demo-skill ");
    expect(sent("메일은 a@b.com")).toBe("메일은 a@b.com");
    expect(sent("@README.md 봐줘")).toBe("@README.md 봐줘");
  });

  it("붙여넣기 실패 시에도 tmux 버퍼를 정리한다", () => {
    spawnSync
      .mockReturnValueOnce({ status: 0, stderr: "" })
      .mockReturnValueOnce({ status: 1, stderr: "paste failed" })
      .mockReturnValueOnce({ status: 0, stderr: "" });

    expect(() => pastePromptToTmux("web_agent_manager_chat_44", "요청")).toThrow("paste failed");
    expect(spawnSync.mock.calls[2][1][0]).toBe("delete-buffer");
  });
});

describe("tmux 기록 스크롤", () => {
  beforeEach(() => {
    spawnSync.mockReset();
    spawnSync.mockReturnValue({ status: 0, stderr: "", stdout: "1\n" });
  });

  it("양수는 과거 방향으로 copy-mode를 진입시켜 이동하고 남은 모드 상태를 돌려준다", () => {
    const inMode = scrollTmuxHistory("web_agent_manager_chat_7", 5);

    expect(spawnSync.mock.calls.map((call) => call[1])).toEqual([
      ["copy-mode", "-e", "-t", "=web_agent_manager_chat_7:"],
      ["send-keys", "-X", "-t", "=web_agent_manager_chat_7:", "-N", "5", "scroll-up"],
      ["display-message", "-p", "-t", "=web_agent_manager_chat_7:", "#{pane_in_mode}"],
    ]);
    expect(inMode).toBe(true);
  });

  it("음수는 기록 보기 중일 때만 현재 화면 방향으로 이동한다", () => {
    spawnSync
      .mockReturnValueOnce({ status: 0, stderr: "", stdout: "1\n" })
      .mockReturnValueOnce({ status: 0, stderr: "" })
      .mockReturnValueOnce({ status: 0, stderr: "" })
      .mockReturnValueOnce({ status: 0, stderr: "", stdout: "0\n" });

    const inMode = scrollTmuxHistory("web_agent_manager_chat_7", -3);

    expect(spawnSync.mock.calls[2][1]).toEqual(["send-keys", "-X", "-t", "=web_agent_manager_chat_7:", "-N", "3", "scroll-down"]);
    expect(inMode).toBe(false);
  });

  it("이미 최신 화면이면 아래 방향 요청은 tmux 화면을 건드리지 않는다", () => {
    spawnSync.mockReturnValue({ status: 0, stderr: "", stdout: "0\n" });

    const inMode = scrollTmuxHistory("web_agent_manager_chat_7", -5);

    expect(spawnSync.mock.calls.map((call) => call[1][0])).toEqual(["display-message"]);
    expect(inMode).toBe(false);
  });

  it("기록 보기 종료는 copy-mode 취소 키를 보낸다", () => {
    exitTmuxCopyMode("web_agent_manager_chat_7");

    expect(spawnSync.mock.calls[0][1]).toEqual(["send-keys", "-X", "-t", "=web_agent_manager_chat_7:", "cancel"]);
  });
});

describe("tmux 화면 크기", () => {
  it("가로·세로 논리 크기를 지정한 창에 적용한다", () => {
    spawnSync.mockReset();
    spawnSync.mockReturnValue({ status: 0, stderr: "" });

    resizeTmuxWindow("web_agent_manager_chat_7", 256, 58);

    expect(spawnSync).toHaveBeenCalledWith("tmux", ["resize-window", "-t", "=web_agent_manager_chat_7:", "-x", "256", "-y", "58"], { encoding: "utf8" });
  });
});

describe("tmux 세션 정확 이름 매칭", () => {
  beforeEach(() => {
    spawnSync.mockReset();
    spawnSync.mockReturnValue({ status: 0, stderr: "", stdout: "0\n" });
  });

  it("대상 지정은 = 접두사로 정확 이름만 고른다", () => {
    // 판 대상은 `=이름`이 아니라 `=이름:`이어야 한다 — `=이름`은 tmux가 can't find pane으로 거부한다(실측).
    expect(exactTmuxTarget("web_agent_manager_chat_1")).toBe("=web_agent_manager_chat_1:");
    sendTmuxEscape("web_agent_manager_chat_1");
    sendTmuxBackspace("web_agent_manager_chat_1", 2);
    sendTmuxLeft("web_agent_manager_chat_1");
    sendTmuxRight("web_agent_manager_chat_1");
    sendTmuxShiftTab("web_agent_manager_chat_1");
    sendTmuxText("web_agent_manager_chat_1", "x");
    for (const call of spawnSync.mock.calls) {
      const args = call[1] as string[];
      const index = args.indexOf("-t");
      if (index >= 0) expect(args[index + 1]).toBe("=web_agent_manager_chat_1:");
    }
  });
});
