import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { inRepositoryTurn, runGitCommand } from "../core/git-command";
import { createLogger } from "../core/logger";
import { errorValue, TextError } from "../core/text-error";

const log = createLogger("commit-selection");
const MAX_LIST_BYTES = 20 * 1024 * 1024;
// 다른 Git 작업이 색인을 잠그고 있으면 이 시간 동안, 이 간격으로 다시 해 본다.
const INDEX_WAIT_MS = 2_000;
const INDEX_RETRY_MS = 200;
const RAW = ["--raw", "--no-renames", "--no-abbrev", "-z"];
const ADD_LIST = ["--literal-pathspecs", "add", "--pathspec-from-file=-", "--pathspec-file-nul"];

type Git = (args: string[], env?: NodeJS.ProcessEnv, input?: string) => Promise<string>;
// 파일마다 색인에 넣을 `모드 식별자`. 견주는 기준과 같은 파일은 없다.
type Entries = Map<string, string>;
// left는 아직 커밋하지 않은 변경이 남은 파일, stale은 커밋했지만 사용자의 색인을 맞추지 못한 파일이다.
export interface CommitResult { output: string; left: string[]; stale: string[] }

interface StatusEntry { index: string; work: string; file: string; from: string | null }

// `status --porcelain=v1 -z`를 읽는다. 이름을 바꾼 파일은 바로 뒤에 옛 이름이 온다.
function parseStatus(output: string): StatusEntry[] {
  const parts = output.split("\0"); const entries: StatusEntry[] = [];
  for (let at = 0; at < parts.length; at += 1) {
    const [index, work, file] = [parts[at][0], parts[at][1], parts[at].slice(3)];
    if (file) entries.push({ index, work, file, from: /[RC]/.test(index + work) ? parts[at += 1] : null });
  }
  return entries;
}

// `--raw -z`로 읽은 변경을 파일마다 `update-index --index-info`에 넣을 값으로 바꾼다. 지운 파일은 모드가 0이고, 충돌한 파일은 지운 것과 구별해 적는다.
function parseRaw(output: string): Entries {
  const parts = output.split("\0"); const changes: Entries = new Map();
  for (let at = 0; at + 1 < parts.length; at += 2) {
    const match = /^:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) (\w)/.exec(parts[at]);
    if (match) changes.set(parts[at + 1], match[3] === "U" ? "충돌" : `${match[1] === "000000" ? "0" : match[1]} ${match[2]}`);
  }
  return changes;
}

// 지우는 것을 먼저 적어, 폴더가 있던 자리에 같은 이름의 파일을 넣을 수 있게 한다.
const indexInfo = (changes: Entries): string => [...changes].sort(([, left], [, right]) => Number(right.startsWith("0 ")) - Number(left.startsWith("0 "))).map(([file, value]) => `${value}\t${file}\0`).join("");

// 고른 경로를 Git이 쓰는 모양으로 적는다. 역슬래시는 윈도우에서만 폴더 구분이고, 다른 곳에서는 파일 이름의 글자다.
const gitPath = (file: string): string => process.platform === "win32" ? file.replaceAll("\\", "/") : file;

// 바뀐 파일을 나눈다. approved는 올려 둔 내용만, whole은 파일 전체를 커밋하고, others는 고르지 않아 커밋에 들어가면 안 되는 파일이다.
function sortChanges(entries: StatusEntry[], wanted: string[]): { approved: Set<string>; whole: string[]; left: string[]; others: Set<string> } {
  const approved = new Set<string>(); const whole: string[] = []; const left: string[] = []; const others = new Set<string>();
  for (const { index, work, file, from } of entries) {
    const conflict = index === "U" || work === "U" || index + work === "AA" || index + work === "DD"; const renamed = from && (index === "R" || work === "R");
    if (!wanted.some((name) => name === "." || file === name || file.startsWith(`${name}/`))) { others.add(file.replace(/\/$/, "")); if (renamed) others.add(from); continue; }
    if (from && index === "R") approved.add(from);
    if (conflict || index === " " || index === "?") whole.push(file);
    // 올려 둔 뒤에 지운 파일은 지운 것으로 커밋한다. 커밋한 적 없는 파일이면 커밋할 것이 없다.
    else if (work === "D") { if (index !== "A" && index !== "R" && index !== "C") whole.push(file); }
    else { approved.add(file); if (work !== " ") left.push(file); }
  }
  // 이름을 바꾼 자리에 다시 만든 파일처럼, 다른 항목에서 고른 파일은 넣어도 된다.
  for (const file of [...approved, ...whole]) others.delete(file);
  return { approved, whole, left, others };
}

