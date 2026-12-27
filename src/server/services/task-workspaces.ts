import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PROJECT_INSTRUCTION_FILES } from "../core/instruction-files";
import type { AppDatabase } from "../core/database";
import { runGitCommand } from "../core/git-command";
import { SNAPSHOT_EXCLUDES } from "../core/secret-files";
import { ATTACHMENTS_DIRNAME } from "./chat-prompt";
import type { GitWorkspaceService } from "./git-workspaces";
import { resolveMatchingProject } from "./remote-delegation";

const GIT_TIMEOUT_MS = 120_000;
// 컴퓨터끼리 주고받는 코드 묶음의 최대 크기. 본문으로 보낼 때 약 1.3배가 된다.
export const MAX_BUNDLE_BYTES = 40 * 1024 * 1024;
// 상대가 이미 가진 커밋을 찾을 때 보여 줄 최근 커밋 수.
const KNOWN_COMMIT_LIMIT = 300;
const COMMIT = /^[0-9a-f]{40,64}$/;

// 나눠 맡긴 작업이 쓰는 브랜치 이름. 다른 컴퓨터가 보낸 이름도 이 형식만 받는다.
const TASK_BRANCH = /^wam\/[0-9a-f]{8}\/[a-z0-9][a-z0-9-]{0,49}$/;
export function assertTaskBranch(value: unknown): string {
  if (typeof value !== "string" || !TASK_BRANCH.test(value)) throw new Error("작업 브랜치 이름이 올바르지 않습니다.");
  return value;
}
export function assertCommit(value: unknown): string {
  if (typeof value !== "string" || !COMMIT.test(value)) throw new Error("커밋 번호가 올바르지 않습니다.");
  return value;
}

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, isolateFilters?: boolean, input?: string): Promise<string> {
  try {
    return (await runGitCommand(cwd, ["-c", "core.quotePath=false", ...args], { env: env ? { ...process.env, ...env } : process.env, isolateFilters, input, timeout: GIT_TIMEOUT_MS, maxBuffer: 20 * 1024 * 1024 })).stdout.trim();
  } catch (error) {
    const detail = error as { stderr?: string; message?: string };
    throw new Error(detail.stderr?.trim().slice(0, 1_000) || detail.message || "Git 명령을 실행하지 못했습니다.");
  }
}

// 작업 폴더의 현재 커밋. Git 저장소가 아니거나 커밋이 없으면 null이다.
export async function headCommit(cwd: string, ref = "HEAD"): Promise<string | null> {
  return git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]).catch(() => null);
}

