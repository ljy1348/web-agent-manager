import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);

// 저장소 파일을 바꾸는 명령. 사용자가 정한 변환(git-crypt 등)이 빠지면 잘못된 내용이 커밋되므로 변환 설정을 그대로 둔다.
const WRITE_COMMANDS = new Set(["add", "apply", "checkout", "clean", "commit", "fetch", "merge", "push", "restore", "switch", "worktree"]);
// 작업 폴더의 파일을 읽지 않아 변환을 실행할 일이 없는 명령. 여기에 없으면 막는다. write-tree처럼 뜻밖의 명령도 방금 바뀐 파일은 다시 읽는다.
const HISTORY_COMMANDS = new Set(["branch", "bundle", "commit-tree", "config", "for-each-ref", "init", "log", "merge-base", "remote", "rev-list", "rev-parse", "show", "update-ref"]);
// 사용자가 화면에서 직접 누르는 명령만 저장소의 훅을 실행한다.
const HOOK_COMMANDS = new Set(["commit", "push"]);
// 작업 폴더의 파일을 읽을 때 저장소 설정에 적힌 명령을 실행하는 설정들
const FILTER_KEYS = "^(filter\\..*\\.(clean|smudge|process)|lfs\\.(extension\\..*\\.(clean|smudge)|customtransfer\\..*\\.path))$";
// 원격과 주고받을 때 실행할 명령을 정하는 설정들. 빠진 파일이 있는 저장소(partial clone)는 보기만 해도 Git이 원격에서 받아 온다.
const TRANSPORT_KEYS = "^(core\\.(sshcommand|gitproxy|askpass)|credential\\.(.*\\.)?helper|remote\\..*\\.(uploadpack|receivepack|vcs)|protocol\\.(.*\\.)?allow)$";
// 합칠 커밋의 서명을 확인하는 프로그램. 저장소에 적힌 것은 믿지 않고 확인 실패로 다룬다.
const SIGNATURE_KEYS = "^gpg\\.(.*\\.)?program$";
// 사용자가 화면에서 눌러 원격에 올리는 명령과, 저장소의 파일을 읽지 않는 명령. 저장소에 적힌 원격 설정을 그대로 쓴다.
const UNGUARDED_COMMANDS = new Set(["push", "config", "init"]);
// 널리 쓰는 도구가 설치할 때 적는 모양 그대로만 저장소 설정에서도 허용한다.
const KNOWN_FILTER = /^"?git-(?:lfs|crypt)"? [a-z-]+(?: --key-name=[\w-]+| --skip)?(?: -- %f)?$/;

export interface GitOptions { timeout?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv; isolateFilters?: boolean; input?: string }

// `-c 값`, `--literal-pathspecs`처럼 앞에 붙는 옵션을 건너뛰고 실제 명령의 위치를 찾는다.
function commandIndex(args: string[]): number {
  let index = 0;
  while (index < args.length && args[index].startsWith("-")) index += args[index] === "-c" || args[index] === "-C" ? 2 : 1;
  return index;
}

// 저장소가 스스로 정한 명령을 실행하지 않게 한다. 변환 명령은 비우고, 원격과 주고받는 명령이 적혀 있으면 원격에 접속하지 않는다. 사용자의 전역 설정은 그대로 둔다.
async function withoutLocalCommands(cwd: string, base: NodeJS.ProcessEnv, keys: string[]): Promise<NodeJS.ProcessEnv> {
  const { stdout } = await execute("git", ["config", "--show-scope", "--includes", "-z", "--get-regexp", keys.join("|")], { cwd, env: base, timeout: 10_000 })
    .catch((error: { code?: unknown }) => { if (error.code === 1) return { stdout: "" }; throw error; });
  const parts = stdout.split("\0"); const settings: Array<[string, string]> = []; let offline = false;
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const [key, ...value] = parts[index + 1].split("\n");
    if (!["local", "worktree"].includes(parts[index])) continue;
    if (key.startsWith("gpg.")) { settings.push([key, "false"]); continue; }
    if (!/^(filter|lfs)\./.test(key)) { offline = true; continue; }
    if (KNOWN_FILTER.test(value.join("\n"))) continue;
    settings.push([key, ""]);
    if (key.startsWith("filter.")) settings.push([key.replace(/\.[^.]+$/, ".required"), "false"]);
  }
  const start = Number(base.GIT_CONFIG_COUNT) || 0;
  const safe = offline ? { ...base, GIT_ALLOW_PROTOCOL: "none" } : base;
  return settings.length ? { ...safe, GIT_CONFIG_COUNT: String(start + settings.length), ...Object.fromEntries(settings.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${start + index}`, key], [`GIT_CONFIG_VALUE_${start + index}`, value]])) } : safe;
}

// Git에 넘길 인자와 환경. 조회나 자동 작업만으로 저장소의 설정·훅에 적힌 명령이 실행되지 않게 한다.
export async function gitInvocation(cwd: string, args: string[], options: Pick<GitOptions, "env" | "isolateFilters"> = {}): Promise<{ args: string[]; env: NodeJS.ProcessEnv }> {
  const at = commandIndex(args); const command = args[at] ?? "";
  const guards = ["-c", "core.fsmonitor=false", "-c", "log.showSignature=false", "-c", "diff.submodule=short", "-c", "core.alternateRefsCommand=true", ...HOOK_COMMANDS.has(command) ? [] : ["-c", "core.hooksPath=/dev/null"]];
  // 하위 모듈 안은 그 모듈의 설정으로 검사하므로 들어가지 않는다. 가리키는 커밋이 바뀐 것은 번호로만 보인다(diff.submodule).
  const flags = command === "status" ? ["--ignore-submodules=dirty"] : command === "diff" ? ["--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty"] : ["show", "log"].includes(command) ? ["--no-ext-diff", "--no-textconv"] : [];
  const base = options.env ?? process.env;
  const isolate = options.isolateFilters ?? !(WRITE_COMMANDS.has(command) || HISTORY_COMMANDS.has(command));
  return { args: [...guards, ...args.slice(0, at + 1), ...flags, ...args.slice(at + 1)], env: UNGUARDED_COMMANDS.has(command) ? base : await withoutLocalCommands(cwd, base, [TRANSPORT_KEYS, ...isolate ? [FILTER_KEYS] : [], ...HOOK_COMMANDS.has(command) ? [] : [SIGNATURE_KEYS]]) };
}

// WAM의 모든 Git 실행이 거치는 함수
export async function runGitCommand(cwd: string, args: string[], options: GitOptions = {}): Promise<{ stdout: string; stderr: string }> {
  const call = await gitInvocation(cwd, args, options);
  const running = execute("git", call.args, { cwd, env: call.env, timeout: options.timeout ?? 30_000, maxBuffer: options.maxBuffer ?? 5 * 1024 * 1024 });
  if (options.input !== undefined) {
    // 다 읽기 전에 Git이 끝나면 쓰기 오류가 난다. 실패한 이유는 Git의 종료 결과로 알린다.
    running.child.stdin?.on("error", () => undefined);
    running.child.stdin?.end(options.input);
  }
  return running;
}
