// Windows에서 npm으로 설치한 CLI(codex.cmd, claude.cmd 등)는 배치 스크립트라 Node가 셸 없이 실행하지 않는다
// (spawn/execFile이 EINVAL). 스크립트형 실행 파일만 cmd.exe로 감싸 실행하는 인자를 만든다(#143).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

export interface ResolvedCommand {
  command: string;
  args: string[];
  // true면 spawn/execFile에 windowsVerbatimArguments를 줘 Node가 인자를 다시 따옴표 처리하지 않게 한다.
  verbatim: boolean;
}

// cmd.exe와 그 안의 프로그램이 인자를 원래 글자 그대로 읽게 감싼다.
function quoteForCmd(input: string): string {
  if (input.includes("\0")) throw new Error("실행 인자에 쓸 수 없는 문자가 있습니다.");
  // cmd.exe는 따옴표 안에서도 줄바꿈을 명령의 끝으로 읽는다. 뒤가 잘리거나 다른 명령이 되지 않게 한 줄로 잇는다.
  const value = input.replace(/\s*[\r\n]+\s*/g, " ");
  if (/^[A-Za-z0-9_\-./:=@\\]+$/.test(value)) return value;
  // 따옴표 안의 &·^·|·<·>는 글자로 남는다. 막는 기호를 더하지 않아야 cmd를 몇 번 거쳐도 그대로 도착한다(#314).
  if (!/["%!]/.test(value)) return `"${value.replace(/(\\+)$/, "$1$1")}"`;
  // 프로그램은 \"를 따옴표로 읽고, 따옴표 앞의 역슬래시는 두 배로 적어야 그대로 남는다.
  const quoted = `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  // npm이 만든 .cmd는 받은 인자를 한 번 더 cmd로 넘기므로 특수 문자를 두 번 막는다(Codex 훅 설정이 깨져 켜지지 않았다, #246).
  const escape = (text: string): string => text.replace(/[()\][%!^"`<>&|;, *?]/g, "^$&");
  return escape(escape(quoted));
}

// CLI의 -c·--config로 넘길 TOML 글자값. 큰따옴표가 들어가면 cmd를 여러 번 거치는 설치 방식에서 인자가 잘려 CLI가 켜지지 않는다(#314).
export function tomlArg(value: string): string {
  if (/[\x00-\x1f\x7f]|'''/.test(value)) return JSON.stringify(value);
  return value.includes("'") ? `'''${value}'''` : `'${value}'`;
}

export function isWindowsScript(executable: string): boolean {
  return /\.(cmd|bat)$/i.test(executable);
}

// 실행 파일과 인자를 이 플랫폼에서 바로 실행할 수 있는 형태로 바꾼다.
export function resolveCommand(executable: string, args: string[], platform: NodeJS.Platform = process.platform, comspec = process.env.ComSpec || "cmd.exe"): ResolvedCommand {
  if (platform !== "win32" || !isWindowsScript(executable)) return { command: executable, args, verbatim: false };
  const commandLine = [`"${executable}"`, ...args.map(quoteForCmd)].join(" ");
  // /s와 바깥 따옴표로 cmd가 첫·마지막 따옴표만 벗기고 나머지는 그대로 실행한다.
  return { command: comspec, args: ["/d", "/s", "/c", `"${commandLine}"`], verbatim: true };
}

// CODEX_CLI_PATH로 지정한 codex 실행 파일. 찾기와 실행이 어긋나지 않게 모든 플랫폼의 실행 경로가 이 함수를 쓴다(#122).
export function configuredExecutable(command: string): string | null {
  const configured = command === "codex" ? process.env.CODEX_CLI_PATH?.trim() : "";
  return configured && existsSync(configured) ? configured : null;
}

// Windows에서 경로 없는 실행 이름(claude·codex·agy·gh 등)을 실제 파일(.exe/.cmd/.bat)로 찾은 뒤 필요 시 cmd.exe로 감싼다.
export function resolveExecutableCommand(
  command: string,
  args: string[],
  find: (name: string) => string | null,
  platform: NodeJS.Platform = process.platform,
  comspec = process.env.ComSpec || "cmd.exe",
): ResolvedCommand {
  const executable = configuredExecutable(command) ?? (platform === "win32" && !/[\\/]/.test(command) ? (find(command) ?? command) : command);
  return resolveCommand(executable, args, platform, comspec);
}

// node-pty는 Windows에서 명령줄 문자열을 그대로 받을 수 있다. 스크립트형이면 cmd.exe와 명령줄 문자열을 준다.
export function resolvePtyCommand(executable: string, args: string[], platform: NodeJS.Platform = process.platform, comspec = process.env.ComSpec || "cmd.exe"): { file: string; args: string[] | string } {
  const resolved = resolveCommand(executable, args, platform, comspec);
  return resolved.verbatim ? { file: resolved.command, args: resolved.args.join(" ") } : { file: resolved.command, args: resolved.args };
}

// Windows는 cmd.exe 래퍼나 shim 아래 실제 CLI 자식이 남으므로 프로세스 트리째 종료한다.
export function killProcessTree(pid: number | undefined, fallbackKill: () => void, platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32" && typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
    const result = spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 5_000 });
    if (result.status === 0) return;
  }
  fallbackKill();
}
