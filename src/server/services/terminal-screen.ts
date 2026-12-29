import * as HeadlessModule from "@xterm/headless";

const headless = (HeadlessModule as unknown as { default?: typeof HeadlessModule }).default ?? HeadlessModule;

// ANSI TUI 출력을 실제 터미널 화면과 스크롤백 텍스트로 재구성한다.
export class TerminalScreen {
  private readonly terminal: InstanceType<typeof headless.Terminal>;

  // 화면 용도에 맞는 크기와 스크롤백으로 headless 터미널을 생성한다.
  constructor(options: { cols?: number; rows?: number; scrollback?: number } = {}) {
    this.terminal = new headless.Terminal({
      allowProposedApi: true,
      cols: options.cols ?? 120,
      rows: options.rows ?? 40,
      scrollback: options.scrollback ?? 2_000,
    });
  }

  // PTY 출력 조각을 순서대로 터미널 에뮬레이터에 반영한다.
  write(data: string, callback?: () => void): void {
    this.terminal.write(data, callback);
  }

  // 브라우저와 tmux에 맞춰 화면 재구성기의 논리 그리드 크기를 바꾼다.
  resize(cols: number, rows: number): void {
    this.terminal.resize(cols, rows);
  }

  // 현재 버퍼의 공백이 아닌 줄을 하나의 파싱용 문자열로 반환한다.
  text(): string {
    const buffer = this.terminal.buffer.active;
    const lines: string[] = [];
    for (let index = 0; index < buffer.length; index += 1) {
      const line = buffer.getLine(index)?.translateToString(true).trimEnd();
      if (line?.trim()) lines.push(line);
    }
    return lines.join("\n");
  }

