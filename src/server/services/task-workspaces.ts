import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PROJECT_INSTRUCTION_FILES } from "../core/instruction-files";
import type { AppDatabase } from "../core/database";
import { blockedFilters, runGitCommand } from "../core/git-command";
import { SNAPSHOT_EXCLUDES } from "../core/secret-files";
import { ATTACHMENTS_DIRNAME } from "./chat-prompt";
import type { GitWorkspaceService } from "./git-workspaces";
import { legacyBundle, requireSpace, withBundleFile, type BundleStore } from "./code-bundles";
import { resolveMatchingProject } from "./remote-delegation";
import { TextError, errorValue } from "../core/text-error";
import { phrase } from "../../shared/i18n";

const GIT_TIMEOUT_MS = 120_000;
const LONG_GIT_TIMEOUT_MS = 30 * 60_000;
// 상대가 이미 가진 커밋을 찾을 때 보여 줄 최근 커밋 수.
const KNOWN_COMMIT_LIMIT = 300;
const COMMIT = /^[0-9a-f]{40,64}$/;
// .gitignore가 없는 폴더에서도 담지 않는, 설치된 의존성
const DEPENDENCY_FOLDERS = ["node_modules", "__pycache__", ".venv"];

// 나눠 맡긴 작업이 쓰는 브랜치 이름. 다른 컴퓨터가 보낸 이름도 이 형식만 받는다.
const TASK_BRANCH = /^wam\/[0-9a-f]{8}\/[a-z0-9][a-z0-9-]{0,49}$/;
export function assertTaskBranch(value: unknown): string {
  if (typeof value !== "string" || !TASK_BRANCH.test(value)) throw new TextError("작업 브랜치 이름이 올바르지 않습니다.");
  return value;
}
export function assertCommit(value: unknown): string {
  if (typeof value !== "string" || !COMMIT.test(value)) throw new TextError("커밋 번호가 올바르지 않습니다.");
  return value;
}

// Git이 없는 폴더를 검사하는 자리(#335). WAM의 폴더에 Git 기록만 두고, 작업 폴더로는 사용자의 폴더를 가리킨다. 커밋이 없는 저장소처럼 보인다.
// 이 자리의 경로를 받은 쪽만 저장소로 본다. 사용자의 폴더에는 아무것도 만들지 않고, 같은 폴더를 쓰는 다른 기능도 달라지지 않는다.
const OUTSIDE_DAYS = 30;
const TARGET_FILE = "wam-folder";
export function outsideFolder(place: string): string | null {
  try { return fs.readFileSync(path.join(place, ".git", TARGET_FILE), "utf8"); } catch { return null; }
}
// 그 자리에서 Git을 실행할 곳과 환경변수
function gitPlace(cwd: string): { cwd: string; env: NodeJS.ProcessEnv } {
  const folder = outsideFolder(cwd);
  return folder ? { cwd: folder, env: { GIT_DIR: path.join(cwd, ".git"), GIT_WORK_TREE: folder } } : { cwd, env: {} };
}

// 검사할 폴더의 Git 자리. 저장소면 그 폴더 그대로고, Git이 없으면 root에 자리를 준비한다. separate는 그 안에 따로 있어 담지 못하는 저장소의 이름이다.
// 같은 폴더를 함께 준비하면 설정 파일의 잠금이 부딪히므로 하나로 합친다.
export interface ScanPlace { cwd: string; separate: string[] }
const preparing = new Map<string, Promise<ScanPlace>>();
export function scanPlace(workspace: string, root: string): Promise<ScanPlace> {
  const running = preparing.get(workspace);
  if (running) return running;
  const task = createScanPlace(workspace, root).finally(() => { preparing.delete(workspace); });
  preparing.set(workspace, task);
  return task;
}

