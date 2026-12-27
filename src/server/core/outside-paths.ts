import fs from "node:fs";
import path from "node:path";

// 도구 호출이 작업 폴더 밖의 파일을 가리키는지 찾는다(#268). 명령은 적힌 경로만 볼 수 있어, 실행 중에
// 계산되는 경로나 스크립트 파일 안의 경로는 찾지 못한다. 보안 경계가 아니라 사용자에게 묻기 위한 확인이다.
export interface OutsideCheck {
  tool: string;
  input: unknown;
  cwd: string;
  // 묻지 않고 쓸 수 있는 폴더(작업 폴더와 CLI가 이 대화에 쓰는 폴더).
  roots: string[];
  // 읽기만 할 때 묻지 않는 폴더(스킬 등).
  readRoots?: string[];
  home: string;
  tmp?: string;
  windows?: boolean;
}

const PATH_KEYS = new Set(["filepath", "path", "paths", "file", "files", "filename", "notebookpath", "targetfile", "targetdirectory", "directory", "directories", "dir", "dirpath", "directorypath",
  "absolutepath", "searchpath", "searchdirectory", "cwd", "workdir", "workingdirectory", "source", "destination", "sourcepath", "destinationpath", "oldpath", "newpath", "uri", "root"]);
const COMMAND_KEYS = new Set(["command", "commandline", "cmd", "script", "chars"]);
const READ_TOOLS = /^(?:Read|Grep|Glob|LS|NotebookRead|read_file|list_dir|list_directory|grep|grep_search|file_search|glob|find_by_name|view_file|view_image|search_files)$/i;
// 파일을 다루지 않거나 스스로 승인을 받는 도구.
const IGNORED_TOOLS = /^(?:WebFetch|WebSearch|AskUserQuestion|EnterPlanMode|ExitPlanMode|Agent|Task\w*|Todo\w*|ToolSearch|Skill|SendMessage|update_plan|web_search|mcp__web-agent-manager__.*|mcp_web-agent-manager_.*|web_agent_manager_.*)$/;
const DEVICES = /^\/dev\/(?:null|stdin|stdout|stderr|tty|zero|random|urandom|fd\/\d+)$/;
const PROGRAMS = /^(?:\/usr)?(?:\/local)?\/s?bin\/|^\/opt\/homebrew\/(?:s?bin|opt)\//;
const WRAPPER = /(?:^|[;&|(\n]|\$\()\s*(?:\w+=\S*\s+)*(?:(?:env|sudo|exec|command|nohup|nice|time|timeout|taskset|xargs|which|stdbuf|setsid)\s+(?:[-\w=.]+\s+)*)?$/;
const READ_COMMANDS = /^(?:cat|head|tail|ls|wc|rg|grep|nl|cd|pwd|file|stat|less|sed\s+-n)\b/;

const record = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

// 아직 없는 파일도 확인할 수 있게, 있는 상위 폴더까지 링크를 풀어 실제 위치를 구한다.
export function realTarget(target: string): string {
  let existing = target;
  const rest: string[] = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(existing), ...rest); } catch { /* 상위 폴더로 올라간다. */ }
    const parent = path.dirname(existing);
    if (parent === existing) return target;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
}

