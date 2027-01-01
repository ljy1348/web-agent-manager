import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGitCommand } from "../core/git-command";
import { TextError } from "../core/text-error";

const MAX_LIST_BYTES = 20 * 1024 * 1024;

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

// `--raw -z`로 읽은 변경을 파일마다 `update-index --index-info`에 넣을 값으로 바꾼다. 지운 파일은 모드가 0이다.
function parseRaw(output: string): Map<string, string> {
  const parts = output.split("\0"); const changes = new Map<string, string>();
  for (let at = 0; at + 1 < parts.length; at += 2) {
    const match = /^:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) /.exec(parts[at]);
    if (match) changes.set(parts[at + 1], `${match[1] === "000000" ? "0" : match[1]} ${match[2]}`);
  }
  return changes;
}

// 지우는 것을 먼저 적어, 폴더가 있던 자리에 같은 이름의 파일을 넣을 수 있게 한다.
const indexInfo = (changes: Map<string, string>): string => [...changes].sort(([, left], [, right]) => Number(right.startsWith("0 ")) - Number(left.startsWith("0 "))).map(([file, value]) => `${value}\t${file}\0`).join("");

// 고른 파일만 커밋한다(#431). 일부 변경만 올려 둔 파일은 올려 둔 내용만 넣고, 고르지 않은 파일은 올려 둔 그대로 남긴다.
// 커밋할 내용을 따로 만든 색인에 모으므로 도중에 실패해도 사용자의 색인은 바뀌지 않는다. left는 아직 커밋하지 않은 변경이 남은 파일이다.
export async function commitFiles(cwd: string, files: string[], message: string): Promise<{ output: string; left: string[] }> {
  const [top, prefix = ""] = (await runGitCommand(cwd, ["rev-parse", "--show-toplevel", "--show-prefix"])).stdout.split(/\r?\n/);
  const git = async (args: string[], env: NodeJS.ProcessEnv = {}, input?: string): Promise<string> => (await runGitCommand(top, args, { env: { ...process.env, ...env }, input, maxBuffer: MAX_LIST_BYTES })).stdout;
  const exists = (ref: string): Promise<boolean> => git(["rev-parse", "--verify", "--quiet", ref]).then(() => true, () => false);
  // 병합을 마치는 커밋은 병합에서 온 변경을 모두 담아야 하므로 일부만 커밋할 수 없다.
  for (const ref of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) if (await exists(ref)) {
    await runGitCommand(cwd, ["--literal-pathspecs", "add", "--", ...files]);
    return { output: (await runGitCommand(cwd, ["commit", "-m", message])).stdout.trim(), left: [] };
  }
  const wanted = files.map((file) => path.posix.normalize(`${prefix}${file.replaceAll("\\", "/")}`).replace(/\/$/, ""));
  const picked = parseStatus(await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"])).filter(({ file }) => wanted.some((name) => name === "." || file === name || file.startsWith(`${name}/`)));
  const approved = new Set<string>(); const whole: string[] = []; const left: string[] = [];
  for (const { index, work, file, from } of picked) {
    const conflict = index === "U" || work === "U" || index + work === "AA" || index + work === "DD";
    if (from && index === "R") approved.add(from);
    if (conflict || index === " " || index === "?") whole.push(file);
    // 올려 둔 뒤에 지운 파일은 지운 것으로 커밋한다. 커밋한 적 없는 파일이면 커밋할 것이 없다.
    else if (work === "D") { if (index !== "A" && index !== "R" && index !== "C") whole.push(file); }
    else { approved.add(file); if (work !== " ") left.push(file); }
  }
  if (!approved.size && !whole.length) throw new TextError("고른 파일에 커밋할 변경이 없습니다. 새로고침한 뒤 다시 골라 주세요.");
  const raw = ["--raw", "--no-renames", "--no-abbrev", "-z"]; const empty = (await git(["hash-object", "-t", "tree", "--stdin"], {}, "")).trim();
  const base = await exists("HEAD^{commit}") ? (await git(["rev-parse", "HEAD"])).trim() : empty;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wam-commit-")); const env = { GIT_INDEX_FILE: path.join(directory, "index") };
  try {
    await git(["read-tree", base], env);
    const staged = new Map([...parseRaw(await git(["diff-index", "--cached", ...raw, base]))].filter(([file]) => approved.has(file)));
    if (staged.size) await git(["update-index", "-z", "--index-info"], env, indexInfo(staged));
    if (whole.length) await git(["--literal-pathspecs", "add", "--pathspec-from-file=-", "--pathspec-file-nul"], env, whole.join("\0"));
    const output = (await git(["commit", "-m", message], env)).trim();
    // 커밋한 파일만 사용자의 색인을 새 커밋에 맞춘다. 훅이 고친 내용도 여기에 들어온다.
    const committed = parseRaw(await git(["diff-tree", "-r", ...raw, base, "HEAD"]));
    if (committed.size) await git(["update-index", "-z", "--index-info"], {}, indexInfo(committed));
    return { output, left };
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}
