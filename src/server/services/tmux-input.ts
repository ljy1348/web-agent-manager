import { spawnSync } from "node:child_process";
import { serverOnlyVariables } from "../core/child-environment";
import { directTerminalExists, pasteDirectTerminal, resizeDirectTerminal, writeDirectTerminal } from "./direct-terminal";

// 직접 PTY(Windows 노드, #144)로 띄운 세션은 tmux 대신 같은 키를 제어 문자로 PTY에 쓴다.
const KEY = { enter: "\r", escape: "\x1b", backspace: "\x7f", shiftTab: "\x1b[Z", left: "\x1b[D", right: "\x1b[C", down: "\x1b[B", up: "\x1b[A", tab: "\t" } as const;

interface TmuxResult {
  status: number | null;
  stderr?: string | Buffer;
}

// tmux는 기본이 prefix 매칭이라 chat_1이 chat_10을 칠 수 있어, 정확 이름만 고른다.
// 이 파일의 대상은 전부 판(pane)·창(window)이라 세션 대상과 표기가 다르다 — `=이름`은
// `can't find pane`으로 실패하고 `=이름:`(정확 세션 + 기본 창·판)이어야 한다. 실측으로 확인했다.
export function exactTmuxTarget(name: string): string {
  return `=${name}:`;
}

// tmux 명령 실패를 사용자가 이해할 수 있는 오류로 변환한다.
function assertTmuxSuccess(result: TmuxResult, fallback: string): void {
  if (result.status === 0) return;
  const message = typeof result.stderr === "string" ? result.stderr.trim() : result.stderr?.toString().trim();
  throw new Error(message || fallback);
}

// tmux 명령 파일의 큰따옴표 문자열로 적는다. 변수, 홈 경로, 줄바꿈으로 풀리는 글자는 풀리지 않게 바꾼다.
function tmuxQuote(value: string): string {
  return `"${value.replace(/[\\"$]/g, "\\$&").replace(/[~\x00-\x1f\x7f]/g, (char) => `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`)}"`;
}

// CLI를 새 tmux 세션에서 띄운다. 명령 인자는 다른 계정도 프로세스 목록에서 볼 수 있고 tmux 서버를 처음 띄운 명령은 계속 남으므로,
// 환경변수는 인자가 아니라 표준 입력으로 넘긴다. tmux 서버의 환경에도 넣지 않아 다른 채팅이 물려받지 않는다.
// tmux는 서버를 처음 띄운 프로세스의 환경을 물려주므로, 이 세션에 일부러 넘기는 값이 아닌 서버용 환경변수는 실행할 때 뺀다(#385).
export function startTmuxSession(name: string, options: { cols: number; rows: number; cwd: string; env: Record<string, string>; command: string; args: string[]; existingServerOnly?: boolean }): { status: number | null; stderr: string } {
  const inherited = spawnSync("tmux", ["show-environment", "-g"], { encoding: "utf8" }).stdout ?? "";
  const hidden = serverOnlyVariables([...Object.keys(process.env), ...inherited.split("\n").map((line) => line.split("=")[0])]).filter((variable) => !Object.hasOwn(options.env, variable));
  const command = hidden.length ? ["env", ...hidden.flatMap((variable) => ["-u", variable]), options.command] : [options.command];
  const words = ["new-session", "-d", "-s", name, "-x", String(options.cols), "-y", String(options.rows), "-c", options.cwd,
    ...Object.entries(options.env).flatMap(([key, value]) => ["-e", `${key}=${value}`]), "--", ...command, ...options.args];
  // source-file만으로는 꺼진 서버를 켜지 않는다.
  return spawnSync("tmux", options.existingServerOnly ? ["source-file", "-"] : ["start-server", ";", "source-file", "-"], { encoding: "utf8", input: `${words.map(tmuxQuote).join(" ")}\n` });
}