  // 화면 폭 때문에 나뉜 줄을 이어 붙인 전체 글. 긴 비밀값이 두 줄로 갈라져 가림을 피하지 않게 한다(#313).
  logicalText(): string {
    const buffer = this.terminal.buffer.active;
    const lines: string[] = [];
    for (let index = 0; index < buffer.length; index += 1) {
      const line = buffer.getLine(index);
      const text = line?.translateToString(!buffer.getLine(index + 1)?.isWrapped) ?? "";
      if (line?.isWrapped && lines.length) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    return lines.map((line) => line.trimEnd()).join("\n").trimEnd();
  }

  // 빈 입력창에 CLI가 옅은 글씨로 미리 채워 둔 다음 말을 찾는다. 입력한 글이 아니라서 화면 글에서는 뺀다(#228).
  private ghostPrompt(): { first: number; last: number; text: string } | null {
    const buffer = this.terminal.buffer.active;
    // 커서가 놓인 첫 글자만 다른 모양일 수 있어 둘째 글자까지 본다.
    const isDimFrom = (row: number, start: number): boolean => {
      const line = buffer.getLine(row);
      const cells = [0, 1, 2, 3].map((offset) => line?.getCell(start + offset)).filter((cell) => cell?.getChars().trim());
      return cells.slice(0, 2).some((cell) => cell!.isDim());
    };
    for (let row = buffer.viewportY + this.terminal.rows - 1; row >= buffer.viewportY; row -= 1) {
      const text = buffer.getLine(row)?.translateToString(true) ?? "";
      const match = /^(\s*❯\s)(\S.*)$/.exec(text);
      if (!match) continue;
      if (!isDimFrom(row, match[1].length)) return null;
      const parts = [match[2].trim()];
      let last = row;
      // 긴 제안은 아래 테두리 전까지 다음 줄로 이어진다.
      while (last + 1 < buffer.viewportY + this.terminal.rows) {
        const next = buffer.getLine(last + 1)?.translateToString(true) ?? "";
        const indent = next.length - next.trimStart().length;
        if (!next.trim() || /^\s*[─╰└]/.test(next) || !isDimFrom(last + 1, indent)) break;
        parts.push(next.trim());
        last += 1;
      }
      return { first: row, last, text: parts.join(" ") };
    }
    return null;
  }

  // CLI가 미리 제안한 다음 말. 없으면 null이다.
  promptSuggestion(): string | null {
    return this.ghostPrompt()?.text ?? null;
  }

  // 스크롤백을 제외하고 현재 보이는 행만 파싱용 문자열로 반환한다. 미리 제안한 글은 빈 입력창으로 보이게 뺀다.
  visibleText(): string {
    const buffer = this.terminal.buffer.active;
    const ghost = this.ghostPrompt();
    const lines: string[] = [];
    const end = Math.min(buffer.length, buffer.viewportY + this.terminal.rows);
    for (let index = buffer.viewportY; index < end; index += 1) {
      if (ghost && index > ghost.first && index <= ghost.last) continue;
      const line = buffer.getLine(index)?.translateToString(true).trimEnd();
      if (line?.trim()) lines.push(ghost?.first === index ? line.slice(0, line.indexOf("❯") + 1) : line);
    }
    return lines.join("\n");
  }

  // CLI가 켜 둔 마우스·붙여넣기·방향키 방식을 새 화면에도 켜는 문자열. tmux는 다시 그릴 때 이 값을 다시 보내지 않아,
  // 빠지면 터미널을 다시 열었을 때 휠이 CLI로 가지 않는다(#286).
  private modeSequence(): string {
    const { mouseTrackingMode, bracketedPasteMode, applicationCursorKeysMode } = this.terminal.modes;
    const mouse = { none: "", x10: "9", vt200: "1000", drag: "1002", any: "1003" }[mouseTrackingMode];
    return `\u001b[?9;1000;1002;1003;1006l${mouse ? `\u001b[?1006h\u001b[?${mouse}h` : ""}\u001b[?2004${bracketedPasteMode ? "h" : "l"}\u001b[?1${applicationCursorKeysMode ? "h" : "l"}`;
  }

  // 전체 화면 프로그램이 떠 있으면, 그 뒤에 가려진 셸 화면을 그리고 전체 화면으로 들어가는 문자열을 준다.
  beforeFullScreen(): string {
    const { active, normal } = this.terminal.buffer;
    if (active.type !== "alternate") return "";
    let text = "";
    for (let row = 0; row < normal.baseY + this.terminal.rows; row += 1) {
      // 폭 때문에 나뉜 줄은 이어서 적어야 새 화면에서도 한 줄로 남는다.
      const wrapped = normal.getLine(row)?.isWrapped;
      const line = normal.getLine(row)?.translateToString(!normal.getLine(row + 1)?.isWrapped) ?? "";
      text += `${row && !wrapped ? "\r\n" : ""}${line}`;
    }
    return `${text}\u001b[${normal.cursorY + 1};${normal.cursorX + 1}H\u001b[?1049h`;
  }

  // 새 xterm 클라이언트가 같은 화면·커서에서 실시간 ANSI 스트림을 이어받도록 초기 프레임을 만든다.
  ansiSnapshot(): string {
    const buffer = this.terminal.buffer.active;
    const lines: string[] = [];
    for (let row = 0; row < this.terminal.rows; row += 1) {
      lines.push(buffer.getLine(buffer.viewportY + row)?.translateToString(true).trimEnd() ?? "");
    }
    const cursorRow = Math.min(this.terminal.rows, Math.max(1, buffer.cursorY + 1));
    const cursorColumn = Math.min(this.terminal.cols, Math.max(1, buffer.cursorX + 1));
    return `${this.modeSequence()}\u001b[0m\u001b[2J\u001b[H${lines.join("\r\n")}\u001b[${cursorRow};${cursorColumn}H`;
  }

  // 이전 조회 화면과 스크롤백을 제거한다.
  reset(): void {
    this.terminal.reset();
  }

  // 터미널 에뮬레이터 자원을 해제한다.
  dispose(): void {
    this.terminal.dispose();
  }
}
