import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { KeyedQueue } from "./keyed-queue";
import { TextError } from "./text-error";
import { killProcessTree } from "./windows-command";

const execute = promisify(execFile);
const writes = new KeyedQueue();

// 저장소 파일을 바꾸는 명령. 사용자가 정한 변환(git-crypt 등)이 빠지면 잘못된 내용이 커밋되므로 변환 설정을 그대로 둔다.
const WRITE_COMMANDS = new Set(["add", "apply", "checkout", "clean", "commit", "fetch", "merge", "push", "restore", "switch", "worktree"]);
// 작업 폴더의 파일을 읽지 않아 변환을 실행할 일이 없는 명령. 여기에 없으면 막는다. write-tree처럼 뜻밖의 명령도 방금 바뀐 파일은 다시 읽는다.
const HISTORY_COMMANDS = new Set(["branch", "bundle", "commit-tree", "config", "for-each-ref", "init", "log", "merge-base", "remote", "rev-list", "rev-parse", "show", "update-ref"]);
// 사용자가 화면에서 직접 누르는 명령만 저장소의 훅을 실행한다.
const HOOK_COMMANDS = new Set(["commit", "push"]);
// 작업 폴더의 파일을 읽을 때 저장소 설정에 적힌 명령을 실행하는 설정들
const FILTER_KEYS = /^(?:filter\.[^]*\.(?:clean|smudge|process)|lfs\.(?:extension\.[^]*\.(?:clean|smudge)|customtransfer\.[^]*\.path))$/;
// 원격과 주고받을 때 실행할 명령을 정하는 설정들
const TRANSPORT_KEYS = /^(?:core\.(?:sshcommand|gitproxy|askpass)|credential\.(?:[^]*\.)?helper|remote\.[^]*\.(?:uploadpack|receivepack|vcs)|protocol\.(?:[^]*\.)?allow)$/;
// 그 가운데 git-lfs도 읽어 실행하는 것. git-lfs는 GIT_ALLOW_PROTOCOL을 따르지 않으므로 접속하지 않을 때는 직접 비운다.
const TRANSPORT_PROGRAMS = /^(?:core\.(?:sshcommand|gitproxy|askpass)|credential\.(?:[^]*\.)?helper)$/;
// 합칠 커밋의 서명을 확인하는 프로그램. 저장소에 적힌 것은 믿지 않고 확인 실패로 다룬다.
const SIGNATURE_KEYS = /^gpg\.(?:[^]*\.)?program$/;
// Git이 원래 아는 접속 방식. 이 밖의 주소는 `git-remote-이름` 프로그램을 실행한다.
const KNOWN_PROTOCOLS = "file:git:http:https:ssh";
// 저장소의 파일을 읽지 않는 명령
const PLAIN_COMMANDS = new Set(["config", "init"]);
// 널리 쓰는 도구가 설치할 때 적는 모양 그대로만 저장소 설정에서도 허용한다. 같은 도구라도 다른 하위 명령은 원격에 접속하거나 저장소를 바꾼다.
const KNOWN_FILTER = /^(?:git-lfs (?:clean -- %f|smudge (?:--skip )?-- %f|filter-process(?: --skip)?)|"?git-crypt"? (?:clean|smudge)(?: --key-name=[\w-]+)?)$/;

export interface GitOptions { timeout?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv; isolateFilters?: boolean; input?: string | Buffer; encoding?: BufferEncoding }

// `-c 값`, `--literal-pathspecs`처럼 앞에 붙는 옵션을 건너뛰고 실제 명령의 위치를 찾는다.
function commandIndex(args: string[]): number {
  let index = 0;
  while (index < args.length && args[index].startsWith("-")) index += args[index] === "-c" || args[index] === "-C" ? 2 : 1;
  return index;
}

// 저장소에 적힌 설정의 이름과 값. 이름은 바이트 그대로 견주게 latin1로 읽는다. UTF-8이 아닌 이름은 Git의 이름 찾기나 환경 변수로는 다룰 수 없다.
async function localSettings(cwd: string, env: NodeJS.ProcessEnv): Promise<Array<[string, string]>> {
  const { stdout } = await execute("git", ["config", "--list", "--show-scope", "--includes", "-z"], { cwd, env, timeout: 10_000, maxBuffer: 5 * 1024 * 1024, encoding: "latin1" });
  const parts = stdout.split("\0");
  return parts.flatMap((scope, index) => {
    if (index % 2 || !["local", "worktree"].includes(scope)) return [];
    const [key, ...value] = parts[index + 1].split("\n"); return [[key, value.join("\n")] as [string, string]];
  });
}