const NAMED_KEYS: Record<string, string> = { Enter: KEY.enter, Escape: KEY.escape, Up: KEY.up, Down: KEY.down, Tab: KEY.tab, BTab: KEY.shiftTab, "C-u": "\x15", "C-c": "\x03" };

// 이름 있는 키나 글자 키 하나를 보낸다. 질문 화면에 답할 때 쓴다(#227).
export function sendTmuxKey(tmuxName: string, key: string): void {
  const named = NAMED_KEYS[key];
  if (named === undefined) { sendTmuxText(tmuxName, key); return; }
  if (writeDirectTerminal(tmuxName, named)) return;
  const result = spawnSync("tmux", ["send-keys", "-t", exactTmuxTarget(tmuxName), key], { encoding: "utf8" });
  assertTmuxSuccess(result, "tmux에 키를 보내지 못했습니다.");
}

// 글에 섞인 제어 문자를 뺀다. 붙여넣기 도중에 ESC 등이 있으면 나머지가 붙여넣은 글이 아니라 키 입력이 된다.
export function pasteableText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

// 프롬프트를 브래킷 붙여넣기로 보내 TUI가 빠른 키 입력 burst로 오인하지 않게 한다.
export function pastePromptToTmux(tmuxName: string, rawPrompt: string): void {
  const prompt = pasteableText(rawPrompt);
  // `@파일`이나 `$스킬`로 끝나면 추천 목록이 열려 Enter가 전송 대신 추천을 고른다. 빈칸을 붙여 목록을 닫는다(#246).
  const text = /(?:^|\s)[@$]\S*$/.test(prompt) ? `${prompt} ` : prompt;
  if (pasteDirectTerminal(tmuxName, text)) return;
  const bufferName = `web_agent_manager_prompt_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const load = spawnSync("tmux", ["load-buffer", "-b", bufferName, "-"], { input: text, encoding: "utf8" });
  assertTmuxSuccess(load, "tmux 입력 버퍼를 만들지 못했습니다.");
  try {
    const paste = spawnSync("tmux", ["paste-buffer", "-p", "-t", exactTmuxTarget(tmuxName), "-b", bufferName], { encoding: "utf8" });
    assertTmuxSuccess(paste, "tmux 입력 버퍼를 붙여 넣지 못했습니다.");
  } finally {
    spawnSync("tmux", ["delete-buffer", "-b", bufferName], { stdio: "ignore" });
  }
}

// tmux pane에 실제 Enter 키 이벤트를 보낸다.
export function sendTmuxEnter(tmuxName: string): void {
  if (writeDirectTerminal(tmuxName, KEY.enter)) return;
  const result = spawnSync("tmux", ["send-keys", "-t", exactTmuxTarget(tmuxName), "Enter"], { encoding: "utf8" });
  assertTmuxSuccess(result, "tmux에 Enter 키를 보내지 못했습니다.");
}

// tmux pane에 실제 Escape 키 이벤트를 보낸다. attach된 클라이언트 pty에 raw 0x1b 바이트를 직접 쓰면
// 클라이언트 쪽 이스케이프 시퀀스 파서(화살표·함수 키 등과 구분하기 위한)에 걸려 응답 생성이나 실행
// 중인 도구를 실제로는 중단시키지 못하는 경우가 있었다. tmux의 이름 있는 키 전송은 서버 쪽에서
// 곧바로 처리되어 실제로 중단이 확인됐다(Bash 도구 실행 중 Escape로 "Interrupted" 확인).
export function sendTmuxEscape(tmuxName: string): void {
  if (writeDirectTerminal(tmuxName, KEY.escape)) return;
  const result = spawnSync("tmux", ["send-keys", "-t", exactTmuxTarget(tmuxName), "Escape"], { encoding: "utf8" });
  assertTmuxSuccess(result, "tmux에 Escape 키를 보내지 못했습니다.");
}

// Claude의 "대기 중인 글 바로 보내기" 단축키(Ctrl+X, Ctrl+S)를 보낸다(#133).
export function sendTmuxClaudeSendNow(tmuxName: string): void {
  if (writeDirectTerminal(tmuxName, "\x18\x13")) return;
  const result = spawnSync("tmux", ["send-keys", "-t", exactTmuxTarget(tmuxName), "C-x", "C-s"], { encoding: "utf8" });
  assertTmuxSuccess(result, "tmux에 바로 보내기 키를 보내지 못했습니다.");
}

// agy의 "대기 중인 글 바로 보내기" 단축키(Alt+M)를 보낸다. 쌓인 글을 모두 한 메시지로 합쳐 보낸다(#226).
export function sendTmuxAgySendNow(tmuxName: string): void {
  if (writeDirectTerminal(tmuxName, "\x1bm")) return;
  const result = spawnSync("tmux", ["send-keys", "-t", exactTmuxTarget(tmuxName), "M-m"], { encoding: "utf8" });
  assertTmuxSuccess(result, "tmux에 바로 보내기 키를 보내지 못했습니다.");
}

// tmux pane에 실제 Backspace 키 이벤트를 count번 보낸다.
export function sendTmuxBackspace(tmuxName: string, count: number): void {
  if (count <= 0) return;
  if (writeDirectTerminal(tmuxName, KEY.backspace.repeat(count))) return;
  const result = spawnSync("tmux", ["send-keys", "-t", exactTmuxTarget(tmuxName), "-N", String(count), "BSpace"], { encoding: "utf8" });
  assertTmuxSuccess(result, "tmux에 Backspace 키를 보내지 못했습니다.");
}

// tmux pane에 실제 Shift+Tab 키 이벤트를 보낸다. Claude Code CLI는 이 키로 기본(매번 권한 요청)·
// auto-accept edits·plan mode를 순환한다. raw 이스케이프 시퀀스를 pty에 직접 쓰면 다른 이름 있는
// 키들과 마찬가지로 클라이언트 파서에 걸려 CLI에 전달되지 않을 수 있어 tmux 이름 있는 키로 보낸다.
export function sendTmuxShiftTab(tmuxName: string): void {
  if (writeDirectTerminal(tmuxName, KEY.shiftTab)) return;
  const result = spawnSync("tmux", ["send-keys", "-t", exactTmuxTarget(tmuxName), "BTab"], { encoding: "utf8" });
  assertTmuxSuccess(result, "tmux에 Shift+Tab 키를 보내지 못했습니다.");
}

// tmux pane에 실제 왼쪽 화살표 키 이벤트를 보낸다.
export function sendTmuxLeft(tmuxName: string): void {
  if (writeDirectTerminal(tmuxName, KEY.left)) return;
  const result = spawnSync("tmux", ["send-keys", "-t", exactTmuxTarget(tmuxName), "Left"], { encoding: "utf8" });
  assertTmuxSuccess(result, "tmux에 왼쪽 화살표 키를 보내지 못했습니다.");
}

// tmux pane에 실제 아래 화살표 키 이벤트를 보낸다. 번호를 받지 않는 선택 메뉴(Claude 폴더 신뢰 확인)의 커서 이동에 쓴다.
export function sendTmuxDown(tmuxName: string): void {
  if (writeDirectTerminal(tmuxName, KEY.down)) return;
  const result = spawnSync("tmux", ["send-keys", "-t", exactTmuxTarget(tmuxName), "Down"], { encoding: "utf8" });
  assertTmuxSuccess(result, "tmux에 아래 화살표 키를 보내지 못했습니다.");
}

// tmux pane에 실제 오른쪽 화살표 키 이벤트를 보낸다.
export function sendTmuxRight(tmuxName: string): void {
  if (writeDirectTerminal(tmuxName, KEY.right)) return;
  const result = spawnSync("tmux", ["send-keys", "-t", exactTmuxTarget(tmuxName), "Right"], { encoding: "utf8" });
  assertTmuxSuccess(result, "tmux에 오른쪽 화살표 키를 보내지 못했습니다.");
}

// tmux pane 기록(스크롤백)을 lines만큼 위(양수)·아래(음수)로 이동시키고, 이동 후에도 copy-mode에
// 남아 있는지를 돌려준다. 웹 터미널은 tmux attach 클라이언트라 xterm 자체 스크롤백이 비어 있어,
// 실제 CLI에서처럼 이전 내역을 보려면 tmux의 copy-mode를 대신 움직여야 한다. `-e`로 진입하면 맨
// 아래까지 되돌아왔을 때 tmux가 알아서 copy-mode를 빠져나간다.
export function scrollTmuxHistory(tmuxName: string, lines: number): boolean {
  // 직접 PTY에는 tmux copy-mode 같은 서버 쪽 기록 보기가 없다.
  if (directTerminalExists(tmuxName)) return false;
  if (!lines) return isTmuxCopyMode(tmuxName);
  // 이미 최신 화면인데 "더 아래로"를 요청하면 아무것도 하지 않는다. 여기서 copy-mode에 새로 들어가면
  // 화면만 기록 보기로 바뀌어 오히려 실시간 화면에서 벗어난다.
  if (lines < 0 && !isTmuxCopyMode(tmuxName)) return false;
  const enter = spawnSync("tmux", ["copy-mode", "-e", "-t", exactTmuxTarget(tmuxName)], { encoding: "utf8" });
  assertTmuxSuccess(enter, "tmux 기록 보기로 전환하지 못했습니다.");
  const command = lines > 0 ? "scroll-up" : "scroll-down";
  // 아래로 내려가다 맨 아래에 닿으면 tmux(-e)가 스스로 copy-mode를 끝내므로, 그 직후의 이동 명령은
  // "not in a mode"로 실패하는 게 정상이다. 실패를 오류로 올리지 않고 현재 상태만 알려준다.
  spawnSync("tmux", ["send-keys", "-X", "-t", exactTmuxTarget(tmuxName), "-N", String(Math.abs(lines)), command], { stdio: "ignore" });
  return isTmuxCopyMode(tmuxName);
}

// 해당 pane이 지금 copy-mode(기록 보기) 상태인지 확인한다.
export function isTmuxCopyMode(tmuxName: string): boolean {
  if (directTerminalExists(tmuxName)) return false;
  const result = spawnSync("tmux", ["display-message", "-p", "-t", exactTmuxTarget(tmuxName), "#{pane_in_mode}"], { encoding: "utf8" });
  return result.status === 0 && result.stdout.trim() === "1";
}

// 기록 보기를 끝내고 실시간 화면으로 되돌린다. copy-mode가 아니면 조용히 무시한다.
export function exitTmuxCopyMode(tmuxName: string): void {
  if (directTerminalExists(tmuxName)) return;
  spawnSync("tmux", ["send-keys", "-X", "-t", exactTmuxTarget(tmuxName), "cancel"], { stdio: "ignore" });
}

// tmux 창을 웹 xterm과 같은 논리 그리드 크기로 맞춘다.
export function resizeTmuxWindow(tmuxName: string, cols: number, rows: number): void {
  if (resizeDirectTerminal(tmuxName, cols, rows)) return;
  const result = spawnSync("tmux", ["resize-window", "-t", exactTmuxTarget(tmuxName), "-x", String(cols), "-y", String(rows)], { encoding: "utf8" });
  assertTmuxSuccess(result, "tmux 터미널 크기를 바꾸지 못했습니다.");
}

// tmux pane에 짧은 리터럴 키 입력을 보낸다.
export function sendTmuxText(tmuxName: string, text: string): void {
  if (!text) return;
  if (writeDirectTerminal(tmuxName, text)) return;
  const result = spawnSync("tmux", ["send-keys", "-t", exactTmuxTarget(tmuxName), "-l", "--", text], { encoding: "utf8" });
  assertTmuxSuccess(result, "tmux에 텍스트 키 입력을 보내지 못했습니다.");
}
