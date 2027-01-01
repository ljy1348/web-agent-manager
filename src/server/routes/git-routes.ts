import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { promisify } from "node:util";
import { Router, type Request } from "express";
import type { AppDatabase } from "../core/database";
import { isLimitedViewer, requireAdmin, requireRegularAccount, type AuthenticatedRequest } from "../core/auth";
import { requireTrustedNetworkOrMfa } from "../core/network";
import { ghEnvironment, inRepositoryTurn, runGitCommand, unlessOutsideRepository, withoutFailureSecrets, withoutUrlSecrets } from "../core/git-command";
import { writeAudit } from "../core/audit";
import { assertNonSensitiveRelativePath, getProjectPath, resolveNonSensitiveProjectPath, resolveProjectPath } from "./helpers";
import { assertGitBranch, type GitWorkspaceInfo, type GitWorkspaceService } from "../services/git-workspaces";
import type { ChatMoveService } from "../services/chat-move";
import { GitDataCache } from "../services/git-cache";
import { commitFiles, readChangeStates } from "../services/commit-selection";
import { GitHunkReviewService, type HunkDecision } from "../services/git-hunk-review";
import { GithubAutoMergeService } from "../services/github-auto-merge";
import { TextError } from "../core/text-error";
import { phrase } from "../../shared/i18n";

const runFile = promisify(execFile);

interface GitChange {
  path: string;
  oldPath?: string;
  indexStatus: string;
  worktreeStatus: string;
  // 커밋할 때 본 그대로인지 견줄 값. 읽지 못했으면 비어 있다.
  state?: string;
}

interface GitCommit {
  hash: string;
  author: string;
  date: string;
  subject: string;
}

type GhObject = Record<string, unknown>;

// 지정 작업 디렉터리에서 인자 배열 기반 명령을 실행한다.
export async function run(command: string, args: string[], cwd: string): Promise<string> {
  if (command === "git") return (await runGitCommand(cwd, args)).stdout.trim();
  try {
    return (await runFile(command, args, { cwd, timeout: 30_000, maxBuffer: 5 * 1024 * 1024, env: command === "gh" ? await ghEnvironment(cwd, args) : process.env })).stdout.trim();
  } catch (error) { throw withoutFailureSecrets(error); }
}

// 파일 이름의 대괄호·별표를 Git이 패턴으로 해석해 고르지 않은 파일까지 처리하지 않게 한다(#176).
const LITERAL_PATHS = "--literal-pathspecs";

// `git diff --no-index`는 일반 git diff와 달리 unix diff처럼 차이가 있으면 종료 코드 1을 반환해
// execFile이 예외로 던진다 — 1은 "차이가 있다"는 정상 결과이므로 stdout을 그대로 쓰고, 그 외 코드만
// 진짜 실패로 취급한다.
async function runNoIndexDiff(args: string[], cwd: string): Promise<string> {
  try {
    return (await runGitCommand(cwd, args)).stdout.trim();
  } catch (error) {
    const withStdout = error as { code?: number; stdout?: string };
    if (withStdout.code === 1 && typeof withStdout.stdout === "string") return withStdout.stdout.trim();
    throw error;
  }
}

// 클라이언트에서 전달한 파일 필터를 프로젝트 경계 안의 Git 경로 목록으로 정리한다.
function queryFiles(value: unknown): string[] {
  const values = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return values.map((item) => String(item).trim()).filter(Boolean);
}

// 파일 API와 같이 내부망에서만 숨김·민감 경로 조회를 허용한다.
function gitFileAccess(request: Request): { allowHidden: boolean } {
  const { trustedNetwork, authUser } = request as AuthenticatedRequest;
  return { allowHidden: trustedNetwork === true && authUser?.role === "admin" };
}

// Git status가 나열한 개별 경로가 파일 API 민감 경로 정책을 통과하는지 확인한다.
function allowGitFilePath(relativePath: string, request: Request): boolean {
  try {
    assertNonSensitiveRelativePath(relativePath, gitFileAccess(request));
    return true;
  } catch {
    return false;
  }
}

// 관리자가 아니면 변경 목록에서도 이름만으로 민감한 파일을 뺀다. diff와 같은 기준이다.
function visibleGitPaths(paths: Array<string | undefined>, request: Request): boolean {
  return (request as AuthenticatedRequest).authUser?.role === "admin" || paths.every((file) => !file || allowGitFilePath(file, request));
}

// `git status --short`의 한 줄에 적힌 경로. 이름을 바꾼 파일은 옛 이름과 새 이름 둘이다.
function shortStatusPaths(line: string): string[] {
  return line.startsWith("## ") ? [] : line.slice(2).trim().split(" -> ").map(unquoteGitPath);
}

// Git이 따옴표로 감싼 경로(8진수로 적은 한글 등)를 원래 글자로 되돌린다.
function unquoteGitPath(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) return value;
  const escapes: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v" };
  return Buffer.concat([...value.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/gs)].map(([, octal, escaped, plain]) => octal ? Buffer.from([parseInt(octal, 8)]) : Buffer.from(escaped ? escapes[escaped] ?? escaped : plain))).toString("utf8");
}