// 저장소에 적혀 있어 조회와 사본 만들기에서 끄는 변환의 이름. 이 변환을 쓰는 파일은 커밋될 때와 다른 내용(암호화 전 평문 등)으로 읽힌다.
export async function blockedFilters(cwd: string): Promise<Set<string>> {
  const local = await localSettings(cwd, process.env);
  return new Set(local.flatMap(([key, value]) => { const name = key.match(/^filter\.([^]*)\.(?:clean|process)$/)?.[1]; return name !== undefined && !KNOWN_FILTER.test(value) ? [name] : []; }));
}

// latin1로 읽은 설정 이름을 환경 변수로 넘길 글자로 바꾼다. UTF-8이 아니면 덮어쓸 수 없으므로 멈춘다.
function settingName(key: string): string {
  const name = Buffer.from(key, "latin1").toString("utf8");
  if (Buffer.from(name, "utf8").toString("latin1") !== key) throw new TextError("저장소의 .git/config에 글자가 깨진 이름으로 실행할 명령이 적혀 있어 Git을 실행하지 않았습니다. 받은 폴더라면 믿을 수 있는지 확인하고 그 설정을 지워 주세요.");
  return name;
}

// 저장소가 스스로 정한 명령을 실행하지 않게 한다. 사용자의 전역 설정은 그대로 둔다.
async function safeEnvironment(cwd: string, base: NodeJS.ProcessEnv, command: string, isolate: boolean): Promise<NodeJS.ProcessEnv> {
  const local = await localSettings(cwd, base); const settings: Array<[string, string]> = [];
  const replace = (key: string, value: string): void => { settings.push([settingName(key), value]); };
  for (const [key, value] of local) {
    if (SIGNATURE_KEYS.test(key)) replace(key, "false");
    if (!isolate || !FILTER_KEYS.test(key) || KNOWN_FILTER.test(value)) continue;
    replace(key, ""); if (key.startsWith("filter.")) replace(key.replace(/\.[^.]+$/, ".required"), "false");
  }
  // 읽기만 하는 명령은 원격에 접속하지 않는다. 일부 파일을 받지 않은 저장소(partial clone)는 보기만 해도 Git이 적힌 주소에서 받아 온다.
  // 묶음 파일을 가져올 때는 파일만 읽는다. 작업 폴더를 바꾸는 명령은 빠진 파일을 받아야 할 수 있어 저장소에 접속 명령이 적혀 있지 않을 때만 접속한다.
  const offline = isolate || command === "fetch" || !WRITE_COMMANDS.has(command) || local.some(([key]) => TRANSPORT_KEYS.test(key));
  if (offline) for (const [key] of local) if (TRANSPORT_PROGRAMS.test(key)) replace(key, "");
  // 조회할 때 git-lfs는 큰 파일을 받지 않고 가리키는 글만 준다.
  const network = { GIT_ALLOW_PROTOCOL: command === "fetch" ? "file" : offline ? "none" : KNOWN_PROTOCOLS, ...(offline ? { GIT_NO_LAZY_FETCH: "1" } : {}), ...(isolate ? { GIT_LFS_SKIP_SMUDGE: "1" } : {}) };
  return withSettings({ ...base, ...network }, settings);
}