// 커밋을 만들고 만들어진 것을 찾는다. hash는 마지막 커밋, parents는 우리가 만든 커밋 바로 아래의 커밋이다.
// 그사이 다른 커밋이 앞뒤로 들어오거나 훅이 커밋을 고치고 더할 수 있어, HEAD로 짐작하지 않고 HEAD의 기록(reflog)에 남긴 표시로 찾는다.
// 커밋한 뒤에 도는 훅 때문에 Git이 실패로 끝나도 커밋이 있으면 만든 것이다.
async function makeCommit(git: Git, env: NodeJS.ProcessEnv, message: string): Promise<{ hash: string; parents: string; output: string }> {
  const mark = `commit (WAM ${crypto.randomUUID().slice(0, 8)})`; let output = ""; let failure: unknown;
  try { output = (await git(["-c", "core.logAllRefUpdates=true", "commit", "-m", message], { ...env, GIT_REFLOG_ACTION: mark })).trim(); } catch (error) { failure = error; }
  const records = (await git(["log", "-g", "-n", "20", "--format=%H%x00%P%x00%gs", "HEAD"]).catch(() => "")).split("\n").map((line) => line.split("\0"));
  const made = new Map(records.filter(([, , action]) => action?.startsWith(`${mark}:`)).map(([hash, parents]) => [hash, parents]));
  const [hash] = made.keys();
  if (!hash) throw failure ?? new TextError("커밋이 만들어졌는지 확인하지 못했습니다. 최근 커밋을 확인한 뒤 다시 시도해 주세요.", {}, 409);
  let parents = made.get(hash)!;
  while (made.has(parents)) parents = made.get(parents)!;
  return { hash, parents, output };
}

// 만든 커밋을 없던 것으로 하고, 사용자에게 알릴 오류를 돌려준다. 그 위에 다른 커밋이 올라왔으면 Git이 거절하므로 남의 커밋은 지우지 않는다.
async function takeBack(git: Git, hash: string, parents: string, reason: unknown): Promise<TextError> {
  const [parent] = parents.split(" ");
  return git(["update-ref", "-m", "WAM: take back the commit", ...(parent ? ["HEAD", parent, hash] : ["-d", "HEAD", hash])]).then(
    () => new TextError("{reason} 그래서 커밋을 취소했습니다. 올려 둔 상태는 그대로이니 확인한 뒤 다시 커밋해 주세요.", { reason: errorValue(reason) }, 409),
    () => new TextError("{reason} 그런데 커밋 {commit}을 취소하지 못했습니다. 이 커밋을 직접 확인해 주세요.", { reason: errorValue(reason), commit: hash.slice(0, 10) }, 409));
}

// 커밋한 파일만 사용자의 색인을 새 커밋에 맞춘다. 훅이 고친 내용도 여기에 들어온다. 커밋하는 사이에 색인에서 바뀐 파일은 새로 올린 것이므로 그대로 둔다.
// 커밋은 이미 됐으므로 색인이 잠겨 있으면 잠시 다시 해 보고, 끝내 안 되면 맞추지 못한 파일을 돌려준다.
async function matchIndex(git: Git, readIndex: () => Promise<Entries>, before: Entries, committed: Entries): Promise<string[]> {
  const targets = [...committed].filter(([file, value]) => before.get(file) !== value); const until = Date.now() + INDEX_WAIT_MS;
  while (targets.length) {
    try {
      const now = await readIndex(); const same = new Map(targets.filter(([file]) => now.get(file) === before.get(file)));
      if (same.size) await git(["update-index", "-z", "--index-info"], {}, indexInfo(same));
      break;
    } catch (error) {
      if (Date.now() >= until) { log.warn("커밋한 뒤 색인을 맞추지 못했습니다", { error }); return targets.map(([file]) => file); }
      await sleep(INDEX_RETRY_MS);
    }
  }
  return [];
}

// 고른 파일만 커밋한다(#431). 일부 변경만 올려 둔 파일은 올려 둔 내용만 넣고, 고르지 않은 파일은 올려 둔 그대로 남긴다.
// 커밋할 내용을 따로 만든 색인에 모으므로 도중에 실패해도 사용자의 색인은 바뀌지 않는다.
export function commitFiles(cwd: string, files: string[], message: string): Promise<CommitResult> {
  return inRepositoryTurn(cwd, () => commitPicked(cwd, files, message));
}