async function createScanPlace(workspace: string, root: string): Promise<ScanPlace> {
  const folder = fs.realpathSync.native(workspace);
  for (let place = folder; ; place = path.dirname(place)) { if (fs.existsSync(path.join(place, ".git"))) return { cwd: workspace, separate: [] }; if (place === path.dirname(place)) break; }
  if (await git(folder, ["rev-parse", "--git-dir"]).catch(() => null)) return { cwd: workspace, separate: [] };
  const place = path.join(root, crypto.createHash("sha256").update(folder).digest("hex").slice(0, 32)); const directory = path.join(place, ".git");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  // 기록은 언제든 다시 만들 수 있다. 오래 쓰지 않은 폴더의 것은 치운다.
  fs.utimesSync(place, new Date(), new Date());
  for (const name of fs.readdirSync(root)) { const old = path.join(root, name); if (Date.now() - fs.statSync(old).mtimeMs > OUTSIDE_DAYS * 86_400_000) fs.rmSync(old, { recursive: true, force: true }); }
  fs.writeFileSync(path.join(directory, TARGET_FILE), folder);
  await git(place, ["init", "--quiet"]); await git(place, ["config", "core.longpaths", "true"]);
  const exclude = path.join(directory, "info", "exclude"); const base = [...DEPENDENCY_FOLDERS.map((name) => `${name}/`), `${ATTACHMENTS_DIRNAME}/`];
  // 추적하지 않는 폴더 이름이 /로 끝나면 따로 만든 저장소다.
  const found = (await rawGit(place, ["ls-files", "--others", "-z", "--exclude-per-directory=.gitignore", ...base.map((item) => `--exclude=${item}`)])).split("\0").filter((item) => item.endsWith("/"));
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  fs.writeFileSync(exclude, Buffer.from(`${[...base, ...found.map((item) => `/${item.replace(/[\\*?[\]!# ]/g, "\\$&")}`)].join("\n")}\n`, "latin1"));
  return { cwd: place, separate: found.map((item) => fileName(item.slice(0, -1))) };
}

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, isolateFilters?: boolean, input?: string | Buffer): Promise<string> { return (await rawGit(cwd, args, env, isolateFilters, input, "utf8")).trim(); }

// Git의 출력을 바이트 그대로(latin1) 읽는다. 파일 이름이 UTF-8이 아닐 수 있는 목록에 쓰고, 이름은 fileName으로 바꾼다.
async function rawGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv, isolateFilters?: boolean, input?: string | Buffer, encoding: BufferEncoding = "latin1", timeout = GIT_TIMEOUT_MS): Promise<string> {
  const place = gitPlace(cwd);
  try {
    return (await runGitCommand(place.cwd, ["-c", "core.quotePath=false", ...args], { env: { ...process.env, ...place.env, ...env }, isolateFilters, input, encoding, timeout, maxBuffer: 20 * 1024 * 1024 })).stdout;
  } catch (error) {
    const detail = error as { stderr?: string; message?: string };
    throw new Error((detail.stderr && Buffer.from(detail.stderr, encoding).toString("utf8").trim().slice(0, 1_000)) || detail.message || phrase("Git 명령을 실행하지 못했습니다."));
  }
}

// 바이트 그대로 읽은 파일 이름을 글자로 바꾼다. UTF-8이 아니거나 줄바꿈이 든 이름은 Git처럼 `"\272\361.txt"`로 적어, 깨진 글자로 바뀌어 다른 파일이 되는 일을 막는다.
function fileName(raw: string): string {
  const bytes = Buffer.from(raw, "latin1"); const text = bytes.toString("utf8");
  if (!/^"|[\r\n]/.test(text) && Buffer.from(text, "utf8").equals(bytes)) return text;
  return `"${raw.replace(/["\\]|[^\x20-\x7e]/g, (letter) => /["\\]/.test(letter) ? `\\${letter}` : `\\${letter.charCodeAt(0).toString(8).padStart(3, "0")}`)}"`;
}

// fileName이 바꾼 이름을 원래 바이트로 되돌린다.
function nameBytes(name: string): Buffer {
  return /^".*"$/s.test(name) ? Buffer.from(name.slice(1, -1).replace(/\\([0-7]{3}|["\\])/g, (_all, code: string) => code.length === 3 ? String.fromCharCode(parseInt(code, 8)) : code), "latin1") : Buffer.from(name, "utf8");
}
// 폴더 안의 파일인지 견줄 때 쓰는 원래 이름(latin1). 바꿔 적은 이름은 앞뒤에 따옴표가 붙어 폴더 이름과 바로 견줄 수 없다.
export const rawName = (name: string): string => nameBytes(name).toString("latin1");
const filePath = (top: string, name: string): Buffer => Buffer.concat([Buffer.from(`${outsideFolder(top) ?? top}${path.sep}`), nameBytes(name)]);

// 임시 인덱스의 파일을 바꿀 때 넘길 글. value는 "모드 내용번호"다.
const indexInput = (items: Array<{ file: string; value: string }>): Buffer => Buffer.concat(items.map(({ file, value }) => Buffer.concat([Buffer.from(`${value}\t`), nameBytes(file), Buffer.from("\0")])));

// 작업 폴더의 현재 커밋. Git 저장소가 아니거나 커밋이 없으면 null이다.
export async function headCommit(cwd: string, ref = "HEAD"): Promise<string | null> {
  return git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]).catch(() => null);
}

// 같은 저장소의 브랜치와 작업 폴더. id는 브랜치 이름이고, 브랜치가 없는 작업 폴더는 그 경로다(#262).
export interface CodePlace { id: string; branch: string | null; folder: string | null; committedAt: string | null; current: boolean }
export async function codePlaces(cwd: string): Promise<CodePlace[]> {
  const outside = outsideFolder(cwd);
  if (outside) return [{ id: outside, branch: null, folder: cwd, committedAt: null, current: true }];
  // 윈도우의 Git은 C:/로 적어, 같은 폴더를 둘로 보지 않게 C:\ 모양으로 맞춘다.
  const [top, trees, refs] = await Promise.all([
    git(cwd, ["rev-parse", "--show-toplevel"]).then(path.normalize), git(cwd, ["worktree", "list", "--porcelain", "-z"]),
    git(cwd, ["for-each-ref", "--sort=-committerdate", "--format=%(refname) %(committerdate:iso-strict)", "refs/heads"]),
  ]);
  const folders = trees.split("\0\0").map((block) => block.split("\0")).flatMap((lines) => {
    const value = (name: string): string | null => lines.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1) ?? null;
    const folder = value("worktree");
    return folder && !lines.includes("bare") && fs.existsSync(folder) ? [{ folder: path.normalize(folder), branch: value("branch"), head: value("HEAD") }] : [];
  });
  const branches = refs.split("\n").filter(Boolean).map((line) => {
    const [ref, committedAt] = line.split(" "); const branch = ref.replace("refs/heads/", ""); const folder = folders.find((item) => item.branch === ref)?.folder ?? null;
    return { id: branch, branch, folder, committedAt, current: folder === top };
  });
  const detached = await Promise.all(folders.filter((item) => !item.branch).map(async ({ folder }) => ({ id: folder, branch: null, folder, committedAt: await git(folder, ["log", "-1", "--format=%cI"]).catch(() => null), current: folder === top })));
  return [...detached, ...branches].sort((left, right) => Number(right.current) - Number(left.current) || Date.parse(right.committedAt ?? "") - Date.parse(left.committedAt ?? ""));
}

// 이름이나 경로로 같은 저장소의 코드를 찾는다. 에이전트가 적은 값도 받으므로 목록에 없는 폴더는 받지 않는다.
export async function findCode(cwd: string, wanted: string): Promise<CodePlace | null> {
  const name = wanted.trim().replace(/^`|`$/g, "").replace(/^refs\/heads\//, "");
  if (!name) return null;
  const places = await codePlaces(cwd);
  let folder = name; try { folder = fs.realpathSync(name); } catch { /* 경로가 아니면 이름으로만 찾는다. */ }
  return places.find((item) => item.id === name) ?? (path.isAbsolute(name) ? places.find((item) => item.folder && fs.realpathSync(item.folder) === folder) : undefined) ?? null;
}

// 커밋하지 않은 파일 목록. WAM이 넣은 첨부와 로컬 지침은 작업 결과가 아니라 뺀다.
export async function uncommittedFiles(cwd: string): Promise<string[]> {
  const output = await git(cwd, ["status", "--porcelain", "-z", "--no-renames"]);
  return output.split("\0").filter(Boolean).map((line) => ({ untracked: line.startsWith("??"), file: line.replace(/^.{2} ?/, "") }))
    .filter(({ untracked, file }) => !(untracked && (file.startsWith(`${ATTACHMENTS_DIRNAME}/`) || (PROJECT_INSTRUCTION_FILES as readonly string[]).includes(file)))).map(({ file }) => file);
}

// 브랜치를 현재 작업 폴더에 합친다. 충돌하면 되돌리고 충돌한 파일을 알려 준다.
export async function mergeBranch(cwd: string, branch: string, message: string): Promise<{ conflicts: string[] }> {
  const identity = await git(cwd, ["config", "user.email"]).catch(() => "") ? [] : ["-c", "user.name=web-agent-manager", "-c", "user.email=web-agent-manager@localhost"];
  try {
    await git(cwd, [...identity, "merge", "--no-ff", "--no-verify", "--no-gpg-sign", "-m", message, branch]);
    return { conflicts: [] };
  } catch (error) {
    const conflicts = (await git(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"]).catch(() => "")).split("\0").filter(Boolean);
    await git(cwd, ["merge", "--abort"]).catch(() => undefined);
    if (!conflicts.length) throw error;
    return { conflicts };
  }
}

// 상대에게 보여 줄 최근 커밋. 상대가 가진 커밋 뒤의 변경만 보내려고 쓴다.
export async function recentCommits(cwd: string): Promise<string[]> {
  return (await git(cwd, ["rev-list", `--max-count=${KNOWN_COMMIT_LIMIT}`, "HEAD"])).split("\n").filter(Boolean);
}

// 받은 커밋 가운데 이 저장소에 있는 가장 최근 것을 찾는다.
export async function newestKnownCommit(cwd: string, commits: unknown): Promise<string | null> {
  const wanted = (Array.isArray(commits) ? commits : []).slice(0, KNOWN_COMMIT_LIMIT).map(assertCommit);
  if (!wanted.length) return null;
  const known = new Set((await git(cwd, ["rev-list", "--no-walk=unsorted", "--ignore-missing", ...wanted])).split("\n"));
  return wanted.find((commit) => known.has(commit)) ?? null;
}

// 브랜치에서 상대에게 없는 커밋만 파일 하나로 묶는다. 새 커밋이 없으면 false다.
export async function exportBranch(cwd: string, branch: string, known: string | null, file: string): Promise<boolean> {
  const range = [`refs/heads/${branch}`, ...(known ? [`^${known}`] : [])];
  if (await git(cwd, ["rev-list", "--count", ...range]) === "0") return false;
  await longGit(cwd, ["bundle", "create", file, ...range]);
  return true;
}

// 현재 커밋까지의 기록 전체를 묶는다. 저장소가 없는 곳에서도 새로 받은 것처럼 열 수 있다(#211).
export async function exportHead(cwd: string, file: string): Promise<void> { await longGit(cwd, ["bundle", "create", file, "HEAD"]); }

export class SnapshotChangedError extends Error {}

// 커밋하지 않은 파일까지 지금 작업 폴더의 사본을 묶는다. 작업 폴더와 스테이징은 건드리지 않고, .gitignore에 있는 파일과 커밋하지 않은 비밀 파일과 지난 커밋 기록은 넣지 않는다(#213).
// allowed는 사용자가 보고 보내기로 한 커밋하지 않은 파일이다. 나머지는 커밋된 내용으로 넣고, null이면 가리지 않는다. held는 사용자가 본 적 없이 커밋된 내용이라 커밋된 것이라도 되돌리거나 뺀다. base를 주면 그 시점의 파일을 앞 커밋으로 넣어 받는 쪽이 바뀐 곳을 볼 수 있다. ref를 주면 작업 폴더가 없는 브랜치의 커밋된 파일을 묶는다.
// checked는 앞에서 살펴본 파일별 내용번호다. 그 뒤에 바뀌었으면 SnapshotChangedError로 알린다. file이 null이면 묶지 않고 만들 수 있는지만 본다.
export async function exportSnapshot(cwd: string, file: string | null, base: string | null, source: string | null = null, allowed: string[] | null = null, held: HeldFile[] = [], checked: Map<string, string> | null = null): Promise<void> {
  const identity = Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((who) => [[`GIT_${who}_NAME`, "web-agent-manager"], [`GIT_${who}_EMAIL`, "web-agent-manager@localhost"]]));
  const ref = `refs/web-agent-manager/snapshot-${crypto.randomUUID()}`;
  return withSnapshotIndex(cwd, source, async (top, index) => {
    const env = { ...identity, ...index };
    if (!source && allowed) {
      // 인덱스에 담은 뒤에 가려서, 담는 사이에 생긴 파일도 빠지지 않게 한다.
      const known = new Set(allowed); const hidden = (await indexChanges(top, index)).filter((item) => !known.has(item.file));
      if (hidden.length) await git(top, ["update-index", "-z", "--index-info"], env, undefined, indexInput(hidden.map((item) => ({ file: item.file, value: `${item.mode} ${item.blob}` }))));
      if (hidden.length && (await indexChanges(top, index)).some((item) => !known.has(item.file))) throw new TextError("보내지 않기로 한 파일을 사본에서 빼지 못해 멈췄습니다.");
    }
    // 보낼 파일이 살펴본 뒤에 바뀌었거나 사라졌으면 살펴본 것과 다른 코드가 나간다.
    if (checked && allowed) { const now = new Map((await indexChanges(top, index)).map((item) => [item.file, item.id])); if (allowed.some((file) => checked.get(file) !== now.get(file))) throw new SnapshotChangedError(); }
    const tree = await treeWithoutHeld(top, index, held);
    if (tree === await git(top, ["hash-object", "-t", "tree", "--stdin"], undefined, undefined, "")) throw new TextError("검사할 파일이 없습니다. 보낼 파일을 하나 이상 골라 주세요.");
    if (!file) return;
    // 이전 코드에도 가려야 할 파일이 커밋돼 있을 수 있다.
    const parent = base ? await git(top, ["commit-tree", "--no-gpg-sign", "-m", "이전 코드", await withSnapshotIndex(top, assertCommit(base), (_top, before) => treeWithoutHeld(top, before, held))], env) : null;
    const commit = await git(top, ["commit-tree", "--no-gpg-sign", "-m", "검사할 코드", ...(parent ? ["-p", parent] : []), tree], env);
    await git(top, ["update-ref", ref, commit]);
    try { await longGit(top, ["bundle", "create", file, ref]); } finally { await git(top, ["update-ref", "-d", ref]).catch(() => undefined); }
  });
}

// 임시 인덱스에서 사용자가 본 적 없는 내용을 되돌리거나 빼고 트리로 만든다.
async function treeWithoutHeld(top: string, env: { GIT_INDEX_FILE: string }, held: HeldFile[]): Promise<string> {
  const read = async (): Promise<ReturnType<typeof stillHeld>> => stillHeld(held, listEntries(await rawGit(top, ["ls-files", "--stage", "-z"], env)));
  let kept = held.length ? await read() : [];
  if (kept.length) {
    // 일부 기록만 받은 폴더에는 되돌릴 내용이 없을 수 있다. 그때는 뺀다.
    const present = await blobSizes(top, kept.flatMap(({ to }) => to ? [to.split(" ")[1]] : [])); const target = (to: string | null): string | null => to && present.has(to.split(" ")[1]) ? to : null;
    await git(top, ["update-index", "-z", "--index-info"], env, undefined, indexInput(kept.map(({ file, entry, to }) => ({ file, value: target(to) ?? `0 ${"0".repeat(entry.split(" ")[1].length)}` }))));
    kept = await read(); if (kept.length) throw new TextError("가려야 할 파일을 사본에서 빼지 못해 멈췄습니다.");
  }
  return git(top, ["write-tree"], env);
}

// 사본에 들어갈 파일을 임시 인덱스에 담는다. 사용자의 작업 폴더와 스테이징은 건드리지 않는다.
async function withSnapshotIndex<Result>(cwd: string, source: string | null, work: (top: string, env: { GIT_INDEX_FILE: string }) => Promise<Result>, excludes: string[] = []): Promise<Result> {
  const top = await workspaceTop(cwd);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wam-index-"));
  const env = { GIT_INDEX_FILE: path.join(directory, "index") };
  try {
    if (source || await headCommit(top)) await git(top, ["read-tree", source ?? "HEAD"], env);
    if (!source) {
      // 하위 모듈은 내용이 사본에 들어가지 않는다. 바뀌었는지 보려고 그 안의 설정으로 Git을 실행하지 않게 뺀다.
      const modules = [...listEntries(await rawGit(top, ["ls-files", "--stage", "-z"], env))].filter(([, entry]) => entry.startsWith("160000 ")).map(([file]) => Buffer.concat([Buffer.from(":(top,exclude,literal)"), nameBytes(file)]));
      const paths = path.join(directory, "paths");
      fs.writeFileSync(paths, Buffer.concat([".", `:(exclude,glob)**/${ATTACHMENTS_DIRNAME}/**`, ...SNAPSHOT_EXCLUDES, ...excludes, ...modules].map((item) => Buffer.concat([Buffer.from(item as string), Buffer.from("\0")]))));
      await rawGit(top, ["add", "--all", `--pathspec-from-file=${paths}`, "--pathspec-file-nul"], env, true, undefined, "utf8", LONG_GIT_TIMEOUT_MS);
      // 변환을 끈 채 담은 파일은 암호화하기 전 내용일 수 있어, 커밋된 내용으로 되돌리거나 뺀다.
      const plain = await unconverted(top, await indexChanges(top, env));
      if (plain.length) await git(top, ["update-index", "-z", "--index-info"], env, undefined, indexInput(plain.map((item) => ({ file: item.file, value: `${item.mode} ${item.blob}` }))));
    }
    return await work(top, env);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

// 사본에 커밋된 내용과 다르게 들어갈 파일. 검사하기 전에 사용자에게 보여 준다.
export async function snapshotChanges(cwd: string): Promise<string[]> { return [...(await snapshotEntries(cwd)).keys()]; }

// 그 파일들과, 사본에 실제로 들어갈 내용번호
export async function snapshotEntries(cwd: string): Promise<Map<string, string>> {
  return withSnapshotIndex(cwd, null, async (top, env) => new Map((await indexChanges(top, env)).map((item) => [item.file, item.id])));
}

// 파일마다 .gitattributes에 정해진 속성과 값. 정해지지 않았거나 끈 것은 빠진다.
async function fileAttributes(top: string, files: string[], names: string[], env?: NodeJS.ProcessEnv): Promise<Map<string, Map<string, string>>> {
  const result = new Map<string, Map<string, string>>();
  for (let at = 0; at < files.length; at += 20_000) {
    const group = files.slice(at, at + 20_000);
    const parts = (await rawGit(top, ["check-attr", "-z", "--stdin", ...names], env, undefined, Buffer.concat(group.map((file) => Buffer.concat([nameBytes(file), Buffer.from("\0")]))))).split("\0");
    group.forEach((file, index) => {
      const values = names.map((name, order) => [name, parts[(index * names.length + order) * 3 + 2]] as const).filter(([, value]) => !["unspecified", "unset"].includes(value));
      if (values.length) result.set(file, new Map(values));
    });
  }
  return result;
}

// 파일마다 정해진 변환의 이름. 정해지지 않은 파일은 빠진다.
async function fileFilters(top: string, files: string[], env?: NodeJS.ProcessEnv): Promise<Map<string, string>> {
  return new Map([...await fileAttributes(top, files, ["filter"], env)].map(([file, values]) => [file, values.get("filter")!] as const).filter(([, name]) => name !== "set"));
}

// 저장소에만 적힌 변환을 쓰는 파일을 고른다. 사본을 만들 때 그 변환을 실행하지 않으므로 커밋될 때와 내용이 다르다.
async function unconverted<Item extends { file: string }>(top: string, items: Item[]): Promise<Item[]> {
  const blocked = items.length ? await blockedFilters(top) : new Set<string>(); if (!blocked.size) return [];
  const filters = await fileFilters(top, items.map((item) => item.file));
  return items.filter((item) => blocked.has(filters.get(item.file) ?? ""));
}

// 고쳤지만 변환 때문에 사본에 넣지 못하고 커밋된 내용으로 보내는 파일. 사용자에게 알린다.
export async function unconvertedFiles(cwd: string): Promise<string[]> {
  if (!(await blockedFilters(cwd)).size) return [];
  const top = await workspaceTop(cwd); const items: Array<{ file: string }> = [];
  // 고치지 않은 파일은 시각과 크기가 색인과 같아 여기에 나오지 않는다. 변환을 끄고 견주므로 저장만 다시 한 파일은 나올 수 있다.
  for (const line of (await rawGit(top, ["status", "--porcelain=v2", "-z", "--no-renames", "--untracked-files=all"], undefined, true)).split("\0")) { const file = line.match(/^(?:\? |1 (?:\S+ ){7}|u (?:\S+ ){9})([^]+)$/)?.[1]; if (file) items.push({ file: fileName(file) }); }
  return (await unconverted(top, items)).map((item) => item.file);
}

// 빈 파일의 내용번호(SHA-1, SHA-256). 내용이 같아도 같은 파일이라고 볼 수 없다.
export const EMPTY_BLOBS: readonly string[] = ["e69de29bb2d1d6434b8b29ae775ad8c2e48c5391", "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813"];

// 마지막 커밋과 다른 모든 파일. 이름이 비밀로 보여 사본에서 빼는 파일도 넣는다.
// converted는 암호화처럼 변환해서 커밋하는 파일이다. 작업 폴더에는 변환하기 전 내용이 있어 고치지 않았어도 옮기면 드러난다.
// examples는 기준 커밋들에 있는 파일과 그 내용이고 chosen은 사용자가 보고 고른 파일이다. 이 이름들은 이름만으로 가리지 못하므로, 커밋에 없는 파일이어도 글의 지문을 적는다.
// outside는 커밋에 없는 파일(새 파일, 스테이징만 한 파일, 무시한 파일)이고 통째로 무시한 폴더는 "/"로 끝나는 이름 하나다. changed는 커밋에 있지만 고쳐 둔 파일이다. ids는 작업 폴더와 스테이징에 있는 내용번호다.
// marks는 작업 폴더에 있는 글의 지문이고, stagedMarks는 스테이징이나 암호화된 마지막 커밋에만 있어 작업 폴더에서는 볼 수 없는 글의 지문이다. hidden은 그런 글을 꺼냈을 때의 내용번호다.
export async function localFiles(cwd: string, markOf: MarkOf, examples: Examples = new Map(), chosen: Set<string> = new Set()): Promise<{ outside: string[]; changed: string[]; ids: Map<string, string>; staged: Map<string, string>; marks: Record<string, string[]>; stagedMarks: Record<string, string[]>; hidden: string[]; converted: Map<string, string[]> }> {
  const top = await workspaceTop(cwd); const outside: string[] = []; const changed: string[] = []; const staged = new Map<string, string>();
  for (const line of (await rawGit(top, ["status", "--porcelain=v2", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching"], undefined, true)).split("\0")) {
    const other = line.match(/^[?!] ([^]+)$/); if (other) { outside.push(fileName(other[1])); continue; }
    const unmerged = line.match(/^u (?:\S+ ){9}([^]+)$/); if (unmerged) { changed.push(fileName(unmerged[1])); continue; }
    const match = line.match(/^1 \S+ \S+ \S+ \S+ \S+ (\S+) (\S+) ([^]+)$/); if (!match) continue;
    const [, head, index] = match; const file = fileName(match[3]);
    (/^0+$/.test(head) ? outside : changed).push(file);
    if (index !== head && !/^0+$/.test(index) && !EMPTY_BLOBS.includes(index)) staged.set(file, index);
  }
  // Git에게 바뀌어도 알리지 말라고 해 둔 파일(skip-worktree, assume-unchanged)은 위 목록에 나오지 않는다.
  const quiet = (await rawGit(top, ["ls-files", "-v", "-z"])).split("\0").filter((line) => /^[a-zS] /.test(line)).map((line) => fileName(line.slice(2)));
  const committed = await committedFiles(top, "HEAD"); const outer = within(outside);
  // 통째로 무시한 폴더 안의 파일은 목록에 따로 나오지 않는다.
  const reused = [...new Set([...examples.keys(), ...chosen])].filter((file) => !committed.has(file) && outer(file));
  const ids = await contentIds(top, [...new Set([...outside, ...changed, ...quiet, ...reused])]);
  for (const file of quiet) if (ids.has(file) && !changed.includes(file) && !committed.get(file)?.endsWith(` ${ids.get(file)}`)) changed.push(file);
  // 큰 파일을 따로 두는 lfs는 내용을 숨기려는 변환이 아니다.
  const names = await fileFilters(top, [...new Set([...committed.keys(), ...outside.filter((file) => !file.endsWith("/")), ...reused])]); const filters = [...names].filter(([, name]) => name !== "lfs").map(([file]) => file);
  // 아직 커밋하지 않은 파일은 커밋될 때의 내용과 견준다. 저장소에만 적힌 변환은 실행하지 않아 견줄 수 없으므로 변환하는 것으로 본다. 크기에 상관없이 본다.
  const fresh = filters.filter((file) => !committed.has(file)); const blocked = fresh.length ? await blockedFilters(top) : new Set<string>(); const stored = await contentIds(top, fresh, false, Infinity);
  const converted = new Map([...await plainIds(top, filters, Infinity)].filter(([file, [id]]) => committed.has(file) ? !committed.get(file)!.endsWith(` ${id}`) : id !== stored.get(file) || blocked.has(names.get(file)!)));
  // 고쳐 둔 파일마다 사용자가 더한 글을 적어 둔다. 다른 작업 폴더로 옮겨 이어 고쳐도 알아본다.
  const originals = new Map([...new Set([...changed, ...filters])].flatMap((file) => { const entry = committed.get(file); return entry ? [[file, entry.split(" ")[1]] as const] : []; }));
  const before = new Map([...[...originals].map(([file, id]) => [file, [id]] as const), ...reused.map((file) => [file, [...examples.get(file) ?? []]] as const)]);
  const blobs = await blobTexts(top, [...[...before.values()].flat(), ...staged.values()]);
  // 글자 방식을 바꿔 커밋하는 파일(working-tree-encoding)은 커밋된 글과 바이트가 달라, 커밋될 때의 글도 적는다.
  const encoded = await storedTexts(top, [...(await fileAttributes(top, [...before.keys()], ["working-tree-encoding"])).keys()]);
  const found: Array<{ file: string; stagedId: string | undefined; local: string[] | null; index: string[] | null }> = [];
  for (const [file, known] of before) {
    const old = known.map((id) => blobs.get(id)); const stagedId = staged.get(file);
    found.push({ file, stagedId, local: await addedMarks(markOf, file, old, [localText(top, file), encoded.get(file)]), index: stagedId ? await addedMarks(markOf, file, old, [blobs.get(stagedId) ?? null]) : [] });
  }
  // 변환하는 파일의 표시는 평문의 번호로 만든다. 커밋될 내용의 번호로 만들면 암호문을 보내기로 골랐을 때 평문까지 풀린다.
  const whole = await contentIds(top, found.filter((item) => !item.local).map((item) => item.file), false, Infinity); for (const [file, [id]] of converted) whole.set(file, id);
  const marks: Record<string, string[]> = {}; const stagedMarks: Record<string, string[]> = {};
  for (const { file, stagedId, local, index } of found) {
    const mine = local ?? [anyMark(file, whole.get(file))]; const other = (index ?? [anyMark(file, stagedId)]).filter((mark) => !mine.includes(mark));
    if (mine.length) marks[file] = mine; if (other.length) stagedMarks[file] = other;
  }
  // 스테이징한 것과 암호화된 마지막 커밋은 되돌리면 작업 폴더에 평문으로 나타난다. sparse-checkout 등으로 작업 폴더에서 빼 둔 것도 같다.
  const secret = new Set(filters); const absent = new Set(filters.filter((file) => committed.has(file) && !fs.lstatSync(filePath(top, file), { throwIfNoEntry: false })));
  const kept = [...[...staged].map(([file, id]) => ({ file, id })), ...[...new Set([...changed, ...absent])].flatMap((file) => { const entry = secret.has(file) ? committed.get(file) : undefined; return entry ? [{ file, id: entry.split(" ")[1] }] : []; })];
  const { items, closed } = await convertible(top, top, kept); const hidden: string[] = [];
  const texts = await convertedTexts(top, items).catch(() => { closed.push(...items); return []; });
  const add = (file: string, list: string[]): void => { const more = list.filter((mark) => !marks[file]?.includes(mark)); if (more.length) stagedMarks[file] = [...new Set([...stagedMarks[file] ?? [], ...more])]; };
  for (const { file, id, text } of texts) { const plain = textIds(text, id.length); hidden.push(...plain); add(file, await addedMarks(markOf, file, [...before.get(file) ?? []].map((old) => blobs.get(old)), [text.length > MAX_TEXT ? null : text]) ?? [anyMark(file, plain[0])]); }
  // 풀어 볼 수 없으면 그 파일은 어떻게 바뀌어도 가린다.
  for (const { file } of closed) if (staged.has(file) || absent.has(file)) add(file, [anyMark(file)]);
  // 변환 규칙이 작업 폴더에 없거나 고쳐 둔 것이면, 마지막 커밋이나 스테이징의 규칙을 되살렸을 때 나타날 글도 적는다.
  for (const { file, id, text } of await restoredTexts(top, committed, staged)) {
    if (text === null) { add(file, [anyMark(file)]); continue; }
    const plain = textIds(text, id.length); if (plain.includes(id)) continue;
    const past = [...new Set([...before.get(file) ?? [], ...committed.has(file) ? [committed.get(file)!.split(" ")[1]] : []])]; const known = await blobTexts(top, past);
    hidden.push(...plain); add(file, await addedMarks(markOf, file, past.map((old) => known.get(old)), [text.length > MAX_TEXT ? null : text]) ?? [anyMark(file, plain[0])]);
  }
  return { outside, changed, ids, staged, marks, stagedMarks, hidden, converted };
}

// 파일 목록("모드 내용번호") 가운데 변환 규칙을 적은 파일
const rulesIn = (entries: Map<string, string>): Map<string, string> => new Map([...entries].filter(([file]) => /(?:^|\/)\.gitattributes$/.test(file)));
const sameEntries = (one: Map<string, string>, two: Map<string, string>): boolean => one.size === two.size && [...one].every(([file, value]) => two.get(file) === value);

// 마지막 커밋과 스테이징의 변환 규칙(.gitattributes)이 작업 폴더의 것과 다르면, 그 규칙대로 꺼냈을 때의 글을 준다. 스테이징한 파일과 커밋된 암호화 파일(lfs 제외)을 본다. 저장소에만 적힌 변환이라 풀어 볼 수 없으면 null이다.
async function restoredTexts(top: string, committed: Map<string, string>, staged: Map<string, string>): Promise<Array<{ file: string; id: string; text: string | null }>> {
  const sources = [rulesIn(committed), rulesIn(listEntries(await rawGit(top, ["ls-files", "-s", "-z"])))]; const local = await contentIds(top, [...new Set(sources.flatMap((source) => [...source.keys()]))]);
  const differs = (source: Map<string, string>, order: number): boolean => [...source].some(([file, value]) => !value.endsWith(` ${local.get(file)}`)) && (order === 0 || !sameEntries(source, sources[0]));
  const result: Array<{ file: string; id: string; text: string | null }> = [];
  for (const source of sources.filter(differs)) await withRules(top, source, async (folder, env) => {
    const filters = await fileFilters(folder, [...committed.keys()], env); const list = [...[...staged].map(([file, id]) => ({ file, id })), ...[...filters].filter(([, name]) => name !== "lfs").map(([file]) => ({ file, id: committed.get(file)!.split(" ")[1] }))];
    const { items, closed } = await convertible(top, folder, list, env); const missing = (item: { file: string }): boolean => staged.has(item.file) || !fs.lstatSync(filePath(top, item.file), { throwIfNoEntry: false });
    result.push(...await convertedTexts(folder, items, env).catch(() => { closed.push(...items); return []; }), ...closed.filter(missing).map(({ file, id }) => ({ file, id, text: null })));
  });
  return result;
}

// 작업 폴더의 파일을 커밋했을 때 저장소에 들어갈 글. 저장소에는 남기지 않고, 1MB가 넘는 파일은 뺀다.
async function storedTexts(top: string, files: string[]): Promise<Map<string, string>> {
  if (!files.length) return new Map();
  const objects = fs.mkdtempSync(path.join(os.tmpdir(), "wam-objects-")); const env = { GIT_OBJECT_DIRECTORY: objects };
  try {
    const ids = await contentIds(top, files, false, MAX_TEXT, env); const blobs = await blobTexts(top, [...ids.values()], env);
    return new Map([...ids].flatMap(([file, id]) => { const text = blobs.get(id); return text === undefined ? [] : [[file, text] as const]; }));
  } finally { fs.rmSync(objects, { recursive: true, force: true }); }
}

// 기준 커밋들에 있는 파일마다 그 이름으로 커밋된 내용들
export type Examples = Map<string, Set<string>>;
export async function committedVersions(cwd: string, commits: string[]): Promise<Examples> {
  const result: Examples = new Map();
  for (const commit of new Set(commits)) for (const [file, entry] of await committedFiles(cwd, commit)) result.set(file, (result.get(file) ?? new Set()).add(entry.split(" ")[1]));
  return result;
}

// 목록에 있는 파일이거나 목록에 있는 폴더("/"로 끝남) 안의 파일인지 본다.
export function within(paths: string[]): (file: string) => boolean {
  const known = new Set(paths.map(rawName));
  return (name) => { const file = rawName(name); return known.has(file) || file.split("/").some((_, index, parts) => index > 0 && known.has(`${parts.slice(0, index).join("/")}/`)); };
}

// 변환하지 않은 내용 그대로의 번호. 다른 이름으로 커밋하면 줄 끝이 바뀔 수 있어, 줄 끝이 CRLF면 LF로 바꾼 번호도 준다.
export async function plainIds(cwd: string, files: string[], limit = MAX_TEXT): Promise<Map<string, string[]>> {
  const top = await workspaceTop(cwd);
  return new Map([...await contentIds(top, files, true, limit)].map(([file, id]) => { const text = localText(top, file); return [file, typeof text === "string" && text.includes("\r\n") ? [id, blobId(text.replaceAll("\r\n", "\n"), id.length)] : [id]]; }));
}

// Git이 이 글(latin1)에 붙이는 내용번호. length는 저장소가 쓰는 번호의 길이다.
function blobId(text: string, length: number): string {
  const data = Buffer.from(text, "latin1"); return crypto.createHash(length === 64 ? "sha256" : "sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
}

// 이 글과, 줄 끝을 LF로 바꾼 글의 내용번호
const textIds = (text: string, length: number): string[] => text ? [...new Set([text, text.replaceAll("\r\n", "\n")])].map((value) => blobId(value, length)) : [];

// 꺼낼 때 작업 폴더의 글이 저장된 것과 달라질 수 있는 속성
const CONVERTING = ["filter", "text", "eol", "crlf", "working-tree-encoding", "ident"];

interface Stored { file: string; id: string; size: number }
// 저장된 내용(lfs 제외) 가운데 꺼내면 암호 해제, 줄 끝, 글자 방식처럼 글이 바뀌는 것을 고른다. folder의 .gitattributes를 따른다. closed는 저장소에만 적힌 변환이라 실행하지 않는 것이다.
async function convertible(top: string, folder: string, list: Array<{ file: string; id: string }>, env?: NodeJS.ProcessEnv): Promise<{ items: Stored[]; closed: Stored[] }> {
  if (!list.length) return { items: [], closed: [] };
  const attributes = await fileAttributes(folder, [...new Set(list.map((item) => item.file))], CONVERTING, env); const filter = (file: string): string | undefined => attributes.get(file)?.get("filter");
  const every = !["", "false", "input"].includes((await git(folder, ["config", "--get", "core.autocrlf"], env).catch(() => "")).toLowerCase()); const sizes = await blobSizes(top, list.map((item) => item.id));
  // 큰 파일은 이름으로 알아본다. 암호화한 것은 커밋된 글로는 알아볼 수 없어 커도 읽는다.
  const wanted = list.map((item) => ({ ...item, size: sizes.get(item.id) ?? 0 })).filter((item) => sizes.has(item.id) && filter(item.file) !== "lfs" && (every || attributes.has(item.file)) && (item.size <= MAX_TEXT || filter(item.file) !== undefined));
  const blocked = wanted.length ? await blockedFilters(top) : new Set<string>(); const shut = (item: Stored): boolean => blocked.has(filter(item.file) ?? "");
  return { items: wanted.filter((item) => !shut(item)), closed: wanted.filter(shut) };
}

// 고른 내용을 꺼냈을 때 작업 폴더에 생길 글. 파일로 풀지 않고 읽기만 한다.
async function convertedTexts(folder: string, items: Stored[], env?: NodeJS.ProcessEnv): Promise<Array<{ file: string; id: string; text: string }>> {
  const result: Array<{ file: string; id: string; text: string }> = [];
  // 줄바꿈이 들었거나 빈칸으로 시작하는 이름은 여러 개를 한꺼번에 읽는 명령에 넘길 수 없어 하나씩 읽는다.
  const odd = (file: string): boolean => /^\s|\n/.test(nameBytes(file).toString("latin1"));
  for (const { file, id } of items.filter((item) => odd(item.file))) {
    const name = nameBytes(file).toString("utf8"); if (!Buffer.from(name).equals(nameBytes(file))) throw new TextError("이름이 특이해 확인할 수 없는 파일이 있습니다. 파일: {file}", { file });
    result.push({ file, id, text: await rawGit(folder, ["cat-file", "--filters", `--path=${name}`, id], env) });
  }
  for (const group of bySize(items.filter((item) => !odd(item.file)), (item) => item.size)) {
    // 변환한 뒤의 크기는 알려 주지 않으므로, 파일마다 앞에 겹치지 않는 표시를 넣어 나눈다.
    const mark = `wam-${crypto.randomUUID()}`; const input = Buffer.concat(group.map(({ file, id }) => Buffer.concat([Buffer.from(`${id} `), nameBytes(file), Buffer.from("\n")])));
    const texts = (await rawGit(folder, ["cat-file", "--filters", `--batch=${mark}`], env, undefined, input)).split(`${mark}\n`).slice(1);
    if (texts.length !== group.length) throw new TextError("저장된 파일을 다 읽지 못했습니다.");
    group.forEach(({ file, id }, index) => result.push({ file, id, text: texts[index].slice(0, -1) }));
  }
  return result;
}

// 넘겨받은 변환 규칙(.gitattributes)만 풀어 둔 임시 폴더에서 일한다. cat-file --filters는 작업 폴더에 있는 규칙만 따르고, 없어도 알리지 않은 채 변환하지 않은 글을 준다.
async function withRules<Result>(top: string, rules: Map<string, string>, work: (folder: string, env: NodeJS.ProcessEnv) => Promise<Result>): Promise<Result> {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam-rules-")));
  try {
    const env = { GIT_DIR: await git(top, ["rev-parse", "--absolute-git-dir"]), GIT_WORK_TREE: folder, GIT_INDEX_FILE: path.join(folder, ".git-index") };
    const items = [...rules].map(([file, value]) => ({ file, value }));
    if (items.length) {
      await git(folder, ["update-index", "-z", "--index-info"], env, undefined, indexInput(items));
      await git(folder, ["checkout-index", "-z", "--stdin"], env, undefined, Buffer.concat(items.map(({ file }) => Buffer.concat([nameBytes(file), Buffer.from("\0")]))));
    }
    return await work(folder, env);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
}

// stash에 든 파일을 꺼냈을 때의 글. 변환 규칙도 stash의 것을 따른다. 규칙 파일을 지운 채 넣었을 수 있어, 함께 넣은 스테이징의 규칙으로도 본다.
async function stashedPlain(top: string, stash: string, index: string | undefined, untracked: string | undefined, list: Array<{ file: string; id: string }>): Promise<Array<{ file: string; id: string; text: string }>> {
  const files = async (commit: string | undefined): Promise<Array<[string, string]>> => commit ? [...await committedFiles(top, commit)] : [];
  const sources = [rulesIn(new Map([...await files(stash), ...await files(untracked)])), rulesIn(new Map(await files(index)))]; const result: Array<{ file: string; id: string; text: string }> = [];
  for (const rules of sources.filter((item, order) => order === 0 || (index && !sameEntries(item, sources[0])))) await withRules(top, rules, async (folder, env) => {
    const { items, closed } = await convertible(top, folder, list, env);
    if (closed.length) throw new TextError("git stash에 이 저장소에만 적힌 변환으로 암호화한 파일이 있어, 꺼냈을 때 가려낼 수 없습니다. stash를 정리한 뒤 다시 누르세요. 파일: {items}", { items: [...new Set(closed.map((item) => item.file))].slice(0, 5).join(", ") });
    result.push(...await convertedTexts(folder, items, env).catch((error: unknown) => { throw new TextError("git stash의 파일을 풀어 확인하지 못했습니다. stash를 정리한 뒤 다시 누르세요. {error}", { error: errorValue(error) }); }));
  });
  return result;
}

// 고치기 전에 stash에 넣어 둔 파일. 꺼내면 작업 폴더에 나타나므로 고쳐 둔 것과 같이 다룬다. 지금 커밋과 견주어 이미 커밋한 글은 뺀다.
export async function stashedFiles(cwd: string, markOf: MarkOf, examples: Examples = new Map(), chosen: Set<string> = new Set()): Promise<{ outside: string[]; ids: string[]; marks: Record<string, string[]> }> {
  const outside = new Set<string>(); const ids = new Set<string>(); const changes: RawChange[] = []; const marks: Record<string, string[]> = {}; const plain: Array<{ file: string; id: string; text: string }> = [];
  const addMarks = async (file: string, id: string, before: Array<string | undefined>, after: string | null): Promise<void> => { const added = await addedMarks(markOf, file, before, [after]) ?? [anyMark(file, id)]; if (added.length) marks[file] = [...new Set([...marks[file] ?? [], ...added])]; };
  if (!await headCommit(cwd, "refs/stash")) return { outside: [], ids: [], marks };
  const top = await workspaceTop(cwd); const list = await git(top, ["log", "--walk-reflogs", "--format=%H %P", "refs/stash"]).catch(() => "") || await git(top, ["log", "-1", "--format=%H %P", "refs/stash"]);
  for (const [stash, base, index, untracked] of list.split("\n").map((line) => line.split(" "))) {
    const entry: RawChange[] = [];
    for (const side of new Set([stash, index ?? stash])) if (base) entry.push(...rawChanges(await rawGit(top, ["diff-tree", "-r", "--raw", "--no-renames", "--no-abbrev", "-z", base, side])));
    if (untracked) for (const [file, value] of await committedFiles(top, untracked)) entry.push({ file, mode: "0", blob: "0", id: value.split(" ")[1] });
    changes.push(...entry); plain.push(...await stashedPlain(top, stash, index, untracked, entry));
  }
  const committed = await committedFiles(top, "HEAD"); const now = (file: string): string => committed.get(file)?.split(" ")[1] ?? "";
  const blobs = await blobTexts(top, changes.flatMap((item) => [item.blob, item.id, now(item.file), ...examples.get(item.file) ?? []]).filter((id) => id && !/^0+$/.test(id)));
  const committedTexts = (file: string): Array<string | undefined> => [now(file), ...examples.get(file) ?? []].map((id) => blobs.get(id));
  for (const { file, id, text } of plain) {
    const own = textIds(text, id.length); for (const value of own) ids.add(value);
    await addMarks(file, own[0], committedTexts(file), text.length > MAX_TEXT ? null : text);
  }
  for (const item of changes) {
    ids.add(item.id); if (/^0+$/.test(item.blob)) outside.add(item.file);
    // 새 파일은 이름으로 가리므로, 이름만으로 가리지 못할 때만 지문을 적는다.
    if (item.id === now(item.file) || (/^0+$/.test(item.blob) && !examples.has(item.file) && !chosen.has(item.file))) continue;
    await addMarks(item.file, item.id, [blobs.get(item.blob), ...committedTexts(item.file)], blobs.get(item.id) ?? null);
  }
  return { outside: [...outside], ids: [...ids].filter((id) => !EMPTY_BLOBS.includes(id)), marks };
}

// 파일마다 적는 줄·낱말·값의 수와 조각의 수
const MAX_MARKS = 10_000;
const MAX_PIECES = 100_000;
const SHORT_PIECE = 8;
const LONG_PIECE = 16;
// 더한 글이 너무 많아 다 적지 않은 파일의 표시. 그 뒤에 바뀌면 모두 사용자의 글이 들어 있을 수 있는 것으로 본다.
// 어떤 파일의 어떤 내용인지 함께 적어, 그 내용을 보고 골랐을 때만 풀린다.
export const ANY_CHANGE = "*";
const anyMark = (file: string, id = ""): string => `${ANY_CHANGE}${id && crypto.createHash("sha256").update(`${file}\n${id}`).digest("hex").slice(0, 16)}`;
const MAX_TEXT = 1024 * 1024;

// 글에 든 줄, 긴 낱말, 값. 줄을 조금 고쳐도 낱말과 값으로 알아본다. 짧은 영어 낱말은 어디에나 있어 뺀다.
// 값은 따옴표 안의 글과, 빈칸·따옴표·괄호·등호 등으로 나눈 덩어리다. 줄과 값은 앞뒤의 기호를 떼어, 쉼표나 따옴표가 붙어도 같다.
function textWords(text: string): Set<string> {
  const bare = (item: string): string => item.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  const values = [...text.matchAll(/"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`/g)].map((match) => match[1] ?? match[2] ?? match[3]).concat(text.split(/[\s"'`]+/), text.split(/[\s"'`=:,;()[\]{}<>]+/)).map(bare);
  const words = [...text.match(/[\p{L}\p{N}_]+/gu) ?? [], ...values].filter((word) => word.length >= 6 || (/\d/.test(word) && word.length >= 4) || (/[^\x00-\x7f]/.test(word) && word.length >= 2));
  return new Set([...text.split("\n").map(bare).filter(Boolean), ...words]);
}

// 줄마다 한 글자씩 밀며 자른 조각. 비밀번호처럼 이어진 글은 앞뒤에 다른 글이 붙거나 이름이 바뀌어도 같은 조각이 남는다. 따옴표와 역슬래시는 옮기며 붙거나 빠질 수 있어 떼고, 빈칸은 하나로 본다.
// 비밀번호처럼 글자에 숫자나 특수문자가 섞인 것은 짧게, 나머지는 흔한 말이 겹치지 않게 길게 자른다.
function* textPieces(text: string): Generator<string> {
  for (const raw of text.split("\n")) {
    const line = raw.replace(/[\\"'`]/g, "").replace(/\s+/g, " ").trim();
    for (let at = 0; at + SHORT_PIECE <= line.length; at += 1) {
      const piece = line.slice(at, at + SHORT_PIECE); if (/\p{L}/u.test(piece) && /\d|[@#%^~]|\$(?!\{)/.test(piece)) yield piece;
      if (at + LONG_PIECE <= line.length) yield line.slice(at, at + LONG_PIECE);
    }
  }
}

// 바이트 그대로 읽은 글(latin1)을 UTF-8이면 바꾼다.
const readable = (raw: string): string => { const text = Buffer.from(raw, "latin1").toString("utf8"); return text.includes("\ufffd") ? raw : text; };
// 원래 글은 남기지 않고 지문만 적는다. 같은 글이라도 파일 이름이 다르면 다르다. 이웃한 조각은 한 글자만 달라 키 없는 해시면 한 글자씩 맞혀 볼 수 있으므로, DB 밖에 둔 비밀키를 섞는다.
export type MarkOf = (file: string, item: string) => string;
export const marksWith = (secret: Buffer): MarkOf => (file, item) => crypto.createHmac("sha256", secret).update(`${file}\n${item}`).digest("base64url").slice(0, 12);
// 파일에 든 모든 글의 지문. 다 만들기 전에 멈출 수 있게 하나씩 준다.
function* textMarks(markOf: MarkOf, file: string, raw: string): Generator<string> { const text = readable(raw); for (const items of [textWords(text), textPieces(text)]) for (const item of items) yield markOf(file, item); }

// 큰 파일의 지문을 만드는 데는 몇 초 걸리므로 사이사이 다른 요청을 처리하게 한다.
const YIELD_EVERY = 10_000;
const breathe = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

// 앞의 글에 없던 글의 지문. 읽지 못한 글(null)이 있거나 너무 많아 다 적지 못하면 null이다. 그때는 anyMark를 적어 어떻게 바뀌어도 가리게 한다.
async function addedMarks(markOf: MarkOf, file: string, before: Array<string | undefined>, after: Array<string | null | undefined>): Promise<string[] | null> {
  if (after.includes(null)) return null;
  const texts = (list: Array<string | null | undefined>): string[] => list.flatMap((text) => typeof text === "string" ? [readable(text)] : []); const past = texts(before); const now = texts(after); const marks: string[] = []; let count = 0;
  const each = async (items: Iterable<string>, work: (item: string) => void): Promise<void> => { for (const item of items) { work(item); if ((count += 1) % YIELD_EVERY === 0) await breathe(); } };
  for (const [split, limit] of [[textWords, MAX_MARKS], [textPieces, MAX_PIECES]] as const) {
    const added = new Set<string>(); for (const text of now) await each(split(text), (item) => { added.add(item); }); for (const text of past) await each(split(text), (item) => { added.delete(item); });
    if (added.size > limit) return null;
    await each(added, (item) => { marks.push(markOf(file, item)); });
  }
  return marks;
}

// 작업 폴더에 있는 파일의 글. 일반 파일이 아니면 undefined, 1MB가 넘으면 null이다.
function localText(top: string, file: string): string | null | undefined {
  const target = filePath(top, file); const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  return stat?.isFile() ? stat.size <= MAX_TEXT ? fs.readFileSync(target, "latin1") : null : undefined;
}

// 저장소에 있는 내용의 크기. 없는 것은 빠진다.
export async function blobSizes(cwd: string, ids: string[], env?: NodeJS.ProcessEnv): Promise<Map<string, number>> {
  const wanted = [...new Set(ids)]; if (!wanted.length) return new Map();
  return new Map((await git(cwd, ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], env, undefined, `${wanted.join("\n")}\n`)).split("\n").flatMap((line) => { const match = line.match(/^(\S+) blob (\d+)$/); return match ? [[match[1], Number(match[2])] as const] : []; }));
}

// 한 번에 읽을 만큼씩(10MB) 나눈다.
function bySize<Item>(items: Item[], size: (item: Item) => number): Item[][] {
  const groups: Item[][] = [[]]; let total = 0;
  for (const item of items) { if ((total += size(item) + 100) > 10 * MAX_TEXT) { groups.push([]); total = size(item); } groups.at(-1)!.push(item); }
  return groups.filter((group) => group.length);
}

// 저장소에 있는 내용을 한꺼번에 읽는다(latin1). 없거나 1MB가 넘는 것은 빠진다.
async function blobTexts(cwd: string, ids: string[], env?: NodeJS.ProcessEnv): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  for (const group of bySize([...await blobSizes(cwd, ids, env)].filter(([, size]) => size <= MAX_TEXT), ([, size]) => size)) {
    const output = await rawGit(cwd, ["cat-file", "--batch"], env, undefined, `${group.map(([id]) => id).join("\n")}\n`);
    for (let at = 0; at < output.length;) { const end = output.indexOf("\n", at); const [id, , size] = output.slice(at, end).split(" "); result.set(id, output.slice(end + 1, end + 1 + Number(size))); at = end + 2 + Number(size); }
  }
  return result;
}

// 글에 적어 둔 지문이 있는지 본다.
async function hasMark(markOf: MarkOf, file: string, text: string, known: Set<string>): Promise<boolean> {
  let count = 0;
  for (const mark of textMarks(markOf, file, text)) { if (known.has(mark)) return true; if ((count += 1) % YIELD_EVERY === 0) await breathe(); }
  return false;
}

// 사용자가 고쳐 둔 글이 들어 있는 파일을 고른다. marks는 파일마다 적어 둔 지문이고, files는 파일마다 견줄 내용번호다.
export async function filesWithMarks(cwd: string, markOf: MarkOf, marks: Map<string, Set<string>>, files: Map<string, string>): Promise<Set<string>> {
  const wanted = [...files].filter(([file]) => marks.get(file)?.size); const blobs = await blobTexts(cwd, wanted.map(([, id]) => id));
  // 읽지 못한 것은 들어 있는 것으로 본다.
  const found = new Set<string>();
  for (const [file, id] of wanted) { const known = marks.get(file)!; const text = blobs.get(id); if ([...known].some((mark) => mark.startsWith(ANY_CHANGE)) || text === undefined || await hasMark(markOf, file, text, known)) found.add(file); }
  return found;
}

// 보내기로 고른 파일에 든 모든 줄과 낱말의 지문. 다 적지 못한 내용의 표시도 준다. known을 주면 그 안에 있는 것만 준다.
export async function contentMarks(cwd: string, markOf: MarkOf, files: Map<string, string>, known?: Set<string>): Promise<Set<string>> {
  const blobs = await blobTexts(cwd, [...files.values()]); const result = new Set<string>(); let count = 0;
  const add = (mark: string): void => { if (!known || known.has(mark)) result.add(mark); };
  for (const [file, id] of files) { add(anyMark(file, id)); for (const mark of textMarks(markOf, file, blobs.get(id) ?? "")) { add(mark); if ((count += 1) % YIELD_EVERY === 0) await breathe(); } }
  return result;
}

// Git이 알려 준 목록에서 파일마다 "모드 내용번호"를 읽는다.
function listEntries(output: string): Map<string, string> {
  return new Map([...output.split("\0")].flatMap((line) => { const match = line.match(/^(\d+) (?:[a-z]+ )?([0-9a-f]{40,64})[^\t]*\t([^]+)$/); return match ? [[fileName(match[3]), `${match[1]} ${match[2]}`] as const] : []; }));
}

// 커밋된 파일과 그 내용번호. 커밋이 없으면 비어 있다.
export async function committedFiles(cwd: string, ref: string): Promise<Map<string, string>> {
  return listEntries(await headCommit(cwd, ref) ? await rawGit(cwd, ["ls-tree", "-r", "-z", "--full-tree", ref]) : "");
}

// 사용자가 본 적 없는데 고치면서 커밋에 들어간 파일. 사용자의 내용과 고친 내용이 섞일 수 있어 더 고쳐도 계속 가린다. to는 되돌릴 내용이고, 없으면 뺀다.
export interface HeldFile { file: string; to: string | null }
export function stillHeld(held: HeldFile[], files: Map<string, string>): Array<HeldFile & { entry: string }> {
  return held.flatMap((item) => { const entry = files.get(item.file); return entry && entry !== item.to ? [{ ...item, entry }] : []; });
}

// 작업 폴더에 있는 파일의 내용번호. 커밋했을 때와 같은 값이라 이름을 바꿔 복사한 것도 알아본다. 빈 파일, 링크, limit(1MB)보다 큰 파일은 뺀다.
// raw면 변환하지 않은 내용 그대로의 번호를 구한다. store에 저장소 대신 쓸 곳을 주면 그곳에 내용을 적는다.
export async function contentIds(cwd: string, files: string[], raw = false, limit = MAX_TEXT, store?: { GIT_OBJECT_DIRECTORY: string }): Promise<Map<string, string>> {
  const top = await workspaceTop(cwd);
  const wanted = files.filter((file) => { const stat = fs.lstatSync(filePath(top, file), { throwIfNoEntry: false }); return stat?.isFile() && stat.size > 0 && stat.size <= limit; });
  if (!wanted.length) return new Map();
  const ids = (await git(top, ["hash-object", ...raw ? ["--no-filters"] : [], ...store ? ["-w"] : [], "--stdin-paths"], store, true, `${wanted.join("\n")}\n`)).split("\n");
  return new Map(wanted.map((file, index) => [file, ids[index]]));
}

// 저장소를 가리키는 하나뿐인 경로. 작업 폴더나 하위 폴더 어디서 불러도 같다.
export async function repositoryPath(cwd: string): Promise<string> { const outside = outsideFolder(cwd); return outside ? path.join(outside, ".git") : fs.realpathSync.native(path.resolve(cwd, await git(cwd, ["rev-parse", "--git-common-dir"]))); }

// 어느 폴더에서 직접 커밋한 파일 가운데 이 코드에도 들어온 것. 그 커밋이 기록에 있거나 내용이 같으면 들어온 것이고, 그 폴더에 고쳐 둔 내용이 섞였을 수 있다. 확인하지 못하면 모두 돌려준다. ref가 null이면 어느 브랜치에 남았는지 보지 않고 모두 찾는다.
export async function filesCommittedIn(folder: string, cwd: string, ref: string | null, since: string[], files: string[]): Promise<string[]> {
  if (!files.length || (ref !== null && !await headCommit(cwd, ref))) return [];
  try {
    const newer = async (where: string, from: string[]): Promise<Set<string>> => new Set((await git(where, ["rev-list", "--ignore-missing", "--stdin"], undefined, undefined, `${[...from, ...since.map((commit) => `^${commit}`)].join("\n")}\n`)).split("\n").filter(Boolean));
    const logged = [...new Set((await git(folder, ["log", "--walk-reflogs", "--format=%H %gs", "HEAD"])).split("\n").filter((line) => /^\S+ commit\b/.test(line)).map((line) => line.split(" ")[0]))];
    const fresh = logged.length ? await newer(folder, logged) : new Set<string>(); const made = logged.filter((commit) => fresh.has(commit));
    if (!made.length) return [];
    const history = ref === null ? fresh : await newer(cwd, [ref]); const current = ref === null ? new Map<string, string>() : await committedFiles(cwd, ref); const wanted = new Set(files); const found = new Set<string>();
    const parts = (await rawGit(folder, ["log", "--no-walk", "--stdin", "--format=%H", "--raw", "--no-abbrev", "--no-renames", "--root", "-m", "-z"], undefined, undefined, `${made.join("\n")}\n`)).split("\0");
    let commit = "";
    for (let index = 0; index < parts.length; index += 1) {
      const line = parts[index].trim(); if (COMMIT.test(line)) { commit = line; continue; }
      const change = line.match(/^(?:([0-9a-f]{40,64})\s+)?:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) [A-Z]$/); if (!change) continue;
      if (change[1]) commit = change[1];
      const file = fileName(parts[index += 1]); if (wanted.has(file) && (history.has(commit) || current.get(file) === `${change[2]} ${change[3]}`)) found.add(file);
    }
    return [...found];
  } catch { return files; }
}

// 작업 폴더의 맨 위 경로. 폴더마다 보여 준 파일을 따로 기억할 때 이름으로 쓴다.
async function workspaceTop(cwd: string): Promise<string> { return outsideFolder(cwd) ? cwd : git(cwd, ["rev-parse", "--show-toplevel"]); }
// 기록에 적는 폴더와 저장소의 이름. Git 기록을 어디에 두었든 실제 폴더로 불러, 검사하는 사이 그 폴더가 저장소가 돼도 같은 이름이다(#335).
export async function folderName(cwd: string): Promise<string> { return outsideFolder(cwd)?.split(path.sep).join("/") ?? workspaceTop(cwd); }

// 임시 인덱스에서 커밋된 것과 다른 파일과, 커밋된 내용으로 되돌릴 때 쓸 값. 지운 파일은 내용이 없어 뺀다.
async function indexChanges(top: string, env: { GIT_INDEX_FILE: string }): Promise<RawChange[]> {
  const base = await headCommit(top) ?? await git(top, ["hash-object", "-t", "tree", "--stdin"], undefined, undefined, "");
  return rawChanges(await rawGit(top, ["diff-index", "--cached", "--raw", "--no-renames", "--no-abbrev", "-z", base], env));
}

// `--raw -z`로 읽은 바뀐 파일. mode와 blob은 앞의 내용이고 id는 새 내용이다. 지운 파일은 뺀다.
interface RawChange { file: string; mode: string; blob: string; id: string }
function rawChanges(output: string): RawChange[] {
  const parts = output.split("\0");
  return parts.flatMap((line, index) => {
    const match = index % 2 === 0 ? line.match(/^:(\d+) \d+ ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/) : null;
    return match && match[4] !== "D" ? [{ file: fileName(parts[index + 1]), mode: match[1], blob: match[2], id: match[3] }] : [];
  });
}

// 검사할 코드(source, 없으면 지금 폴더)가 이 커밋이거나 이 커밋에서 이어진 것인지 본다.
export async function comesAfter(cwd: string, commit: string, source: string | null = null): Promise<boolean> {
  return git(cwd, ["merge-base", "--is-ancestor", assertCommit(commit), source ?? "HEAD"]).then(() => true, () => false);
}

// 바뀐 곳만 볼 때 견줄 커밋을 찾는다. 지난 검사 때 커밋이 먼저고, 없으면 기본 브랜치와 갈라진 곳이다. 바뀐 것이 없으면 null이다.
export async function changeBase(cwd: string, previous: string | null, source: string | null = null): Promise<string | null> {
  const head = await headCommit(cwd, source ?? "HEAD");
  if (!head) return null;
  const dirty = !source && (await uncommittedFiles(cwd)).length > 0;
  if (previous && await comesAfter(cwd, previous, head)) return previous !== head || dirty ? previous : null;
  for (const branch of ["origin/HEAD", "origin/main", "origin/master", "main", "master"]) {
    const base: string | null = await git(cwd, ["merge-base", branch, head]).catch(() => null);
    if (base && base !== head) return base;
  }
  return dirty ? head : null;
}

// 검사할 코드의 브랜치와 마지막 커밋 날짜. 현재 코드에서 이어진 브랜치 중 일주일 넘게 새 것이 있으면 함께 알린다(#255).
export interface CodeAge { branch: string | null; committedAt: string; newer: { branch: string; committedAt: string; commits: number } | null }
export async function codeAge(cwd: string): Promise<CodeAge | null> {
  try {
    const [branch, committedAt, latest] = await Promise.all([
      git(cwd, ["branch", "--show-current"]), git(cwd, ["log", "-1", "--format=%cI"]),
      git(cwd, ["for-each-ref", "--contains", "HEAD", "--sort=-committerdate", "--count=1", "--format=%(refname) %(committerdate:iso-strict)", "refs/heads", "refs/remotes"]),
    ]);
    const [ref, date] = latest.split(" ");
    const newer = date && Date.parse(date) - Date.parse(committedAt) > 7 * 86_400_000
      ? { branch: ref.replace(/^refs\/(?:heads|remotes)\//, ""), committedAt: date, commits: Number(await git(cwd, ["rev-list", "--count", `HEAD..${ref}`])) } : null;
    return { branch: branch || null, committedAt, newer };
  } catch { return null; }
}

// 묶음 파일을 빈 폴더에 새로 받은 저장소로 푼다. Windows의 Git이 줄 끝을 바꾸거나 긴 경로에서 멈추지 않게 커밋한 그대로 푼다(#306).
export async function checkoutBundleFile(folder: string, branch: string, file: string, mine = false): Promise<void> {
  await requireSpace(folder, fs.statSync(file).size * 2, mine);
  await git(folder, ["init", "--quiet"]);
  for (const [name, value] of [["core.autocrlf", "false"], ["core.longpaths", "true"]]) await git(folder, ["config", name, value]);
  const [, ref] = (await git(folder, ["bundle", "list-heads", file])).split("\n")[0].split(" ");
  await longGit(folder, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", file, `${ref}:refs/heads/${branch}`]);
  await longGit(folder, ["checkout", "--quiet", branch]);
}

// 큰 저장소를 묶거나 푸는 명령. 보통 명령의 제한 시간으로는 끝나지 않을 수 있다.
async function longGit(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  const place = gitPlace(cwd);
  try { return (await runGitCommand(place.cwd, args, { env: { ...process.env, ...place.env, ...env }, timeout: LONG_GIT_TIMEOUT_MS, maxBuffer: 20 * 1024 * 1024 })).stdout.toString().trim(); } catch (error) {
    const { stderr, message } = error as { stderr?: string; message: string }; throw new Error(stderr?.trim().slice(0, 1_000) || message);
  }
}

// 보낼 커밋을 정한다. Git이 없거나 첫 커밋 전이면 null이다.
// 저장소를 읽지 못한 것을 커밋이 없는 것으로 보면 커밋하지 않은 파일까지 보내게 되므로, 그때는 멈춘다(#306).
export async function sourceCommit(folder: string): Promise<string | null> {
  const commit = await headCommit(folder);
  if (commit) return commit;
  const unreadable = new TextError("Git 저장소를 읽지 못해 코드를 보내지 않았습니다. 이 폴더에서 git status가 되는지 확인해 주세요.");
  if (!await git(folder, ["rev-parse", "--git-dir"]).catch(() => null)) {
    for (let place = path.resolve(folder); ; place = path.dirname(place)) { if (fs.existsSync(path.join(place, ".git"))) throw unreadable; if (place === path.dirname(place)) return null; }
  }
  const [refs, branch] = await Promise.all([git(folder, ["for-each-ref", "--count=1"]), git(folder, ["symbolic-ref", "--quiet", "HEAD"])]).catch(() => { throw unreadable; });
  if (refs) throw new TextError("지금 브랜치에 커밋이 없거나 읽지 못했습니다. 먼저 커밋해 주세요.");
  // 가리키는 브랜치 파일이 있는데도 읽지 못했으면 첫 커밋 전이 아니라 손상된 것이다.
  if (fs.existsSync(path.resolve(folder, await git(folder, ["rev-parse", "--git-path", branch])))) throw unreadable;
  return null;
}

// 시험할 코드를 지난 기록 없이 파일 하나로 묶는다. 나눠 보내므로 크기를 제한하지 않는다(#306).
// commit이 null이면 지금 파일을 담고 비밀 파일과 설치된 의존성은 뺀다. 첫 커밋 전이면 그 저장소의 제외·변환 설정을 따르고, Git이 없으면 사용자의 폴더에 만들지 않고 임시 Git을 쓴다.
export async function writeSnapshotFile(folder: string, commit: string | null, file: string): Promise<void> {
  const identity = Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((who) => [[`GIT_${who}_NAME`, "web-agent-manager"], [`GIT_${who}_EMAIL`, "web-agent-manager@localhost"]]));
  const pack = async (cwd: string, tree: string, env: NodeJS.ProcessEnv): Promise<void> => {
    const ref = `refs/web-agent-manager/snapshot-${crypto.randomUUID()}`;
    await git(cwd, ["update-ref", ref, await git(cwd, ["commit-tree", "--no-gpg-sign", "-m", "시험할 코드", tree], { ...identity, ...env })], env);
    try { await longGit(cwd, ["bundle", "create", file, ref], env); } finally { await git(cwd, ["update-ref", "-d", ref], env).catch(() => undefined); }
  };
  if (commit) return pack(folder, `${assertCommit(commit)}^{tree}`, {});
  const dependencies = DEPENDENCY_FOLDERS.map((name) => `:(exclude,glob)**/${name}/**`);
  if (await git(folder, ["rev-parse", "--git-dir"]).catch(() => null)) return withSnapshotIndex(folder, null, async (top, env) => pack(top, await git(top, ["write-tree"], env), {}), dependencies);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "wam-snapshot-"));
  try {
    const env = { GIT_DIR: path.join(temporary, "git"), GIT_WORK_TREE: folder };
    await git(folder, ["init", "--quiet"], env);
    await git(folder, ["config", "core.longpaths", "true"], env);
    const paths = path.join(temporary, "paths");
    fs.writeFileSync(paths, [".", `:(exclude,glob)**/${ATTACHMENTS_DIRNAME}/**`, ...dependencies, ...SNAPSHOT_EXCLUDES].map((item) => `${item}\0`).join(""));
    await longGit(folder, ["add", "--all", `--pathspec-from-file=${paths}`, "--pathspec-file-nul"], env);
    await pack(folder, await git(folder, ["write-tree"], env), env);
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
}

// WAM이 넣은 첨부와 스킬 링크가 제출물에 섞이지 않게 이 저장소에서만 숨긴다. 이미 커밋된 것은 목록으로 돌려준다(#211).
export async function hideManagedFiles(cwd: string): Promise<string[]> {
  const patterns = [`${ATTACHMENTS_DIRNAME}/`, "skills/web-agent-manager-*"].map((item) => `**/${item}`);
  const relative = await git(cwd, ["rev-parse", "--git-path", "info/exclude"]).catch(() => null);
  if (!relative) return [];
  const file = path.resolve(cwd, relative);
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const missing = patterns.filter((pattern) => !current.split(/\r?\n/).includes(pattern));
  if (missing.length) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${current}${current && !current.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
  }
  return (await git(cwd, ["ls-files", "-z", "--", `:(glob)**/${ATTACHMENTS_DIRNAME}/**`, ":(glob)**/skills/web-agent-manager-*", ":(glob)**/skills/web-agent-manager-*/**"])).split("\0").filter(Boolean);
}

// 저장소 안에서 이 폴더가 있는 위치. 맨 위 폴더면 빈 글이다.
export async function repositoryPrefix(cwd: string): Promise<string> {
  return git(cwd, ["rev-parse", "--show-prefix"]);
}

// 받은 묶음에서 정해진 브랜치 하나만 가져온다.
export async function importBranch(cwd: string, branch: string, file: string): Promise<void> {
  await longGit(cwd, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", file, `+refs/heads/${branch}:refs/heads/${branch}`]);
}

export async function branchCommit(cwd: string, branch: string): Promise<string | null> {
  return git(cwd, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]).catch(() => null);
}

// 두 커밋 사이에 바뀐 파일을 짧게 요약한다.
export async function changeSummary(cwd: string, from: string, to: string): Promise<string> {
  return git(cwd, ["diff", "--stat=100", "--stat-count=40", `${from}...${to}`]).catch(() => "");
}

// 끝난 작업의 커밋. upload면 나눠 가져갈 묶음의 번호고, bundle이면 옛 버전이 본문에 담은 것(base64)이다. 둘 다 없으면 새 커밋이 없다.
export interface TaskChanges { dirty: string[]; bundle: string | null; upload?: string; size?: number }

// 메인이 나눠 맡긴 작업의 코드를 이 컴퓨터에서 받고 돌려준다. GitHub를 거치지 않는다(#170).
export class ExternalTaskWorkspaces {
  constructor(private readonly database: AppDatabase, private readonly workspaces: Pick<GitWorkspaceService, "ensureTaskWorktree" | "workspacePath">, readonly bundles: BundleStore, private readonly createFolder?: (branch: unknown, file: string) => Promise<string>) {}

  // 요청에 담긴 코드를 파일로 쓴다. 나눠 받아 둔 것이거나, 옛 버전의 메인이 본문에 담은 것(base64)이다.
  private withCode<Result>({ upload, bundle }: Record<string, unknown>, work: (file: string) => Promise<Result>): Promise<Result> {
    if (typeof upload === "string") return this.bundles.use(upload, work);
    if (typeof bundle !== "string" || !bundle) throw new Error("확인할 코드가 올바르지 않습니다.");
    return withBundleFile((file) => { fs.writeFileSync(file, Buffer.from(bundle, "base64"), { mode: 0o600 }); return work(file); });
  }

  private async project(hint: unknown): Promise<{ id: number; path: string }> {
    const id = await resolveMatchingProject(this.database, hint);
    return { id, path: this.workspaces.workspacePath(id) };
  }

  // 메인의 최근 커밋 가운데 이 컴퓨터에도 있는 것. 메인은 그 뒤의 커밋만 보낸다.
  async known(input: Record<string, unknown>): Promise<{ known: string | null }> {
    return { known: await newestKnownCommit((await this.project(input.project)).path, input.commits) };
  }

  // 받은 커밋으로 작업 폴더를 만든다. branch가 없으면 합치기용 브랜치만 최신으로 맞춘다.
  async prepare(input: Record<string, unknown>): Promise<{ ready: true }> {
    const project = await this.project(input.project);
    const source = assertTaskBranch(input.source); const commit = assertCommit(input.commit);
    if (typeof input.bundle === "string" || input.upload) await this.withCode(input, (file) => importBranch(project.path, source, file));
    else await git(project.path, ["update-ref", `refs/heads/${source}`, commit]);
    if (input.branch) await this.workspaces.ensureTaskWorktree(project.id, assertTaskBranch(input.branch), commit);
    return { ready: true };
  }

  // 프로젝트로 등록하지 않은 코드를 새 폴더에 받는다. 제출할 과제를 이 컴퓨터에서 확인할 때 쓴다(#211).
  async receive(input: Record<string, unknown>): Promise<{ folder: string }> {
    if (!this.createFolder) throw new TextError("이 컴퓨터의 WAM은 과제 확인을 지원하지 않습니다.");
    const { createFolder } = this;
    return { folder: await this.withCode(input, (file) => createFolder(input.branch, file)) };
  }

  // 작업 브랜치에 새로 생긴 커밋과, 아직 커밋하지 않은 파일을 돌려준다. chunked면 커밋은 묶음으로 만들어 두고 나눠 가져가게 한다. 옛 버전의 메인에는 본문에 담아 준다.
  async changes(input: Record<string, unknown>): Promise<TaskChanges> {
    const project = await this.project(input.project);
    const branch = assertTaskBranch(input.branch);
    const dirty = await uncommittedFiles(await this.workspaces.ensureTaskWorktree(project.id, branch, null)); const since = assertCommit(input.since);
    if (input.chunked) return { dirty, bundle: null, ...await this.bundles.offer(`${project.id} ${branch}`, (file) => exportBranch(project.path, branch, since, file)) };
    return { dirty, bundle: await withBundleFile(async (file) => await exportBranch(project.path, branch, since, file) ? legacyBundle(file) : null) };
  }
}