// 저장소 설정보다 앞서는 값을 환경 변수로 더한다.
function withSettings(base: NodeJS.ProcessEnv, settings: Array<[string, string]>): NodeJS.ProcessEnv {
  if (!settings.length) return base;
  const start = Number(base.GIT_CONFIG_COUNT) || 0;
  return { ...base, GIT_CONFIG_COUNT: String(start + settings.length), ...Object.fromEntries(settings.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${start + index}`, key], [`GIT_CONFIG_VALUE_${start + index}`, value]])) };
}

// 자동 정리(gc)도 저장소에 적힌 명령을 실행할 수 있어, 사용자가 누른 커밋과 푸시에서만 한다. 하위 모듈은 그 안의 설정으로 돌기 때문에 함께 바꾸거나 가져오지 않는다.
const ALWAYS_OFF = { "core.fsmonitor": "false", "log.showSignature": "false", "diff.submodule": "short", "core.alternateRefsCommand": "true" };
const AUTOMATIC_OFF = { "core.hooksPath": "/dev/null", "maintenance.auto": "false", "gc.auto": "0", "submodule.recurse": "false", "fetch.recurseSubmodules": "false" };

// gh가 부르는 git status는 하위 모듈 안까지 들어가 그 모듈에 적힌 변환을 실행하고, WAM이 붙이는 옵션도 받지 않는다. 설정으로 들어가지 않게 한다.
// 저장소의 .git/config와 .gitmodules에 모듈별로 적은 값이 기본값보다 앞서므로 그 이름도 모두 덮는다. .gitmodules는 파일이 없으면 색인과 커밋에서 읽힌다.
async function ignoreSubmodules(cwd: string, env: NodeJS.ProcessEnv): Promise<Array<[string, string]>> {
  const read = (args: string[]): Promise<string> => execute("git", args, { cwd, env, timeout: 10_000, maxBuffer: 5 * 1024 * 1024, encoding: "latin1" }).then(({ stdout }) => stdout, () => "");
  const top = Buffer.from(await read(["rev-parse", "--show-toplevel"]), "latin1").toString("utf8").replace(/\r?\n$/, "");
  const sources = top ? [["--file", path.join(top, ".gitmodules")], ["--blob", ":.gitmodules"], ["--blob", "HEAD:.gitmodules"]] : [];
  const names = await Promise.all([[], ...sources].map((source) => read(["config", ...source, "--name-only", "-z", "--get-regexp", "^submodule\\..*\\.ignore$"])));
  return [["diff.ignoreSubmodules", "dirty"], ...[...new Set(names.flatMap((text) => text.split("\0").filter(Boolean)))].map((key): [string, string] => [settingName(key), "dirty"])];
}

// gh가 안에서 부르는 Git에도 같은 제한을 건다. PR 만들기는 상태를 읽고, 머지는 브랜치를 바꾸고 받아 온다.
export async function ghEnvironment(cwd: string, args: string[], base: NodeJS.ProcessEnv = process.env): Promise<NodeJS.ProcessEnv> {
  const writes = ["pr merge", "pr checkout", "repo clone", "repo create"].includes(args.slice(0, 2).join(" "));
  const safe = withSettings(await safeEnvironment(cwd, base, writes ? "merge" : "status", !writes), Object.entries({ ...ALWAYS_OFF, ...AUTOMATIC_OFF }));
  // 색인을 읽기만 해도 core.fsmonitor가 실행되므로 위 제한을 건 환경으로 읽는다.
  return withSettings(safe, await ignoreSubmodules(cwd, safe));
}

// Git에 넘길 인자와 환경. 조회나 자동 작업만으로 저장소의 설정·훅에 적힌 명령이 실행되지 않게 한다.
export async function gitInvocation(cwd: string, args: string[], options: Pick<GitOptions, "env" | "isolateFilters"> = {}): Promise<{ args: string[]; env: NodeJS.ProcessEnv }> {
  const at = commandIndex(args); const command = args[at] ?? "";
  const guards = Object.entries({ ...ALWAYS_OFF, ...(HOOK_COMMANDS.has(command) ? {} : AUTOMATIC_OFF) }).flatMap(([key, value]) => ["-c", `${key}=${value}`]);
  // 하위 모듈 안은 그 모듈의 설정으로 검사하므로 들어가지 않는다. 가리키는 커밋이 바뀐 것은 번호로만 보인다(diff.submodule).
  const flags = command === "status" ? ["--ignore-submodules=dirty"] : command === "diff" ? ["--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty"] : ["show", "log"].includes(command) ? ["--no-ext-diff", "--no-textconv"] : command === "fetch" ? ["--no-recurse-submodules"] : [];
  const base = options.env ?? process.env;
  const isolate = options.isolateFilters ?? !(WRITE_COMMANDS.has(command) || HISTORY_COMMANDS.has(command));
  const trusted = HOOK_COMMANDS.has(command) || PLAIN_COMMANDS.has(command);
  return { args: [...guards, ...args.slice(0, at + 1), ...flags, ...args.slice(at + 1)], env: trusted ? base : await safeEnvironment(cwd, base, command, isolate) };
}

// 이 폴더가 가리키는 저장소가 정말 이 폴더의 것인지 본다. `.git`이나 그 안의 commondir에 옆 저장소를 적어 두면 Git은 그 저장소를 고친다.
async function ownsRepository(cwd: string): Promise<string | null> {
  const [top, gitDir, common, extra] = (await runGitCommand(cwd, ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"])).stdout.replace(/\r?\n$/, "").split(/\r?\n/);
  if (!common || extra !== undefined) return null;
  const real = fs.realpathSync.native; const dot = path.join(top, ".git"); const [actual, shared] = [real(gitDir), real(path.resolve(cwd, common))];
  // 연결된 worktree는 원래 저장소의 기록이 이 폴더를 되가리킨다. Git 2.48부터는 상대 경로로도 적는다.
  if (actual !== shared) return path.dirname(actual) === path.join(shared, "worktrees") && real(path.resolve(actual, fs.readFileSync(path.join(actual, "gitdir"), "utf8").trim())) === real(dot) ? shared : null;
  const kind = fs.lstatSync(dot);
  if (kind.isDirectory()) return real(dot) === actual ? shared : null;
  if (!kind.isFile()) return null;
  // 하위 모듈은 저장소의 core.worktree가 이 폴더를 되가리킨다.
  const back = (await runGitCommand(cwd, ["config", "--file", path.join(actual, "config"), "core.worktree"]).catch(() => null))?.stdout.trim();
  return back && real(path.resolve(actual, back)) === real(top) ? shared : null;
}

// worktree 기록을 정리하거나 새로 만들어도 이 저장소만 바뀌는지 본다. 기록에 링크가 있으면 Git은 가리키는 곳을 기록으로 보고 `worktree prune`에서 지운다.
export async function hasPlainWorktreeRecords(cwd: string): Promise<boolean> {
  const gitDir = await ownsRepository(cwd).catch(() => null);
  if (!gitDir) return false;
  const records = path.join(gitDir, "worktrees");
  const kind = fs.lstatSync(records, { throwIfNoEntry: false });
  return !kind || kind.isDirectory() && fs.readdirSync(records, { withFileTypes: true }).every((entry) => !entry.isSymbolicLink());
}

// 원격 주소에 적힌 계정·토큰을 뺀다. 조회 화면은 일반 회원도 본다.
export function withoutUrlSecrets(text: string): string {
  return text.replace(/(\w:\/\/)[^/\s]*@/g, "$1").replace(/(\w:\/\/[^\s?#]*)[?#]\S*/g, "$1");
}

// 실패한 명령의 오류에서 원격 주소의 계정·토큰을 뺀다. 화면에는 message와 출력이, 서버 기록에는 stack까지 나간다(#431).
export function withoutFailureSecrets(error: unknown, keys = ["message", "stack", "cmd", "stderr", "stdout"]): unknown {
  const failure = error as Record<string, unknown>;
  if (error instanceof Error) for (const key of keys) if (typeof failure[key] === "string") failure[key] = withoutUrlSecrets(failure[key]);
  return error;
}

// 시간이나 출력이 한도를 넘어 Git을 끊을 때 하위 프로세스까지 끝낸다. 윈도우의 git.exe는 진짜 Git을 따로 띄우는 껍데기라,
// 껍데기만 끝내면 훅을 기다리던 Git이 실패로 알린 뒤에도 커밋을 만든다. 그때는 임시 색인을 이미 지워 모든 파일을 지우는 커밋이 된다.
export function killWholeGit(child: ChildProcess): void {
  if (process.platform !== "win32") return;
  const kill = child.kill.bind(child);
  child.kill = (signal) => { killProcessTree(child.pid, () => kill(signal)); return true; };
}

// WAM의 모든 Git 실행이 거치는 함수
export async function runGitCommand(cwd: string, args: string[], options: GitOptions = {}): Promise<{ stdout: string; stderr: string }> {
  try {
    const call = await gitInvocation(cwd, args, options);
    const running = execute("git", call.args, { cwd, env: call.env, timeout: options.timeout ?? 30_000, maxBuffer: options.maxBuffer ?? 5 * 1024 * 1024, encoding: options.encoding ?? "utf8" });
    killWholeGit(running.child);
    if (options.input !== undefined) {
      // 다 읽기 전에 Git이 끝나면 쓰기 오류가 난다. 실패한 이유는 Git의 종료 결과로 알린다.
      running.child.stdin?.on("error", () => undefined);
      running.child.stdin?.end(options.input);
    }
    return await running;
  } catch (error) {
    // `diff --no-index`는 차이가 있으면 실패로 끝나고 출력이 곧 파일 내용이라 고치지 않는다.
    throw withoutFailureSecrets(error, args[commandIndex(args)] === "diff" ? ["message", "stack", "cmd", "stderr"] : undefined);
  }
}

// 같은 작업 폴더의 파일과 색인을 바꾸는 일을 온 차례대로 하나씩 한다. 하위 폴더나 링크로 열어도 같은 저장소면 함께 기다린다(#431).
export async function inRepositoryTurn<T>(cwd: string, task: () => Promise<T>): Promise<T> {
  const gitDir = (await runGitCommand(cwd, ["rev-parse", "--absolute-git-dir"])).stdout.replace(/\r?\n$/, "");
  return writes.run(fs.realpathSync.native(gitDir), task);
}

// 폴더나 그 위에 .git이 있는지 본다. Git의 안내 글은 서버 언어에 따라 달라져 글로만 판단하지 않는다.
function hasGitMarker(folder: string): boolean {
  for (let current = path.resolve(folder); ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, ".git"))) return true;
    if (current === path.dirname(current)) return false;
  }
}

// Git 조회를 하되, 저장소가 아닌 폴더라서 실패했으면 null을 돌려준다. 다른 실패는 그대로 알린다(#160).
export async function unlessOutsideRepository<T>(cwd: string, read: () => Promise<T>): Promise<T | null> {
  try { return await read(); } catch (error) {
    const { message = "", stderr = "" } = error as { message?: string; stderr?: string };
    if (/not a git repository \(or any/i.test(`${message}\n${stderr}`) || fs.existsSync(cwd) && !hasGitMarker(cwd)) return null;
    throw error;
  }
}