// 같은 저장소의 브랜치와 작업 폴더. id는 브랜치 이름이고, 브랜치가 없는 작업 폴더는 그 경로다(#262).
export interface CodePlace { id: string; branch: string | null; folder: string | null; committedAt: string | null; current: boolean }
export async function codePlaces(cwd: string): Promise<CodePlace[]> {
  const [top, trees, refs] = await Promise.all([
    git(cwd, ["rev-parse", "--show-toplevel"]), git(cwd, ["worktree", "list", "--porcelain", "-z"]),
    git(cwd, ["for-each-ref", "--sort=-committerdate", "--format=%(refname) %(committerdate:iso-strict)", "refs/heads"]),
  ]);
  const folders = trees.split("\0\0").map((block) => block.split("\0")).flatMap((lines) => {
    const value = (name: string): string | null => lines.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1) ?? null;
    const folder = value("worktree");
    return folder && !lines.includes("bare") && fs.existsSync(folder) ? [{ folder, branch: value("branch"), head: value("HEAD") }] : [];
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

async function withTemporaryFile<Result>(work: (file: string) => Promise<Result>): Promise<Result> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wam-bundle-"));
  try { return await work(path.join(directory, `${crypto.randomUUID()}.bundle`)); } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

// 브랜치에서 상대에게 없는 커밋만 파일 하나로 묶는다. 새 커밋이 없으면 null이다.
export async function exportBranch(cwd: string, branch: string, known: string | null): Promise<string | null> {
  const range = [`refs/heads/${branch}`, ...(known ? [`^${known}`] : [])];
  if (await git(cwd, ["rev-list", "--count", ...range]) === "0") return null;
  return createBundle(cwd, range, "그 컴퓨터의 저장소를 먼저 최신으로 맞춰 주세요.");
}

// 커밋을 파일 하나로 묶어 base64로 돌려준다. 너무 크면 할 일을 함께 알린다.
async function createBundle(cwd: string, range: string[], hint: string): Promise<string> {
  return withTemporaryFile(async (file) => {
    await git(cwd, ["bundle", "create", file, ...range]);
    if (fs.statSync(file).size > MAX_BUNDLE_BYTES) throw new Error(`컴퓨터끼리 주고받을 코드가 너무 큽니다(최대 ${MAX_BUNDLE_BYTES / 1024 / 1024}MB). ${hint}`);
    return fs.readFileSync(file).toString("base64");
  });
}

// 현재 커밋까지의 기록 전체를 묶는다. 저장소가 없는 곳에서도 새로 받은 것처럼 열 수 있다(#211).
export async function exportHead(cwd: string): Promise<string> {
  return createBundle(cwd, ["HEAD"], "큰 파일을 저장소에서 빼 주세요.");
}

// 커밋하지 않은 파일까지 지금 작업 폴더의 사본을 묶는다. 작업 폴더와 스테이징은 건드리지 않고, .gitignore에 있는 파일과 커밋하지 않은 비밀 파일과 지난 커밋 기록은 넣지 않는다(#213).
// allowed는 사용자가 보고 보내기로 한 커밋하지 않은 파일이다. 나머지는 커밋된 내용으로 넣고, null이면 가리지 않는다. held는 사용자가 본 적 없이 커밋된 내용이라 커밋된 것이라도 되돌리거나 뺀다. base를 주면 그 시점의 파일을 앞 커밋으로 넣어 받는 쪽이 바뀐 곳을 볼 수 있다. ref를 주면 작업 폴더가 없는 브랜치의 커밋된 파일을 묶는다.
export async function exportSnapshot(cwd: string, base: string | null, source: string | null = null, allowed: string[] | null = null, held: HeldFile[] = []): Promise<string> {
  const identity = Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((who) => [[`GIT_${who}_NAME`, "web-agent-manager"], [`GIT_${who}_EMAIL`, "web-agent-manager@localhost"]]));
  const ref = `refs/web-agent-manager/snapshot-${crypto.randomUUID()}`;
  return withSnapshotIndex(cwd, source, async (top, index) => {
    const env = { ...identity, ...index };
    if (!source && allowed) {
      // 인덱스에 담은 뒤에 가려서, 담는 사이에 생긴 파일도 빠지지 않게 한다.
      const known = new Set(allowed); const hidden = (await indexChanges(top, index)).filter((item) => !known.has(item.file));
      if (hidden.length) await git(top, ["update-index", "-z", "--index-info"], env, undefined, hidden.map((item) => `${item.mode} ${item.blob}\t${item.file}\0`).join(""));
    }
    const tree = await treeWithoutHeld(top, index, held);
    // 이전 코드에도 가려야 할 파일이 커밋돼 있을 수 있다.
    const parent = base ? await git(top, ["commit-tree", "--no-gpg-sign", "-m", "이전 코드", await withSnapshotIndex(top, assertCommit(base), (_top, before) => treeWithoutHeld(top, before, held))], env) : null;
    const commit = await git(top, ["commit-tree", "--no-gpg-sign", "-m", "검사할 코드", ...(parent ? ["-p", parent] : []), tree], env);
    await git(top, ["update-ref", ref, commit]);
    try { return await createBundle(top, [ref], "큰 파일을 .gitignore에 넣어 주세요."); } finally { await git(top, ["update-ref", "-d", ref]).catch(() => undefined); }
  });
}

// 임시 인덱스에서 사용자가 본 적 없는 내용을 되돌리거나 빼고 트리로 만든다.
async function treeWithoutHeld(top: string, env: { GIT_INDEX_FILE: string }, held: HeldFile[]): Promise<string> {
  const kept = held.length ? stillHeld(held, listEntries(await git(top, ["ls-files", "--stage", "-z"], env))) : [];
  if (kept.length) await git(top, ["update-index", "-z", "--index-info"], env, undefined, kept.map(({ file, entry, to }) => `${to ?? `0 ${"0".repeat(entry.split(" ")[1].length)}`}\t${file}\0`).join(""));
  return git(top, ["write-tree"], env);
}

// 사본에 들어갈 파일을 임시 인덱스에 담는다. 사용자의 작업 폴더와 스테이징은 건드리지 않는다.
async function withSnapshotIndex<Result>(cwd: string, source: string | null, work: (top: string, env: { GIT_INDEX_FILE: string }) => Promise<Result>): Promise<Result> {
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wam-index-"));
  const env = { GIT_INDEX_FILE: path.join(directory, "index") };
  try {
    if (source || await headCommit(top)) await git(top, ["read-tree", source ?? "HEAD"], env);
    if (!source) {
      // 하위 모듈은 내용이 사본에 들어가지 않는다. 바뀌었는지 보려고 그 안의 설정으로 Git을 실행하지 않게 뺀다.
      const modules = [...listEntries(await git(top, ["ls-files", "--stage", "-z"], env))].filter(([, entry]) => entry.startsWith("160000 ")).map(([file]) => `:(top,exclude,literal)${file}`);
      const paths = path.join(directory, "paths");
      fs.writeFileSync(paths, [".", `:(exclude,glob)**/${ATTACHMENTS_DIRNAME}/**`, ...SNAPSHOT_EXCLUDES, ...modules].join("\0"));
      await git(top, ["add", "--all", `--pathspec-from-file=${paths}`, "--pathspec-file-nul"], env, true);
    }
    return await work(top, env);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

// 사본에 커밋된 내용과 다르게 들어갈 파일. 검사하기 전에 사용자에게 보여 준다.
export async function snapshotChanges(cwd: string): Promise<string[]> {
  return withSnapshotIndex(cwd, null, async (top, env) => (await indexChanges(top, env)).map((item) => item.file));
}

// 빈 파일의 내용번호(SHA-1, SHA-256). 내용이 같아도 같은 파일이라고 볼 수 없다.
export const EMPTY_BLOBS: readonly string[] = ["e69de29bb2d1d6434b8b29ae775ad8c2e48c5391", "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813"];

// 마지막 커밋과 다른 모든 파일. 이름이 비밀로 보여 사본에서 빼는 파일도 넣는다.
// outside는 커밋에 없는 파일(새 파일, 스테이징만 한 파일, 무시한 파일)이고 통째로 무시한 폴더는 "/"로 끝나는 이름 하나다. changed는 커밋에 있지만 고쳐 둔 파일이다. ids는 작업 폴더와 스테이징에 있는 내용번호다.
export async function localFiles(cwd: string): Promise<{ outside: string[]; changed: string[]; ids: Map<string, string>; staged: string[] }> {
  const top = await workspaceTop(cwd); const outside: string[] = []; const changed: string[] = []; const staged = new Set<string>();
  for (const line of (await git(top, ["status", "--porcelain=v2", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching"], undefined, true)).split("\0")) {
    const other = line.match(/^[?!] ([^]+)$/); if (other) { outside.push(other[1]); continue; }
    const unmerged = line.match(/^u (?:\S+ ){9}([^]+)$/); if (unmerged) { changed.push(unmerged[1]); continue; }
    const match = line.match(/^1 \S+ \S+ \S+ \S+ \S+ (\S+) (\S+) ([^]+)$/); if (!match) continue;
    const [, head, index, file] = match;
    (/^0+$/.test(head) ? outside : changed).push(file);
    if (index !== head && !/^0+$/.test(index) && !EMPTY_BLOBS.includes(index)) staged.add(index);
  }
  // Git에게 바뀌어도 알리지 말라고 해 둔 파일(skip-worktree, assume-unchanged)은 위 목록에 나오지 않는다.
  const quiet = (await git(top, ["ls-files", "-v", "-z"])).split("\0").filter((line) => /^[a-zS] /.test(line)).map((line) => line.slice(2));
  const ids = await contentIds(top, [...outside, ...changed, ...quiet]);
  if (quiet.length) {
    const committed = await committedFiles(top, "HEAD");
    for (const file of quiet) if (ids.has(file) && !changed.includes(file) && !committed.get(file)?.endsWith(` ${ids.get(file)}`)) changed.push(file);
  }
  return { outside, changed, ids, staged: [...staged] };
}

// Git이 알려 준 목록에서 파일마다 "모드 내용번호"를 읽는다.
function listEntries(output: string): Map<string, string> {
  return new Map([...output.split("\0")].flatMap((line) => { const match = line.match(/^(\d+) (?:[a-z]+ )?([0-9a-f]{40,64})[^\t]*\t([^]+)$/); return match ? [[match[3], `${match[1]} ${match[2]}`] as const] : []; }));
}

// 커밋된 파일과 그 내용번호. 커밋이 없으면 비어 있다.
export async function committedFiles(cwd: string, ref: string): Promise<Map<string, string>> {
  return listEntries(await headCommit(cwd, ref) ? await git(cwd, ["ls-tree", "-r", "-z", "--full-tree", ref]) : "");
}

// 사용자가 본 적 없는데 고치면서 커밋에 들어간 파일. 사용자의 내용과 고친 내용이 섞일 수 있어 더 고쳐도 계속 가린다. to는 되돌릴 내용이고, 없으면 뺀다.
export interface HeldFile { file: string; to: string | null }
export function stillHeld(held: HeldFile[], files: Map<string, string>): Array<HeldFile & { entry: string }> {
  return held.flatMap((item) => { const entry = files.get(item.file); return entry && entry !== item.to ? [{ ...item, entry }] : []; });
}

// 작업 폴더에 있는 파일의 내용번호. 커밋했을 때와 같은 값이라 이름을 바꿔 복사한 것도 알아본다. 빈 파일, 링크, 1MB가 넘는 파일은 뺀다.
export async function contentIds(cwd: string, files: string[]): Promise<Map<string, string>> {
  const top = await workspaceTop(cwd);
  const wanted = files.filter((file) => { const stat = /^"|[\r\n]/.test(file) ? null : fs.lstatSync(path.join(top, file), { throwIfNoEntry: false }); return stat?.isFile() && stat.size > 0 && stat.size <= 1024 * 1024; });
  if (!wanted.length) return new Map();
  const ids = (await git(top, ["hash-object", "--stdin-paths"], undefined, true, `${wanted.join("\n")}\n`)).split("\n");
  return new Map(wanted.map((file, index) => [file, ids[index]]));
}

// 작업 폴더의 맨 위 경로. 폴더마다 보여 준 파일을 따로 기억할 때 이름으로 쓴다.
export async function workspaceTop(cwd: string): Promise<string> { return git(cwd, ["rev-parse", "--show-toplevel"]); }

// 임시 인덱스에서 커밋된 것과 다른 파일과, 커밋된 내용으로 되돌릴 때 쓸 값. 지운 파일은 내용이 없어 뺀다.
async function indexChanges(top: string, env: { GIT_INDEX_FILE: string }): Promise<Array<{ file: string; mode: string; blob: string }>> {
  const base = await headCommit(top) ?? await git(top, ["hash-object", "-t", "tree", "--stdin"], undefined, undefined, "");
  const parts = (await git(top, ["diff-index", "--cached", "--raw", "--no-renames", "--no-abbrev", "-z", base], env)).split("\0");
  return parts.flatMap((line, index) => {
    const match = index % 2 === 0 ? line.match(/^:(\d+) \d+ ([0-9a-f]+) [0-9a-f]+ ([A-Z])/) : null;
    return match && match[3] !== "D" ? [{ file: parts[index + 1], mode: match[1], blob: match[2] }] : [];
  });
}

// 바뀐 곳만 볼 때 견줄 커밋을 찾는다. 지난 검사 때 커밋이 먼저고, 없으면 기본 브랜치와 갈라진 곳이다. 바뀐 것이 없으면 null이다.
export async function changeBase(cwd: string, previous: string | null, source: string | null = null): Promise<string | null> {
  const head = await headCommit(cwd, source ?? "HEAD");
  if (!head) return null;
  const dirty = !source && (await uncommittedFiles(cwd)).length > 0;
  if (previous && await git(cwd, ["merge-base", "--is-ancestor", assertCommit(previous), head]).then(() => true, () => false)) return previous !== head || dirty ? previous : null;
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

// 묶음을 빈 폴더에 새로 받은 저장소로 푼다.
export async function checkoutBundle(folder: string, branch: string, bundle: string): Promise<void> {
  await withTemporaryFile(async (file) => {
    fs.writeFileSync(file, Buffer.from(bundle, "base64"), { mode: 0o600 });
    await git(folder, ["init", "--quiet"]);
    const [, ref] = (await git(folder, ["bundle", "list-heads", file])).split("\n")[0].split(" ");
    await git(folder, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", file, `${ref}:refs/heads/${branch}`]);
    await git(folder, ["checkout", "--quiet", branch]);
  });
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
export async function importBranch(cwd: string, branch: string, bundle: string): Promise<void> {
  await withTemporaryFile(async (file) => {
    fs.writeFileSync(file, Buffer.from(bundle, "base64"), { mode: 0o600 });
    await git(cwd, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", file, `+refs/heads/${branch}:refs/heads/${branch}`]);
  });
}

export async function branchCommit(cwd: string, branch: string): Promise<string | null> {
  return git(cwd, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]).catch(() => null);
}

// 두 커밋 사이에 바뀐 파일을 짧게 요약한다.
export async function changeSummary(cwd: string, from: string, to: string): Promise<string> {
  return git(cwd, ["diff", "--stat=100", "--stat-count=40", `${from}...${to}`]).catch(() => "");
}

// 메인이 나눠 맡긴 작업의 코드를 이 컴퓨터에서 받고 돌려준다. GitHub를 거치지 않는다(#170).
export class ExternalTaskWorkspaces {
  constructor(private readonly database: AppDatabase, private readonly workspaces: Pick<GitWorkspaceService, "ensureTaskWorktree" | "workspacePath">, private readonly createFolder?: (input: Record<string, unknown>) => Promise<string>) {}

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
    if (typeof input.bundle === "string") await importBranch(project.path, source, input.bundle);
    else await git(project.path, ["update-ref", `refs/heads/${source}`, commit]);
    if (input.branch) await this.workspaces.ensureTaskWorktree(project.id, assertTaskBranch(input.branch), commit);
    return { ready: true };
  }

  // 프로젝트로 등록하지 않은 코드를 새 폴더에 받는다. 제출할 과제를 이 컴퓨터에서 확인할 때 쓴다(#211).
  async receive(input: Record<string, unknown>): Promise<{ folder: string }> {
    if (!this.createFolder) throw new Error("이 컴퓨터의 WAM은 과제 확인을 지원하지 않습니다.");
    return { folder: await this.createFolder(input) };
  }

  // 작업 브랜치에 새로 생긴 커밋과, 아직 커밋하지 않은 파일을 돌려준다.
  async changes(input: Record<string, unknown>): Promise<{ dirty: string[]; bundle: string | null }> {
    const project = await this.project(input.project);
    const branch = assertTaskBranch(input.branch);
    return { dirty: await uncommittedFiles(await this.workspaces.ensureTaskWorktree(project.id, branch, null)), bundle: await exportBranch(project.path, branch, assertCommit(input.since)) };
  }
}