// 파일 하나의 diff가 다루는 옛 경로와 새 경로. 읽지 못하면 빈 목록이다.
function diffPaths(section: string): string[] {
  const header = section.split(/^@@ /m, 1)[0].split("\n");
  const named = header.flatMap((line) => {
    const match = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line); if (match) return [unquoteGitPath(match[1])];
    const file = /^(?:---|\+\+\+) (.+?)\t?$/.exec(line); if (!file || file[1] === "/dev/null") return [];
    return [unquoteGitPath(file[1]).replace(/^[ab]\//, "")];
  });
  if (named.length) return named;
  // 바이너리나 권한만 바뀐 파일은 첫 줄에만 경로가 있고, 두 경로가 같다.
  const quoted = /^diff --git ("(?:[^"\\]|\\.)*") "/.exec(header[0]); if (quoted) return [unquoteGitPath(quoted[1]).replace(/^a\//, "")];
  const rest = header[0].slice("diff --git ".length); const half = (rest.length - 1) / 2; const path = rest.slice(2, half);
  return rest === `a/${path} b/${path}` ? [path] : [];
}

// 여러 파일의 diff에서 보여주면 안 되는 파일을 뺀다. 경로를 읽지 못한 파일도 뺀다.
export function withoutHiddenDiffs(diff: string, allowed: (path: string) => boolean): { diff: string; hiddenFiles: number } {
  let hiddenFiles = 0;
  // diff 본문은 공백·+·-·\로 시작하므로, 이 두 줄은 파일 내용으로 흉내 낼 수 없다.
  const kept = diff.split(/^(?=diff --git |From [0-9a-f]{40} )/m).filter((section) => {
    if (!section.startsWith("diff --git ")) return true;
    const paths = diffPaths(section);
    if (paths.length && paths.every(allowed)) return true;
    hiddenFiles += 1; return false;
  });
  return { diff: kept.join(""), hiddenFiles };
}

// porcelain status -z 출력을 변경 파일 카드에 필요한 구조로 변환한다.
function parseStatus(output: string): GitChange[] {
  const tokens = output.split("\0").filter(Boolean);
  const changes: GitChange[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const code = token.slice(0, 2);
    const path = token.slice(2).trimStart();
    if (code.startsWith("R") || code.startsWith("C")) {
      const oldPath = tokens[index + 1];
      index += 1;
      changes.push({ path, oldPath, indexStatus: code[0], worktreeStatus: code[1] });
    } else {
      changes.push({ path, indexStatus: code[0], worktreeStatus: code[1] });
    }
  }
  return changes;
}

// `git diff --numstat -z` 출력을 경로별 추가·삭제 줄 수로 바꾼다. 바이너리 파일은 줄 수가 없어 뺀다.
export function parseNumstat(output: string): Map<string, { additions: number; deletions: number }> {
  const tokens = output.split("\0");
  const stats = new Map<string, { additions: number; deletions: number }>();
  for (let index = 0; index < tokens.length; index += 1) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(tokens[index]);
    if (!match) continue;
    // 이름이 바뀐 파일은 경로가 비고, 이어지는 두 칸이 옛 이름과 새 이름이다.
    const path = match[3] || tokens[index += 2];
    if (match[1] !== "-" && path) stats.set(path, { additions: Number(match[1]), deletions: Number(match[2]) });
  }
  return stats;
}

// git log TSV 출력을 최근 커밋 목록 UI가 바로 쓸 수 있는 구조로 변환한다.
function parseLog(output: string): GitCommit[] {
  return output.split("\n").filter(Boolean).map((line) => {
    const [hash = "", author = "", date = "", ...subjectParts] = line.split("\t");
    return { hash, author, date, subject: subjectParts.join("\t") };
  });
}

// 커밋 해시·짧은 해시·참조명처럼 git show에 넘길 수 있는 안전한 rev 문자열인지 확인한다.
function assertRevision(revision: string): void {
  if (!/^[A-Za-z0-9._/#@+-]{1,200}$/.test(revision) || revision.startsWith("-") || revision.includes("..") || revision.includes("@{")) {
    throw new TextError("유효하지 않은 커밋 식별자입니다.");
  }
}

// 이슈 번호와 제목으로 git 브랜치명으로 쓸 수 있는 이름을 만든다.
// 한글 제목은 브랜치명에 쓸 수 없는 문자가 많아 영숫자·하이픈만 남기고, 남는 게 없으면 번호만 쓴다.
export function issueBranchName(number: number, title: string): string {
  const slug = title.toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return slug ? `issue-${number}-${slug}` : `issue-${number}`;
}

// GitHub 이슈·PR 번호가 양의 정수인지 확인한다.
function issueNumber(value: unknown): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new TextError("유효하지 않은 번호입니다.");
  return number;
}

// gh JSON 출력을 객체로 변환한다.
function parseGhJson<T>(output: string): T {
  return JSON.parse(output || "null") as T;
}

// gh 조회 하나가 실패해도 GitHub 탭 전체가 비지 않도록 결과와 오류를 분리한다.
async function ghJson<T>(cwd: string, args: string[], fallback: T): Promise<{ value: T; error?: string }> {
  try {
    return { value: parseGhJson<T>(await run("gh", args, cwd)) };
  } catch (error) {
    return { value: fallback, error: error instanceof Error ? error.message : phrase("GitHub 조회 실패") };
  }
}

// 사용자가 새로고침을 직접 눌렀는지 확인한다. 이때만 캐시를 건너뛰고 실제 CLI 결과를 기다린다.
function forceRefresh(request: Request): boolean {
  return request.query.refresh === "1";
}

// 목록 조회 개수를 쿼리에서 읽는다. 잘못된 값은 기본값으로 되돌리고, "더 보기"를 계속 눌러도
// 한 번의 CLI 호출이 무한정 무거워지지 않도록 상한을 둔다.
function listLimit(value: unknown, fallback: number, max = 500): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

// 요청 개수보다 하나 더 읽어 온 목록을 잘라 내고 뒤에 더 있는지 알려준다.
// git·gh 모두 전체 개수를 주지 않아, 개수를 세는 추가 호출 없이 다음 페이지 유무만 판단하려는 방법이다.
function withHasMore<T>(items: T[], limit: number): { items: T[]; hasMore: boolean } {
  return { items: items.slice(0, limit), hasMore: items.length > limit };
}

// 조회 대상 작업공간을 정한다. 화면에서 worktree를 직접 고르면 그 경로를(목록과 대조해 검증한 뒤),
// 아니면 요청의 chatId에 연결된 worktree를, 그것도 없으면 프로젝트 공유 checkout을 쓴다.
async function requestWorkspacePath(database: AppDatabase, workspaces: GitWorkspaceService | undefined, request: Request, projectId: number): Promise<string> {
  const source = request.method === "GET" ? request.query : request.body ?? {};
  const requested = typeof source.worktree === "string" ? source.worktree.trim() : "";
  if (requested && workspaces) return workspaces.resolveWorktreePath(projectId, requested);
  const chatId = Number(source.chatId);
  return workspaces?.workspacePath(projectId, Number.isInteger(chatId) && chatId > 0 ? chatId : null) ?? getProjectPath(database, projectId);
}

// Git 저장소가 아닌 프로젝트에 돌려주는 정상 응답. 화면은 이 값을 보고 Git 영역을 숨기고 되풀이해 묻지 않는다(#160).
const NO_REPOSITORY = { repository: false };

// 로컬 Git과 gh CLI 기반 GitHub 관리 API를 구성한다.
// 손님에게 보일 작업공간에서 맡긴 작업의 폴더와 브랜치를 뺀다.
function withoutDelegatedWork(database: AppDatabase, projectId: number, info: GitWorkspaceInfo): GitWorkspaceInfo {
  const rows = database.prepare("SELECT git_branch AS branch FROM chats WHERE project_id = ? AND origin <> 'user' AND worktree_path IS NOT NULL").all(projectId) as Array<{ branch: string | null }>;
  const hidden = new Set([...rows.map(({ branch }) => branch), ...info.worktrees.filter((item) => item.path !== info.path).map((item) => item.branch)]);
  // 원격 이름은 origin이 아닐 수 있어 앞부분을 하나씩 떼며 견준다.
  const delegated = (name: string, remote: boolean): boolean => { if (!remote) return hidden.has(name) || name.startsWith("wam/"); const parts = name.split("/").slice(1); return parts.some((_, index) => { const rest = parts.slice(index).join("/"); return hidden.has(rest) || (index === 0 ? /^wam\// : /^wam\/[0-9a-f]{8}\//).test(rest); }); };
  const branches = info.branches.filter(({ name, remote }) => name === info.branch || !delegated(name, remote));
  return { ...info, worktrees: [], branches: branches.map((item) => ({ ...item, checkedOutPath: null })) };
}

export function createGitRouter(database: AppDatabase, workspaces?: GitWorkspaceService, cache = new GitDataCache(), hunkReviews = new GitHunkReviewService(), autoMerges = new GithubAutoMergeService(run), moves?: Pick<ChatMoveService, "request" | "cancel">): Router {
  const router = Router();
  // 저장소 상태를 바꾸는 요청이 성공하면 그 프로젝트의 캐시를 버린다. 개별 핸들러마다 무효화를 넣는
  // 대신 여기서 한 번에 처리해야 새 쓰기 API가 늘어나도 옛 상태가 남는 실수를 하지 않는다.
  router.use((request, response, next) => {
    if (request.method === "GET") return next();
    const projectId = Number(/^\/projects\/(\d+)\//.exec(request.path)?.[1]);
    if (Number.isInteger(projectId)) {
      response.once("finish", () => {
        if (response.statusCode < 400) cache.invalidateProject(projectId);
      });
    }
    next();
  });
  // 권한 정책: Git/GitHub 조회는 로그인 사용자에게 허용하되 코드 내용은 정식 계정만 보고, 저장소 상태를 바꾸는 POST 작업은 관리자만 허용한다.
  router.get("/projects/:id/git", async (request, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const cwd = await requestWorkspacePath(database, workspaces, request, projectId);
      // 조회 전용으로 브랜치를 고른 경우, 실제 checkout은 그대로 두고 커밋 내역만 그 ref 기준으로 읽는다.
      const ref = typeof request.query.ref === "string" && request.query.ref ? request.query.ref : null;
      if (ref) assertGitBranch(ref);
      // 화면에서 "더 보기"를 누른 만큼 커밋을 더 읽는다. 늘어난 개수도 캐시 키에 넣어야 앞 페이지만
      // 담긴 옛 결과가 그대로 돌아오지 않는다.
      const commitLimit = listLimit(request.query.commits, 30);
      const cached = await unlessOutsideRepository(cwd, () => cache.read(`git:${ref ?? ""}:${commitLimit}`, projectId, cwd, async () => {
        const [status, log, remotes] = await Promise.all([
          run("git", ["status", "--short", "--branch"], cwd),
          run("git", ["log", `-${commitLimit + 1}`, "--pretty=format:%h%x09%an%x09%ad%x09%s", "--date=iso-strict", ...(ref ? [ref] : [])], cwd).catch(() => ""),
          run("git", ["remote", "-v"], cwd).then(withoutUrlSecrets).catch(() => ""),
        ]);
        const page = withHasMore(log.split("\n").filter(Boolean), commitLimit);
        const pageLog = page.items.join("\n");
        return { status, log: pageLog, commits: parseLog(pageLog), hasMoreCommits: page.hasMore, remotes, ref };
      }, forceRefresh(request)));
      if (!cached) return void response.json(NO_REPOSITORY);
      const status = cached.value.status.split("\n").filter((line) => visibleGitPaths(shortStatusPaths(line), request)).join("\n");
      // 손님은 커밋을 볼 수 없어 제목과 작성자도 뺀다.
      const commits = isLimitedViewer(request) ? { log: "", commits: [], hasMoreCommits: false } : {};
      response.json({ ...cached.value, ...commits, status, cachedAt: new Date(cached.cachedAt).toISOString() });
    } catch (error) {
      next(error);
    }
  });
  router.get("/projects/:id/git/changes", async (request, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const cwd = await requestWorkspacePath(database, workspaces, request, projectId);
      // 채팅 옆 상세 정보 칸은 파일별 줄 수도 함께 보여준다(#130).
      const withStats = request.query.stats === "1";
      const cached = await unlessOutsideRepository(cwd, () => cache.read(withStats ? "git-changes-stats" : "git-changes", projectId, cwd, async () => {
        // 상태를 목록보다 먼저 읽어, 그사이에 바뀐 파일은 커밋할 때 다시 묻게 한다.
        const states = withStats ? null : await readChangeStates(cwd).catch(() => new Map<string, string>());
        const changes = parseStatus(await run("git", ["status", "--porcelain=v1", "-z"], cwd)).map((change) => states ? { ...change, state: states.get(change.path.replace(/\/$/, "")) ?? "" } : change);
        // 첫 커밋 전이면 비교할 HEAD가 없으므로 줄 수 없이 목록만 돌려준다.
        const stats = withStats && changes.length ? parseNumstat(await run("git", ["diff", "--numstat", "-z", "HEAD"], cwd).catch(() => "")) : null;
        return { changes: stats ? changes.map((change) => ({ ...change, ...stats.get(change.path) })) : changes };
      }, forceRefresh(request)));
      if (!cached) return void response.json(NO_REPOSITORY);
      const changes = cached.value.changes.filter((change) => visibleGitPaths([change.path, change.oldPath], request));
      response.json({ changes, cachedAt: new Date(cached.cachedAt).toISOString() });
    } catch (error) {
      next(error);
    }
  });
  router.get("/projects/:id/git/diff", requireRegularAccount, async (request: AuthenticatedRequest, response, next) => {
    try {
      const cwd = await requestWorkspacePath(database, workspaces, request, Number(request.params.id));
      const access = gitFileAccess(request);
      const files = queryFiles(request.query.file);
      // 삭제된 파일도 정상적인 Git pathspec이므로 존재는 요구하지 않고 프로젝트 경계와 민감 경로를 검증한다.
      for (const file of files) resolveNonSensitiveProjectPath(cwd, file, false, access);
      // untracked(??) 파일은 HEAD와 비교할 대상 자체가 없어 `git diff HEAD`로는 절대 안 잡힌다 — 파일
      // 목록(상태 조회)에는 뜨는데 diff만 항상 비어 보이는 원인이었다. 상태를 다시 조회해 untracked만
      // 골라 파일별로 --no-index(전부 추가된 것으로) diff를 만들어 tracked 변경분 뒤에 이어 붙인다.
      const statusOutput = await run("git", [LITERAL_PATHS, "status", "--porcelain=v1", "-z", "--", ...files], cwd);
      const statusChanges = parseStatus(statusOutput);
      const untrackedFiles = statusChanges
        .filter((change) => change.indexStatus === "?" && change.worktreeStatus === "?")
        .map((change) => change.path)
        .filter((file) => allowGitFilePath(file, request));
      // 디렉터리 pathspec이나 전체 diff가 민감 파일을 끌어오지 않도록, 상태 목록의 개별 경로만 넘긴다.
      const trackedFiles = statusChanges
        .filter((change) => !(change.indexStatus === "?" && change.worktreeStatus === "?"))
        .map((change) => change.path)
        .filter((file) => allowGitFilePath(file, request));
      // "--"만 있고 그 뒤에 경로가 하나도 없으면 git은 "아무 경로도 없음"이 아니라 "제한 없음(전체)"으로
      // 해석한다 — 선택한 파일이 전부 untracked라 trackedFiles가 우연히 비어도, 원래 files가 비어있던
      // 게(=전체 diff 의도) 아니라면 관련 없는 다른 tracked 변경사항까지 섞여 나오면 안 된다.
      // core.quotePath 기본값(true)은 파일명에 한글 등 비ASCII 문자가 있으면 8진 이스케이프한 뒤
      // 큰따옴표로 감싸(예: "새파일.md" → "\354\203\210...") 클라이언트의 diff 헤더 경로 파싱(splitDiffSections)이
      // 깨진다 — 꺼서 경로를 원문 그대로 받는다.
      const trackedDiff = trackedFiles.length ? await run("git", [LITERAL_PATHS, "-c", "core.quotePath=false", "diff", "--no-ext-diff", "HEAD", "--", ...trackedFiles], cwd) : "";
      // 추적하지 않는 파일은 내용 전체가 나오므로 파일 API처럼 관리자에게만 보낸다.
      const untrackedDiffs = await Promise.all(
        (request.authUser?.role === "admin" ? untrackedFiles : []).map((file) => runNoIndexDiff(["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-index", "--", "/dev/null", file], cwd)),
      );
      response.json({ diff: [trackedDiff, ...untrackedDiffs].filter(Boolean).join("\n") });
    } catch (error) {
      next(error);
    }
  });
  router.get("/projects/:id/git/review", requireRegularAccount, async (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const cwd = await requestWorkspacePath(database, workspaces, request, projectId);
      const files = queryFiles(request.query.file);
      if (!files.length || files.length > 50) throw new TextError("검토할 파일은 1~50개를 선택해주세요.");
      for (const file of files) resolveNonSensitiveProjectPath(cwd, file, false, gitFileAccess(request));
      response.json(await hunkReviews.snapshot(cwd, files, request.authUser?.role === "admin"));
    } catch (error) { next(error); }
  });
  router.post("/projects/:id/git/hunks/decision", requireAdmin, requireTrustedNetworkOrMfa, async (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const cwd = await requestWorkspacePath(database, workspaces, request, projectId);
      const relativePath = String(request.body?.path ?? "");
      const decision = request.body?.decision as HunkDecision;
      if (!relativePath || !["accept", "reject"].includes(decision)) throw new TextError("파일과 accept/reject 결정이 필요합니다.");
      resolveNonSensitiveProjectPath(cwd, relativePath, false, gitFileAccess(request));
      const result = await inRepositoryTurn(cwd, () => hunkReviews.decide(cwd, { path: relativePath, fileHash: String(request.body?.fileHash ?? ""), hunkId: String(request.body?.hunkId ?? ""), decision }));
      writeAudit(database, request.authUser!.id, `git.hunk_${decision}`, "project", projectId, { path: relativePath, fileHash: request.body.fileHash, hunkId: request.body.hunkId });
      response.json(result);
    } catch (error) { next(error); }
  });
  router.get("/projects/:id/git/commit/:revision", requireRegularAccount, async (request, response, next) => {
    try {
      const cwd = await requestWorkspacePath(database, workspaces, request, Number(request.params.id));
      const revision = String(request.params.revision ?? "");
      assertRevision(revision);
      // 파일 하나의 식별자를 넣어 내용을 바로 읽지 못하게 커밋만 받고, 파일 API처럼 민감 파일의 변경은 뺀다.
      const commit = `${revision}^{commit}`;
      const names = (await runGitCommand(cwd, ["show", "--name-only", "--no-renames", "-z", "--format=", commit])).stdout;
      const hiddenFiles = [...new Set(names.split("\0").filter(Boolean))].filter((file) => !allowGitFilePath(file, request));
      // 커밋 메타와 패치를 따로 받아 화면이 원문에서 제목·본문을 다시 잘라내지 않게 한다.
      const [meta, diff] = await Promise.all([
        run("git", ["show", "--no-ext-diff", "--no-patch", "--format=%H%n%an%n%ae%n%aI%n%s%n%b", commit], cwd),
        run("git", ["show", "--no-ext-diff", "--patch", "--format=", commit, ...hiddenFiles.length ? ["--", ":(top)", ...hiddenFiles.map((file) => `:(top,exclude,literal)${file}`)] : []], cwd),
      ]);
      const [hash = "", author = "", email = "", date = "", subject = "", ...bodyLines] = meta.split("\n");
      response.json({
        revision,
        commit: { hash, author, email, date, subject, body: bodyLines.join("\n").trim() },
        diff,
        hiddenFiles: hiddenFiles.length,
      });
    } catch (error) {
      next(error);
    }
  });
  // diff의 hunk 사이에 감춰진 원본 줄을 화면에서 펼칠 수 있도록 파일 내용을 줄 단위로 돌려준다.
  // rev를 주면 그 커밋 시점, 없으면 현재 작업 트리 기준이다.
  // 파일 내용을 그대로 돌려주므로 파일 API처럼 관리자만 쓴다(#176).
  router.get("/projects/:id/git/blob", requireAdmin, async (request, response, next) => {
    try {
      const cwd = await requestWorkspacePath(database, workspaces, request, Number(request.params.id));
      const relativePath = String(request.query.path ?? "");
      if (!relativePath) throw new TextError("파일 경로가 필요합니다.");
      const access = gitFileAccess(request);
      const revision = typeof request.query.rev === "string" && request.query.rev ? request.query.rev : null;
      let content: string;
      if (revision) {
        assertRevision(revision);
        // 커밋 객체도 파일 API와 같은 민감 경로 기준을 적용한다. 작업 트리에 없을 수 있어 존재는 요구하지 않는다.
        resolveNonSensitiveProjectPath(cwd, relativePath, false, access);
        content = await run("git", ["show", "--no-ext-diff", `${revision}:${relativePath}`], cwd);
      } else {
        // 작업 트리 파일은 경로 검증을 거쳐 프로젝트 밖과 민감 경로를 읽지 못하게 한다.
        content = fs.readFileSync(resolveNonSensitiveProjectPath(cwd, relativePath, true, access), "utf8");
      }
      if (content.length > 2 * 1024 * 1024) throw new TextError("파일이 너무 커서 펼칠 수 없습니다.");
      response.json({ path: relativePath, lines: content.replace(/\n$/, "").split("\n") });
    } catch (error) {
      next(error);
    }
  });
  router.get("/projects/:id/git/workspace", async (request, response, next) => {
    try {
      if (!workspaces) throw new TextError("Git 작업공간 관리가 준비되지 않았습니다.");
      const projectId = Number(request.params.id);
      const requested = Number(request.query.chatId);
      const chatId = Number.isInteger(requested) && requested > 0 ? requested : null;
      const info = await unlessOutsideRepository(getProjectPath(database, projectId), () => workspaces.describe(projectId, chatId));
      if (!info) return void response.json(NO_REPOSITORY);
      response.json(isLimitedViewer(request) ? withoutDelegatedWork(database, Number(request.params.id), info) : info);
    } catch (error) {
      next(error);
    }
  });
  // Diff 화면의 작업공간 선택 목록. 공유 checkout과 다른 폴더로 빼둔 worktree를 모두 포함한다.
  router.get("/projects/:id/git/workspaces", async (request, response, next) => {
    try {
      if (!workspaces) throw new TextError("Git 작업공간 관리가 준비되지 않았습니다.");
      // 맡긴 작업의 작업 폴더도 들어 있어 손님에게는 목록을 주지 않는다.
      const projectId = Number(request.params.id);
      if (isLimitedViewer(request)) return void response.json({ workspaces: [] });
      const list = await unlessOutsideRepository(getProjectPath(database, projectId), () => workspaces.listWorkspaces(projectId));
      response.json(list ? { workspaces: list } : { ...NO_REPOSITORY, workspaces: [] });
    } catch (error) {
      next(error);
    }
  });
  router.post("/projects/:id/git/branch", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const branch = String(request.body?.branch ?? "");
      assertGitBranch(branch);
      if (!workspaces) {
        await run("git", request.body?.create ? ["switch", "-c", branch] : ["switch", branch], getProjectPath(database, projectId));
        response.json({ ok: true });
        return;
      }
      const workspace = await workspaces.switchBranch(projectId, {
        chatId: Number(request.body?.chatId) || null,
        branch,
        create: request.body?.create === true,
        mode: request.body?.mode === "worktree" ? "worktree" : "shared",
      });
      writeAudit(database, request.authUser!.id, "git.branch", "project", projectId, {
        branch: workspace.branch,
        chatId: workspace.chatId,
        mode: workspace.mode,
        create: Boolean(request.body?.create),
      });
      response.json(workspace);
    } catch (error) {
      next(error);
    }
  });
  // 실행 중인 채팅도 대화를 이어 가며 다른 worktree로 옮긴다. 일하는 중이면 끝난 뒤에 옮긴다(#267).
  router.post("/projects/:id/git/move", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      if (!workspaces || !moves) throw new TextError("채팅 이동이 준비되지 않았습니다.");
      const projectId = Number(request.params.id);
      const chatId = Number(request.body?.chatId);
      // 다른 프로젝트의 채팅이면 여기서 오류가 난다.
      workspaces.workspacePath(projectId, chatId);
      if (request.body?.cancel === true) moves.cancel(chatId);
      else await moves.request(chatId, String(request.body?.path ?? ""), request.authUser!);
      response.json(await workspaces.describe(projectId, chatId));
    } catch (error) {
      next(error);
    }
  });
  router.post("/projects/:id/git/worktree", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      if (!workspaces) throw new TextError("Git 작업공간 관리가 준비되지 않았습니다.");
      const projectId = Number(request.params.id);
      const chatId = Number(request.body?.chatId);
      const worktreePath = String(request.body?.path ?? "");
      const workspace = await workspaces.attachWorktree(projectId, chatId, worktreePath);
      writeAudit(database, request.authUser!.id, "git.worktree.attach", "chat", chatId, { projectId, path: workspace.path, branch: workspace.branch });
      response.json(workspace);
    } catch (error) {
      next(error);
    }
  });
  // 작업이 끝난 worktree 정리. 미커밋 변경이 있으면 기본 거부하고 force에서만 지운다.
  router.delete("/projects/:id/git/worktree", requireAdmin, requireTrustedNetworkOrMfa, async (request: AuthenticatedRequest, response, next) => {
    try {
      if (!workspaces) throw new TextError("Git 작업공간 관리가 준비되지 않았습니다.");
      const projectId = Number(request.params.id);
      const worktreePath = String(request.query.path ?? request.body?.path ?? "");
      if (!worktreePath) throw new TextError("정리할 작업공간 경로가 필요합니다.");
      const force = request.query.force === "1" || request.body?.force === true;
      const result = await workspaces.removeWorktree(projectId, worktreePath, { force });
      writeAudit(database, request.authUser!.id, "git.worktree.remove", "project", projectId, { path: worktreePath, force, detachedChatIds: result.detachedChatIds });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });
  router.post("/projects/:id/git/commit", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const cwd = await requestWorkspacePath(database, workspaces, request, projectId);
      const files = Array.isArray(request.body?.files) ? request.body.files.filter((item: unknown) => typeof item === "string") as string[] : [];
      const message = String(request.body?.message ?? "").trim();
      if (!files.length || !message || message.length > 500) throw new TextError("커밋 파일과 메시지가 필요합니다.");
      for (const file of files) resolveProjectPath(cwd, file, false);
      // 상태를 보내지 않는 이전 버전의 화면은 지금까지처럼 다룬다.
      const seen = request.body?.seen && typeof request.body.seen === "object" ? request.body.seen as Record<string, unknown> : undefined;
      const result = await commitFiles(cwd, files, message, seen);
      writeAudit(database, request.authUser!.id, "git.commit", "project", projectId, { files, message });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });
  // 선택한 파일·폴더의 커밋되지 않은 변경을 되돌린다(롤백). git status로 선택 경로를 다시 나눠 추적
  // 파일은 HEAD 기준으로 복원하고(수정·삭제·스테이지된 신규 파일 모두 포함), untracked 파일은 git이
  // 되돌릴 원본이 없어 삭제한다. 커밋 손실과 같은 급으로 되돌릴 수 없는 작업이라 신뢰 네트워크로 제한한다.
  router.post("/projects/:id/git/discard", requireAdmin, requireTrustedNetworkOrMfa, async (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const cwd = await requestWorkspacePath(database, workspaces, request, projectId);
      const files = Array.isArray(request.body?.files) ? request.body.files.filter((item: unknown) => typeof item === "string") as string[] : [];
      if (!files.length) throw new TextError("되돌릴 파일을 선택해주세요.");
      for (const file of files) resolveProjectPath(cwd, file, false);
      const untrackedFiles = await inRepositoryTurn(cwd, async () => {
        const statusOutput = await run("git", [LITERAL_PATHS, "status", "--porcelain=v1", "-z", "--", ...files], cwd);
        const untracked = parseStatus(statusOutput)
          .filter((change) => change.indexStatus === "?" && change.worktreeStatus === "?")
          .map((change) => change.path);
        const tracked = files.filter((file) => !untracked.includes(file));
        if (tracked.length) await run("git", [LITERAL_PATHS, "restore", "--source=HEAD", "--staged", "--worktree", "--", ...tracked], cwd);
        if (untracked.length) await run("git", [LITERAL_PATHS, "clean", "-fd", "--", ...untracked], cwd);
        return untracked;
      });
      writeAudit(database, request.authUser!.id, "git.discard", "project", projectId, { files, untrackedFiles });
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });
  router.post("/projects/:id/git/push", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      if (request.body?.confirm !== true) throw new TextError("push 확인이 필요합니다.");
      const projectId = Number(request.params.id);
      const cwd = await requestWorkspacePath(database, workspaces, request, projectId);
      const branch = await run("git", ["branch", "--show-current"], cwd);
      assertGitBranch(branch);
      if (["main", "master", "dev", "develop"].includes(branch)) throw new TextError("보호 브랜치에는 직접 push할 수 없습니다.");
      const output = await run("git", ["push", "-u", "origin", branch], cwd);
      writeAudit(database, request.authUser!.id, "git.push", "project", projectId, { branch });
      response.json({ output });
    } catch (error) {
      next(error);
    }
  });
  router.get("/projects/:id/github", async (request, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const cwd = await requestWorkspacePath(database, workspaces, request, projectId);
      // 탭별로 "더 보기"를 누른 만큼 따로 늘어나므로 개수를 각각 받고, 캐시 키에도 함께 넣는다.
      const issueLimit = listLimit(request.query.issues, 50);
      const pullLimit = listLimit(request.query.pulls, 50);
      const cached = await cache.read(`github:${issueLimit}:${pullLimit}`, projectId, cwd, async () => {
        // 워크플로는 여기서 같이 부르지 않는다 — `gh run list`가 셋 중 가장 느린데(WSS-Server에서 1.4초,
        // 이슈 0.8초·PR 0.7초) 병렬 조회는 가장 느린 것에 맞춰지므로, 덜 보는 Actions 때문에 탭 진입이
        // 매번 붙잡혔다. Actions 탭을 실제로 열 때 `/github/runs`로 따로 조회한다.
        const [repository, issues, pullRequests] = await Promise.all([
          ghJson<GhObject | null>(cwd, ["repo", "view", "--json", "nameWithOwner,url,defaultBranchRef"], null),
          ghJson<GhObject[]>(cwd, ["issue", "list", "--state", "all", "--limit", String(issueLimit + 1), "--json", "number,title,state,url,updatedAt,author,labels,assignees"], []),
          // statusCheckRollup은 PR마다 별도 체크 상태 API 호출이 더 필요해 gh pr list 응답이 크게
          // 느려지는데(체감상 원인이었던 조회 지연, 2026-07-23 확인), 화면 어디에도 쓰지 않으므로 뺀다.
          ghJson<GhObject[]>(cwd, ["pr", "list", "--state", "all", "--limit", String(pullLimit + 1), "--json", "number,title,state,url,headRefName,baseRefName,updatedAt,author,isDraft"], []),
        ]);
        if (!repository.value) throw repository.error ? new Error(repository.error) : new TextError("GitHub 저장소 정보를 조회할 수 없습니다.");
        const issuePage = withHasMore(issues.value, issueLimit);
        const pullPage = withHasMore(pullRequests.value, pullLimit);
        return {
          repository: repository.value,
          issues: issuePage.items,
          pullRequests: pullPage.items,
          hasMore: { issues: issuePage.hasMore, pullRequests: pullPage.hasMore },
          errors: { issues: issues.error, pullRequests: pullRequests.error },
        };
      }, forceRefresh(request));
      response.json({ ...cached.value, cachedAt: new Date(cached.cachedAt).toISOString() });
    } catch (error) {
      next(error);
    }
  });
  // Actions 탭 전용 조회. 목록에서 분리해 두어야 이슈·PR만 볼 때 워크플로 조회를 기다리지 않는다.
  router.get("/projects/:id/github/runs", async (request, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const cwd = await requestWorkspacePath(database, workspaces, request, projectId);
      const runLimit = listLimit(request.query.runs, 20);
      const cached = await cache.read(`github-runs:${runLimit}`, projectId, cwd, async () => {
        const runs = await ghJson<GhObject[]>(cwd, ["run", "list", "--limit", String(runLimit + 1), "--json", "databaseId,name,status,conclusion,url,updatedAt"], []);
        const page = withHasMore(runs.value, runLimit);
        return { runs: page.items, hasMore: page.hasMore, error: runs.error };
      }, forceRefresh(request));
      response.json({ ...cached.value, cachedAt: new Date(cached.cachedAt).toISOString() });
    } catch (error) {
      next(error);
    }
  });
  router.get("/projects/:id/github/issue/:number", async (request, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const cwd = await requestWorkspacePath(database, workspaces, request, projectId);
      const number = issueNumber(request.params.number);
      // 목록과 같은 캐시를 태운다. gh를 한 번 부르는 데만 0.5초 이상 드는데(프로세스 시작 + GraphQL),
      // 같은 항목을 다시 열 때마다 그 비용을 내고 있었다. 댓글·닫기 같은 쓰기 뒤에는 라우터 앞단
      // 미들웨어가 프로젝트 캐시를 통째로 버리므로 오래된 상세가 남지 않는다.
      const cached = await cache.read(`github-issue:${number}`, projectId, cwd, async () => ({
        issue: parseGhJson(await run("gh", ["issue", "view", String(number), "--comments", "--json", "number,title,state,url,body,author,labels,assignees,comments,createdAt,updatedAt,closedAt"], cwd)),
      }), forceRefresh(request));
      response.json({ ...cached.value, cachedAt: new Date(cached.cachedAt).toISOString() });
    } catch (error) {
      next(error);
    }
  });
  // 이슈로 작업을 시작할 때 쓸 브랜치 후보를 알려준다. GitHub가 이슈에 연결해 둔 브랜치가 있으면
  // 그걸 그대로 쓰고, 없으면 제목을 슬러그로 바꾼 이름을 제안한다.
  // (`gh issue view --json`은 linkedBranches를 지원하지 않아 GraphQL로 읽는다.)
  router.get("/projects/:id/github/issue/:number/branches", async (request, response, next) => {
    try {
      const cwd = await requestWorkspacePath(database, workspaces, request, Number(request.params.id));
      const number = issueNumber(request.params.number);
      const repo = await ghJson<{ nameWithOwner?: string } | null>(cwd, ["repo", "view", "--json", "nameWithOwner"], null);
      const [owner, name] = String(repo.value?.nameWithOwner ?? "").split("/");
      let linked: string[] = [];
      if (owner && name) {
        const query = "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){issue(number:$number){linkedBranches(first:10){nodes{ref{name}}}}}}";
        const result = await ghJson<GhObject | null>(cwd, [
          "api", "graphql", "-f", `query=${query}`, "-F", `owner=${owner}`, "-F", `repo=${name}`, "-F", `number=${number}`,
        ], null);
        const nodes = (result.value as { data?: { repository?: { issue?: { linkedBranches?: { nodes?: Array<{ ref?: { name?: string } }> } } } } } | null)
          ?.data?.repository?.issue?.linkedBranches?.nodes ?? [];
        linked = nodes.map((node) => node.ref?.name).filter((value): value is string => !!value);
      }
      const detail = await ghJson<GhObject | null>(cwd, ["issue", "view", String(number), "--json", "title"], null);
      const title = String((detail.value as { title?: string } | null)?.title ?? "");
      response.json({ number, linked, suggested: linked[0] ?? issueBranchName(number, title) });
    } catch (error) {
      next(error);
    }
  });
  router.post("/projects/:id/github/issue", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const cwd = await requestWorkspacePath(database, workspaces, request, projectId);
      const title = String(request.body?.title ?? "").trim();
      const body = String(request.body?.body ?? "");
      if (!title) throw new TextError("이슈 제목이 필요합니다.");
      const url = await run("gh", ["issue", "create", "--title", title, "--body", body], cwd);
      writeAudit(database, request.authUser!.id, "github.issue.create", "project", projectId, { title });
      response.status(201).json({ url });
    } catch (error) {
      next(error);
    }
  });
  router.post("/projects/:id/github/issue/:number/comment", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const number = issueNumber(request.params.number);
      const body = String(request.body?.body ?? "").trim();
      if (!body) throw new TextError("댓글 본문이 필요합니다.");
      const output = await run("gh", ["issue", "comment", String(number), "--body", body], await requestWorkspacePath(database, workspaces, request, projectId));
      writeAudit(database, request.authUser!.id, "github.issue.comment", "project", projectId, { number });
      response.json({ output });
    } catch (error) {
      next(error);
    }
  });
  router.post("/projects/:id/github/issue/:number/close", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const number = issueNumber(request.params.number);
      const comment = String(request.body?.comment ?? "").trim();
      const reason = String(request.body?.reason ?? "completed");
      if (!["completed", "not planned"].includes(reason)) throw new TextError("유효하지 않은 닫기 사유입니다.");
      const args = ["issue", "close", String(number), "--reason", reason, ...(comment ? ["--comment", comment] : [])];
      const output = await run("gh", args, await requestWorkspacePath(database, workspaces, request, projectId));
      writeAudit(database, request.authUser!.id, "github.issue.close", "project", projectId, { number, reason });
      response.json({ output });
    } catch (error) {
      next(error);
    }
  });
  router.post("/projects/:id/github/issue/:number/reopen", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const number = issueNumber(request.params.number);
      const comment = String(request.body?.comment ?? "").trim();
      const output = await run("gh", ["issue", "reopen", String(number), ...(comment ? ["--comment", comment] : [])], await requestWorkspacePath(database, workspaces, request, projectId));
      writeAudit(database, request.authUser!.id, "github.issue.reopen", "project", projectId, { number });
      response.json({ output });
    } catch (error) {
      next(error);
    }
  });
  router.post("/projects/:id/github/pr", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const cwd = await requestWorkspacePath(database, workspaces, request, projectId);
      const title = String(request.body?.title ?? "").trim();
      const body = String(request.body?.body ?? "");
      const base = String(request.body?.base ?? "main");
      assertGitBranch(base);
      if (!title) throw new TextError("Pull Request 제목이 필요합니다.");
      const url = await run("gh", ["pr", "create", "--title", title, "--body", body, "--base", base], cwd);
      writeAudit(database, request.authUser!.id, "github.pr.create", "project", projectId, { title, base });
      response.status(201).json({ url });
    } catch (error) {
      next(error);
    }
  });
  router.get("/projects/:id/github/pr/:number", async (request, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const cwd = await requestWorkspacePath(database, workspaces, request, projectId);
      const number = issueNumber(request.params.number);
      // 선택한 PR 상세만 check/review/auto-merge 상태를 함께 읽고 짧게 polling한다. 목록 조회에는
      // 이 무거운 rollup을 넣지 않아 PR 수에 비례한 GraphQL 지연을 만들지 않는다.
      const cached = await cache.read(`github-pr:${number}`, projectId, cwd, async () => ({
        pullRequest: await autoMerges.read(cwd, number),
      }), forceRefresh(request));
      response.json({ ...cached.value, cachedAt: new Date(cached.cachedAt).toISOString() });
    } catch (error) {
      next(error);
    }
  });
  router.get("/projects/:id/github/pr/:number/diff", requireRegularAccount, async (request, response, next) => {
    try {
      const cwd = await requestWorkspacePath(database, workspaces, request, Number(request.params.id));
      const number = issueNumber(request.params.number);
      const diff = await run("gh", ["pr", "diff", String(number), "--patch", "--color", "never"], cwd);
      response.json(withoutHiddenDiffs(diff, (file) => allowGitFilePath(file, request)));
    } catch (error) {
      next(error);
    }
  });
  router.post("/projects/:id/github/pr/:number/comment", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const number = issueNumber(request.params.number);
      const body = String(request.body?.body ?? "").trim();
      if (!body) throw new TextError("댓글 본문이 필요합니다.");
      const output = await run("gh", ["pr", "comment", String(number), "--body", body], await requestWorkspacePath(database, workspaces, request, projectId));
      writeAudit(database, request.authUser!.id, "github.pr.comment", "project", projectId, { number });
      response.json({ output });
    } catch (error) {
      next(error);
    }
  });
  router.post("/projects/:id/github/pr/:number/review", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const number = issueNumber(request.params.number);
      const action = String(request.body?.action ?? "comment");
      const body = String(request.body?.body ?? "");
      const flags: Record<string, string> = { approve: "--approve", comment: "--comment", requestChanges: "--request-changes" };
      const flag = flags[action];
      if (!flag) throw new TextError("유효하지 않은 리뷰 동작입니다.");
      if (action !== "approve" && !body.trim()) throw new TextError("리뷰 본문이 필요합니다.");
      const args = ["pr", "review", String(number), flag, ...(body ? ["--body", body] : [])];
      const output = await run("gh", args, await requestWorkspacePath(database, workspaces, request, projectId));
      writeAudit(database, request.authUser!.id, "github.pr.review", "project", projectId, { number, action });
      response.json({ output });
    } catch (error) {
      next(error);
    }
  });
  router.post("/projects/:id/github/pr/:number/close", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const number = issueNumber(request.params.number);
      const comment = String(request.body?.comment ?? "").trim();
      const output = await run("gh", ["pr", "close", String(number), ...(comment ? ["--comment", comment] : [])], await requestWorkspacePath(database, workspaces, request, projectId));
      writeAudit(database, request.authUser!.id, "github.pr.close", "project", projectId, { number });
      response.json({ output });
    } catch (error) {
      next(error);
    }
  });
  router.post("/projects/:id/github/pr/:number/reopen", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const number = issueNumber(request.params.number);
      const comment = String(request.body?.comment ?? "").trim();
      const output = await run("gh", ["pr", "reopen", String(number), ...(comment ? ["--comment", comment] : [])], await requestWorkspacePath(database, workspaces, request, projectId));
      writeAudit(database, request.authUser!.id, "github.pr.reopen", "project", projectId, { number });
      response.json({ output });
    } catch (error) {
      next(error);
    }
  });
  router.post("/projects/:id/github/pr/:number/merge", requireAdmin, requireTrustedNetworkOrMfa, async (request: AuthenticatedRequest, response, next) => {
    try {
      if (request.body?.confirm !== true) throw new TextError("PR 병합 확인이 필요합니다.");
      const projectId = Number(request.params.id);
      const number = issueNumber(request.params.number);
      const method = String(request.body?.method ?? "squash");
      const flags: Record<string, string> = { merge: "--merge", squash: "--squash", rebase: "--rebase" };
      const flag = flags[method];
      if (!flag) throw new TextError("유효하지 않은 병합 방식입니다.");
      const output = await run("gh", ["pr", "merge", String(number), flag, ...(request.body?.deleteBranch ? ["--delete-branch"] : [])], await requestWorkspacePath(database, workspaces, request, projectId));
      writeAudit(database, request.authUser!.id, "github.pr.merge", "project", projectId, { number, method, deleteBranch: Boolean(request.body?.deleteBranch) });
      response.json({ output });
    } catch (error) {
      next(error);
    }
  });
  router.post("/projects/:id/github/pr/:number/auto-merge", requireAdmin, requireTrustedNetworkOrMfa, async (request: AuthenticatedRequest, response, next) => {
    try {
      if (request.body?.confirm !== true) throw new TextError("조건부 자동 merge 확인이 필요합니다.");
      const projectId = Number(request.params.id);
      const number = issueNumber(request.params.number);
      const enabled = request.body?.enabled;
      if (typeof enabled !== "boolean") throw new TextError("enabled는 boolean이어야 합니다.");
      const cwd = await requestWorkspacePath(database, workspaces, request, projectId);
      const pullRequest = await autoMerges.set(cwd, number, {
        enabled,
        expectedHeadSha: String(request.body?.expectedHeadSha ?? ""),
        method: request.body?.method,
        deleteBranch: request.body?.deleteBranch,
      });
      writeAudit(database, request.authUser!.id, enabled ? "github.pr.auto_merge_enable" : "github.pr.auto_merge_disable", "project", projectId, {
        number, headSha: pullRequest.headRefOid, checkState: pullRequest.checkSummary.state,
        totalChecks: pullRequest.checkSummary.totalCount, method: enabled ? String(request.body?.method ?? "squash") : undefined,
      });
      const chatId = Number(request.body?.chatId);
      if (Number.isInteger(chatId) && chatId > 0) {
        const task = database.prepare("SELECT id FROM agent_tasks WHERE project_id = ? AND chat_id = ? ORDER BY updated_at DESC LIMIT 1").get(projectId, chatId) as { id: string } | undefined;
        if (task) database.transaction(() => {
          const sequence = (database.prepare("SELECT COALESCE(MAX(sequence), 0) + 1 AS value FROM agent_task_events WHERE task_id = ?").get(task.id) as { value: number }).value;
          database.prepare("INSERT INTO agent_task_events(id, task_id, sequence, idempotency_key, type, payload_json) VALUES (?, ?, ?, ?, ?, ?)")
            .run(crypto.randomUUID(), task.id, sequence, `github-pr-auto-merge:${number}:${pullRequest.headRefOid}:${enabled}:${crypto.randomUUID()}`, enabled ? "github.pr_auto_merge_enabled" : "github.pr_auto_merge_disabled", JSON.stringify({ number, headSha: pullRequest.headRefOid, checkState: pullRequest.checkSummary.state, totalChecks: pullRequest.checkSummary.totalCount }));
        })();
      }
      response.json({ pullRequest });
    } catch (error) { next(error); }
  });
  router.post("/projects/:id/github/run/:runId/rerun", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      if (request.body?.confirm !== true) throw new TextError("CI 재실행 확인이 필요합니다.");
      const projectId = Number(request.params.id);
      const runId = Number(request.params.runId);
      if (!Number.isInteger(runId) || runId < 1) throw new TextError("유효하지 않은 workflow run ID입니다.");
      const output = await run("gh", ["run", "rerun", String(runId)], await requestWorkspacePath(database, workspaces, request, projectId));
      writeAudit(database, request.authUser!.id, "github.run.rerun", "project", projectId, { runId });
      response.json({ output });
    } catch (error) {
      next(error);
    }
  });
  return router;
}