// target이 root 자신이거나 그 안인지 본다. Windows는 대소문자를 가리지 않는다.
export function isWithin(root: string, target: string, windows = process.platform === "win32"): boolean {
  const [left, right] = windows ? [root.toLowerCase(), target.toLowerCase()] : [root, target];
  const relative = path.relative(left, right);
  return relative === "" || !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

// 파일 주소와, Windows의 Git Bash가 쓰는 `/c/폴더` 모양을 이 컴퓨터의 경로로 바꾼다.
function nativePath(text: string, windows = false): string {
  let value = text;
  if (/^file:\/\//i.test(value)) {
    const rest = value.slice(7).replace(/^localhost(?=\/)/i, "");
    if (/^(?:\/|[A-Za-z]:[\\/])/.test(rest)) { try { value = decodeURIComponent(rest); } catch { value = rest; } }
  }
  return windows ? value.replace(/^[\\/](?=[A-Za-z]:[\\/])/, "").replace(/^\/(?:cygdrive\/)?([A-Za-z])(?=\/[^/\s])/, "$1:") : value;
}

// 글자마다 따옴표 안인지 적고, 파일에 쓰기만 하는 here-document 본문은 공백으로 지운다.
function prepare(command: string): { text: string; quoted: boolean[] } {
  const text = command.replace(/^([^\n]*?<<-?\s*(["']?)([A-Za-z_]\w*)\2[^\n]*)\n([\s\S]*?)\n([ \t]*\3)[ \t]*(?=\n|$)/gm, (whole, head: string, _quote: string, _name: string, body: string, end: string) => {
    const writes = /(?:^|[;&|(]\s*)(?:cat|tee)\b/.test(head) && !/\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|\|\s*(?:python|node|perl|ruby)/.test(head);
    return writes ? `${head}\n${body.replace(/[^\n]/g, " ")}\n${end}` : whole;
  });
  const quoted: boolean[] = [];
  let quote = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    quoted[index] = quote !== "";
    if (char === "\\" && quote !== "'") { index += 1; quoted[index] = quote !== ""; continue; }
    if (quote ? char === quote : char === "'" || char === '"') quote = quote ? "" : char;
  }
  return { text, quoted };
}

// 홈·임시 폴더 변수와 같은 명령 안에서 정한 변수를 실제 값으로 바꾼다.
function expandVariables(command: string, check: OutsideCheck): string {
  const values = new Map<string, string>([["HOME", check.home], ["USERPROFILE", check.home], ["PWD", "."], ...(check.tmp ? [["TMPDIR", check.tmp], ["TEMP", check.tmp], ["TMP", check.tmp]] as Array<[string, string]> : []),
    ...(check.windows ? [["APPDATA", path.join(check.home, "AppData", "Roaming")], ["LOCALAPPDATA", path.join(check.home, "AppData", "Local")]] as Array<[string, string]> : [])]);
  // Windows의 환경변수 이름은 대소문자를 가리지 않는다.
  const read = (name: string): string | undefined => values.get(name) ?? (check.windows ? values.get(name.toUpperCase()) : undefined);
  for (const [, name, raw] of command.matchAll(/(?:^|[\s;&|(])([A-Za-z_]\w*)=("[^"\n]*"|'[^'\n]*'|[^\s;&|()<>"']*)/g)) {
    const value = raw.replace(/^(["'])([\s\S]*)\1$/, "$2");
    if (/^(?:[/~.]|[A-Za-z]:[\\/])/.test(value) && !/[$`\n]/.test(value)) values.set(name, value);
  }
  return command
    .replace(/\$\(\s*pwd\s*\)|`\s*pwd\s*`/g, ".")
    .replace(/\$(?:env:)?(?:\{(\w+)\}|(\w+))|%(\w+)%/g, (whole, braced: string, plain: string, percent: string) => read(braced ?? plain ?? percent) ?? whole);
}

const BOUNDARY = /[\s"'`=(\[{,;|&<>!@]/;
const WORD = /(?:\\[ ()&'"]|[^\s"'`;|&<>(){},$\\])*/y;
const WINDOWS_WORD = /[^"'`;|&<>(){},$\r\n\t ]*/y;

// 명령에 적힌 경로를 앞에서부터 읽는다. `cd`로 옮긴 폴더를 따라가며 상대 경로를 풀어낸다.
function commandPaths(command: string, check: OutsideCheck): string[] {
  const { text, quoted } = prepare(expandVariables(command, check));
  const found: string[] = [];
  const folders = [check.cwd];
  const top = new Map<string, boolean>();
  // 주소나 정규식처럼 '/'로 시작하는 글을 거른다. 첫 폴더가 실제로 있을 때만 경로로 본다.
  const plausible = (target: string): boolean => {
    const first = path.join(path.parse(target).root, target.slice(path.parse(target).root.length).split(path.sep)[0]);
    if (!top.has(first)) top.set(first, fs.existsSync(first));
    return top.get(first)!;
  };
  let budget = 3_000;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (!quoted[index] && char === "(") folders.push(folders.at(-1)!);
    if (!quoted[index] && char === ")" && folders.length > 1) folders.pop();
    const before = text.slice(Math.max(0, index - 160), index);
    const glued = /(?:^|[\s"'])-[A-Za-z]$/.test(before) || /:-$/.test(before) || /(?:^|[\s"'=(@])file:\/\/$/.test(before);
    if (index > 0 && !BOUNDARY.test(text[index - 1]) && !glued) continue;
    if (BOUNDARY.test(char)) continue;
    const pattern = check.windows ? WINDOWS_WORD : WORD;
    pattern.lastIndex = index;
    let word = pattern.exec(text)?.[0] ?? "";
    // 따옴표로 묶은 경로에는 빈칸이 들어갈 수 있다.
    const quote = text[index - 1];
    if ((quote === '"' || quote === "'") && /^(?:[/~]|\.\.|[A-Za-z]:[\\/])/.test(word)) {
      const end = text.indexOf(quote, index);
      const whole = end < 0 ? "" : text.slice(index, end);
      if (whole.length <= 400 && !/[;|&<>`$\n]/.test(whole) && !/\s[/~-]/.test(whole)) word = whole;
    }
    if (!word) continue;
    // `-C/폴더`, `--file=/경로`, `이름=/경로`처럼 붙여 쓴 앞부분은 떼고 뒤의 경로만 본다.
    const prefix = /^(?:file:\/\/|-[A-Za-z]|[-\w]+=|@)(?=[/~]|\.\.|[A-Za-z]:[\\/])/.exec(word)?.[0].length ?? 0;
    if (prefix) { index += prefix - 1; continue; }
    const start = index;
    index += word.length - 1;
    const value = nativePath(word.replace(/\\(?=[ ()&'"])/g, "").replace(/(?<=[^.:/\\])[:.,]+$/, ""), check.windows);
    const cd = !quoted[start] || quote === '"' || quote === "'" ? /(?:^|[;&|(\n{]|\b(?:then|do|else))\s*(?:cd|pushd|Set-Location|sl)\s+(?:(?:--|-LiteralPath|-Path|\/d)\s+)?["']?$/.test(before) : false;
    const absolute = value.startsWith("/") || Boolean(check.windows && /^(?:[A-Za-z]:[\\/]|\\\\)/.test(value));
    let target: string | null = null;
    if (absolute) {
      if (/^\/+$/.test(value)) { if (!quoted[start] && /(?:^|\s)$/.test(before) && /^(?:\s|$|[;|&)])/.test(text.slice(start + word.length))) target = path.parse(path.resolve(value)).root; }
      else {
        target = path.resolve(value);
        const program = PROGRAMS.test(target) && (WRAPPER.test(before) || /#!\s*$/.test(before));
        if (program || DEVICES.test(target) || !plausible(target)) target = null;
      }
    } else if (/^~(?:[/\\]|$)/.test(value)) {
      if (value.length > 1 || !quoted[start] && /(?:^|\s)$/.test(before)) target = path.join(check.home, value.slice(1));
    } else if (/(?:^|[/\\])\.\.(?:[/\\]|$)/.test(value) || cd) {
      if (value !== "-" && !value.startsWith("$")) target = path.resolve(folders.at(-1)!, value);
    } else if (budget > 0 && /^[\w.@][^=:]*$/.test(value)) {
      // 작업 폴더 안에 있지만 밖을 가리키는 링크를 찾는다.
      budget -= 1;
      const inside = path.resolve(folders.at(-1)!, value);
      if (fs.existsSync(inside)) target = inside;
    }
    if (!target) continue;
    if (cd) folders[folders.length - 1] = target;
    found.push(target);
  }
  // 낱말이 너무 많아 다 보지 못했으면 밖을 건드리는 것으로 본다.
  if (budget <= 0) found.push(path.parse(path.resolve(check.cwd)).root);
  // 인자 없는 cd는 홈으로 간다.
  if (/(?:^|[;&|(\n])\s*cd\s*(?:$|[;&|)\n])/.test(text)) found.push(check.home);
  return found;
}

// apply_patch 본문은 바뀌는 내용이 아니라 파일 이름 줄만 본다.
function patchPaths(patch: string, cwd: string): string[] {
  return [...patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm)].map((match) => path.resolve(cwd, match[1]));
}

// 고치거나 새 명령을 실행하지 않고 읽기만 하는 명령인지 본다.
function readsOnly(command: string): boolean {
  return !/[>`]|\$\(|<\(/.test(command) && command.split(/&&|\|\||[;|\n]/).every((part) => !part.trim() || READ_COMMANDS.test(part.trim()));
}

// 도구 인자에서 경로와 명령을 찾아 가리키는 위치를 모은다.
function collect(value: unknown, key: string, check: OutsideCheck, state: { paths: string[]; reading: boolean }): void {
  const name = key.replace(/[_-]/g, "").toLowerCase();
  if (COMMAND_KEYS.has(name) && (typeof value === "string" || Array.isArray(value) && value.every((item) => typeof item === "string"))) {
    const command = typeof value === "string" ? value : (value as string[]).join(" ");
    if (/^\s*\*\*\* Begin Patch/.test(command)) state.paths.push(...patchPaths(command, check.cwd));
    else {
      state.reading &&= readsOnly(command);
      state.paths.push(...commandPaths(command, check));
    }
    return;
  }
  if (Array.isArray(value)) { for (const item of value.slice(0, 200)) collect(item, key, check, state); return; }
  const fields = record(value);
  if (fields) { for (const [child, item] of Object.entries(fields)) collect(item, child, check, state); return; }
  if (typeof value !== "string" || !value.trim()) return;
  if (/^(?:input|patch)$/.test(name) && /^\s*\*\*\* Begin Patch/.test(value)) { state.paths.push(...patchPaths(value, check.cwd)); return; }
  const globbing = name === "pattern" && /glob|find_by_name|file_search/i.test(check.tool);
  if (!PATH_KEYS.has(name) && !globbing) return;
  const text = nativePath(value.trim(), check.windows).replace(/^~(?=[/\\]|$)/, check.home);
  if (/^[a-z][a-z+.-]+:\/\//i.test(text) || /\n/.test(text)) return;
  if (globbing && !/^(?:\/|\.\.|[A-Za-z]:[\\/])/.test(text)) return;
  // MCP 도구의 path는 파일이 아닐 수 있어 이 컴퓨터에 실제로 있는 절대 경로만 본다.
  if (/^mcp_/.test(check.tool) && (!path.isAbsolute(text) || !fs.existsSync(text))) return;
  if (!READ_TOOLS.test(check.tool) || !DEVICES.test(text)) state.paths.push(path.resolve(check.cwd, text));
}

// 도구가 묻지 않아도 되는 폴더 밖에서 건드리는 위치를 실제 경로로 돌려준다.
export function outsidePaths(check: OutsideCheck): string[] {
  if (IGNORED_TOOLS.test(check.tool)) return [];
  const state = { paths: [] as string[], reading: true };
  const fields = record(check.input);
  const command = fields ? Object.keys(fields).some((key) => COMMAND_KEYS.has(key.replace(/[_-]/g, "").toLowerCase())) : false;
  // 문자열만 받는 도구는 내용이 명령이나 패치다.
  collect(check.input, typeof check.input === "string" ? "command" : "", check, state);
  // 명령과, 경로를 적지 않은 도구는 지금 폴더에서 일한다. CLI가 작업 폴더를 벗어나 있으면 이것도 밖이다.
  if (!check.tool.startsWith("mcp_") && (command || !state.paths.length)) state.paths.push(check.cwd);
  const reading = command ? state.reading : READ_TOOLS.test(check.tool);
  const real = (folders: string[] = []): string[] => folders.filter((folder) => folder && path.isAbsolute(folder)).map(realTarget);
  const roots = real(check.roots);
  const readRoots = reading ? [...real(check.readRoots), ...(check.readRoots ?? [])] : [];
  const outside = new Set<string>();
  for (const target of new Set(state.paths)) {
    const actual = realTarget(target);
    if (roots.some((root) => isWithin(root, actual, check.windows)) || readRoots.some((root) => isWithin(root, target, check.windows) || isWithin(root, actual, check.windows))) continue;
    outside.add(actual);
  }
  return [...outside];
}