// 차례가 된 커밋 하나를 한다. 커밋이 승인한 것과 다르면 취소하고, 확인을 마친 뒤에 생긴 문제는 실패로 알리지 않는다.
async function commitPicked(cwd: string, files: string[], message: string): Promise<CommitResult> {
  const [top, prefix = ""] = (await runGitCommand(cwd, ["rev-parse", "--show-toplevel", "--show-prefix"])).stdout.split(/\r?\n/);
  const git: Git = async (args, env = {}, input) => (await runGitCommand(top, args, { env: { ...process.env, ...env }, input, maxBuffer: MAX_LIST_BYTES })).stdout;
  const resolve = (ref: string): Promise<string> => git(["rev-parse", "--verify", "--quiet", ref]).then((hash) => hash.trim(), () => "");
  // 병합을 마치는 커밋은 병합에서 온 변경을 모두 담아야 하므로 일부만 커밋할 수 없다.
  for (const ref of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) if (await resolve(ref)) {
    await runGitCommand(cwd, ["--literal-pathspecs", "add", "--", ...files]);
    return { output: (await runGitCommand(cwd, ["commit", "-m", message])).stdout.trim(), left: [], stale: [] };
  }
  const wanted = files.map((file) => path.posix.normalize(`${prefix}${gitPath(file)}`).replace(/\/$/, ""));
  const { approved, whole, left, others } = sortChanges(parseStatus(await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"])), wanted);
  if (!approved.size && !whole.length) throw new TextError("고른 파일에 커밋할 변경이 없습니다. 새로고침한 뒤 다시 골라 주세요.");
  const head = await resolve("HEAD^{commit}"); const base = head || (await git(["hash-object", "-t", "tree", "--stdin"], {}, "")).trim();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wam-commit-")); const env = { GIT_INDEX_FILE: path.join(directory, "index") };
  // 색인에서 base와 다른 항목을 읽는다. env를 주지 않으면 사용자의 색인이다.
  const readIndex = async (from: NodeJS.ProcessEnv = {}): Promise<Entries> => parseRaw(await git(["diff-index", "--cached", ...RAW, base], from));
  // 일부만 올려 둔 파일을 지금 통째로 올리면 색인에 들어갈 값을 읽는다.
  const readWhole = async (): Promise<Entries> => {
    const copy = { GIT_INDEX_FILE: path.join(directory, "whole") }; fs.copyFileSync(env.GIT_INDEX_FILE, copy.GIT_INDEX_FILE);
    await git(ADD_LIST, copy, left.join("\0")); return readIndex(copy);
  };
  try {
    await git(["read-tree", base], env);
    const before = await readIndex(); const staged = new Map([...before].filter(([file]) => approved.has(file)));
    if (staged.size) await git(["update-index", "-z", "--index-info"], env, indexInfo(staged));
    if (whole.length) await git(ADD_LIST, env, whole.join("\0"));
    const wholeBefore = left.length ? await readWhole() : new Map();
    const { hash, parents, output } = await makeCommit(git, env, message); let committed: Entries;
    try {
      if (parents !== head) throw new TextError("커밋하는 사이에 이 저장소에 다른 커밋이 들어왔습니다.");
      committed = parseRaw(await git(["diff-tree", "-r", ...RAW, base, hash]));
      // 훅이 형식을 고치거나 만든 파일을 더하는 것은 괜찮다. 일부만 승인한 파일이 통째로 들어갔거나 고르지 않은 변경이 들어갔을 때만 취소한다.
      const redone = left.filter((file) => committed.has(file) && committed.get(file) !== before.get(file)); const wholeAfter = redone.length ? await readWhole() : new Map();
      const unapproved = [...redone.filter((file) => [wholeBefore.get(file), wholeAfter.get(file)].includes(committed.get(file))), ...[...committed.keys()].filter((file) => others.has(file))];
      if (unapproved.length) throw new TextError("커밋할 때 실행된 훅이 승인하지 않은 변경까지 커밋에 넣었습니다: {files}.", { files: unapproved.join(", ") });
    } catch (error) { throw await takeBack(git, hash, parents, error); }
    return { output, left, stale: await matchIndex(git, readIndex, before, committed) };
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch((error: unknown) => log.warn("커밋에 쓴 임시 폴더를 지우지 못했습니다", { directory, error }));
  }
}
