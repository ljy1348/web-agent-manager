import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppDatabase } from "../core/database";
import { windowsName } from "../core/instruction-files";
import { isSecretFileName } from "../core/secret-files";
import { foldFileName } from "../core/security";
import { chatWorkspacePath, getProjectPath } from "../routes/helpers";
import { TextError } from "../core/text-error";

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;
const CLAUDE_TMP_DIR_NAME = /^claude-\d+$/;

interface ArtifactChatRow {
  id: number;
  project_id: number;
  provider: string;
  provider_session_id: string | null;
  history_file: string | null;
  account_id: number | null;
}

export interface SessionArtifactOptions {
  tmpDirs?: string[];
  homeDirs?: string[];
}

// Claude Code가 프로젝트·임시 scratchpad 디렉터리 이름으로 쓰는 슬러그 규칙.
export function claudeProjectSlug(dirPath: string): string {
  return dirPath.replaceAll("\\", "/").replace(/\/+$/, "").replace(/[^a-zA-Z0-9-]/g, "-");
}

// 세션 ID가 디렉터리 순회나 특수문자 없는 안전한 단일 세그먼트인지 확인한다.
export function isSafeSessionId(value: string | null | undefined): value is string {
  return typeof value === "string" && SAFE_SESSION_ID.test(value);
}

// 허용 루트 내부의 상대 경로에 숨김 폴더(.system_generated·.env 등)나 키·자격증명 파일이 없는지 검증한다.
export function assertSafeArtifactRelativePath(relativePath: string): void {
  if (!relativePath || path.isAbsolute(relativePath) || relativePath.includes("\0")) {
    throw new TextError("유효하지 않은 산출물 경로입니다.");
  }
  const segments = relativePath.split(/[\\/]+/).filter(Boolean);
  if (!segments.length) throw new TextError("유효하지 않은 산출물 경로입니다.");
  // 파일 시스템이 같은 파일로 여는 다른 표기(대소문자·보이지 않는 글자, Windows의 끝 점과 스트림 이름)를 맞춰 본다.
  for (const segment of segments.map((name) => foldFileName(windowsName(name)))) {
    if (segment === "." || segment === ".." || segment.startsWith(".")) {
      throw new TextError("숨김 경로 또는 상위 경로 산출물은 열 수 없습니다.");
    }
    if (isSecretFileName(segment)) {
      throw new TextError("민감한 산출물 파일은 열 수 없습니다.");
    }
  }
}

// 두 실제 경로가 동일한 허용 루트 내부에 있는지 플랫폼 대소문자 규칙에 맞춰 확인한다.
function isInsideRoot(actualRoot: string, actualTarget: string): boolean {
  const rootWithSep = actualRoot.endsWith(path.sep) ? actualRoot : `${actualRoot}${path.sep}`;
  if (process.platform === "win32") {
    return actualTarget.toLowerCase().startsWith(rootWithSep.toLowerCase());
  }
  return actualTarget.startsWith(rootWithSep);
}

// 신뢰 기준 디렉터리 아래의 각 세그먼트가 심볼릭 링크 없는 실제 디렉터리인지 한 단계씩 검증해 등록한다.
function pushVerifiedSubdirectory(targetList: string[], seen: Set<string>, trustedBase: string, relativeSegments: string[]): void {
  try {
    if (!fs.existsSync(trustedBase)) return;
    const actualBase = fs.realpathSync(trustedBase);
    if (!fs.statSync(actualBase).isDirectory()) return;
    let current = actualBase;
    for (const segment of relativeSegments) {
      if (!segment || segment === "." || segment === ".." || segment.includes("/") || segment.includes("\\")) return;
      current = path.join(current, segment);
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return;
    }
    const real = fs.realpathSync(current);
    const expected = path.join(actualBase, ...relativeSegments);
    if (process.platform === "win32") {
      if (real.toLowerCase() !== expected.toLowerCase()) return;
    } else if (real !== expected) {
      return;
    }
    if (!isInsideRoot(actualBase, real)) return;
    const key = process.platform === "win32" ? real.toLowerCase() : real;
    if (seen.has(key)) return;
    seen.add(key);
    targetList.push(real);
  } catch {
    // 존재하지 않거나 심볼릭 링크·권한 문제가 있는 후보 루트는 무시한다.
  }
}

// Claude JSONL history_file(<configDir>/projects/<slug>/<id>.jsonl)에서 실제 슬러그를 추출한다.
function claudeSlugFromHistoryFile(historyFile: string | null): string | null {
  if (!historyFile) return null;
  const slugDir = path.dirname(historyFile);
  const projectsDir = path.dirname(slugDir);
  if (path.basename(projectsDir).toLowerCase() !== "projects") return null;
  const slug = path.basename(slugDir);
  return slug && slug !== "." && slug !== ".." ? slug : null;
}

// 새 Claude Code는 임시 폴더를 세션 ID가 없는 /tmp/claude-<uid>/s/<번호>/scratchpad에 둔다(#131).
// 어느 채팅의 폴더인지는 Claude Code가 대화 기록에 직접 남기는 environment 항목으로만 확인한다(모델이 쓴 글은 믿지 않는다).
const CLAUDE_NUMBERED_SCRATCHPAD = /[\\/](claude-\d+)[\\/]s[\\/](\d+)[\\/]scratchpad[\\/]?$/;
const HISTORY_HEAD_BYTES = 256 * 1024;
const HISTORY_TAIL_BYTES = 1024 * 1024;

// 대화 기록의 앞과 끝에서 이 채팅의 임시 폴더 위치(claude-<uid>, 번호)를 읽는다. 기록이 수백 MB일 수 있어 전부 읽지는 않는다.
function claudeNumberedScratchpads(historyFile: string | null): Array<[string, string]> {
  if (!historyFile) return [];
  const found = new Map<string, [string, string]>();
  let fd: number | undefined;
  try {
    fd = fs.openSync(historyFile, "r");
    const size = fs.fstatSync(fd).size;
    const ranges: Array<[number, number]> = size <= HISTORY_HEAD_BYTES + HISTORY_TAIL_BYTES
      ? [[0, size]]
      : [[0, HISTORY_HEAD_BYTES], [size - HISTORY_TAIL_BYTES, HISTORY_TAIL_BYTES]];
    for (const [start, length] of ranges) {
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, start);
      for (const line of buffer.toString("utf8").split("\n")) {
        if (!line.includes('"scratchpadDirectory"')) continue;
        try {
          const record = JSON.parse(line);
          const directory = record.type === "attachment" && record.attachment?.type === "environment" ? record.attachment.snapshot?.scratchpadDirectory : null;
          const match = typeof directory === "string" ? directory.match(CLAUDE_NUMBERED_SCRATCHPAD) : null;
          if (match) found.set(`${match[1]}/${match[2]}`, [match[1], match[2]]);
        } catch {
          // 범위 경계에서 잘린 줄은 건너뛴다.
        }
      }
    }
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return [...found.values()];
}

// Antigravity history_file(<appDataDir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl)에서
// 신뢰 기준(<appDataDir>)과 brain/<conversationId> 세그먼트를 추출한다.
function antigravityBrainSpecFromHistoryFile(historyFile: string | null, sessionId: string): { appDataDir: string; brainDirName: string } | null {
  if (!historyFile) return null;
  let current = path.dirname(historyFile);
  for (let depth = 0; depth < 6; depth += 1) {
    const parent = path.dirname(current);
    if (parent === current) break;
    if (path.basename(current) === sessionId && path.basename(parent).toLowerCase() === "brain") {
      const appDataDir = path.dirname(parent);
      if (appDataDir !== parent) return { appDataDir, brainDirName: path.basename(parent) };
    }
    current = parent;
  }
  return null;
}

// 지정된 프로젝트·채팅이 읽기 전용으로 열람할 수 있는 세션 산출물 루트 목록을 서버 측에서 계산한다.
export function allowedSessionArtifactRoots(
  database: AppDatabase,
  workspaces: { workspacePath(projectId: number, chatId?: number | null): string } | undefined,
  projectId: number,
  chatId: number,
  options: SessionArtifactOptions = {},
): string[] {
  const chat = database.prepare(
    "SELECT id, project_id, provider, provider_session_id, history_file, account_id FROM chats WHERE id = ? AND project_id = ?",
  ).get(chatId, projectId) as ArtifactChatRow | undefined;
  if (!chat || !isSafeSessionId(chat.provider_session_id)) return [];

  const sessionId = chat.provider_session_id;
  const roots: string[] = [];
  const seen = new Set<string>();

  if (chat.provider === "claude") {
    const slugs = new Set<string>();
    const rawProject = database.prepare("SELECT path FROM projects WHERE id = ? AND active = 1").get(projectId) as { path: string } | undefined;
    if (rawProject?.path) slugs.add(claudeProjectSlug(rawProject.path));
    try {
      slugs.add(claudeProjectSlug(getProjectPath(database, projectId)));
    } catch {
      // 비활성 프로젝트 등은 아래에서 빈 루트로 처리된다.
    }
    try {
      slugs.add(claudeProjectSlug(chatWorkspacePath(database, workspaces, projectId, chatId)));
    } catch {
      // worktree가 사라진 경우 무시한다.
    }
    const historySlug = claudeSlugFromHistoryFile(chat.history_file);
    if (historySlug) slugs.add(historySlug);

    const tmpBases = options.tmpDirs ?? Array.from(new Set([os.tmpdir(), ...(process.platform === "win32" ? [] : ["/tmp"])]));
    const numbered = claudeNumberedScratchpads(chat.history_file);
    for (const tmpBase of tmpBases) {
      for (const [directory, number] of numbered) pushVerifiedSubdirectory(roots, seen, tmpBase, [directory, "s", number, "scratchpad"]);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(tmpBase, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !CLAUDE_TMP_DIR_NAME.test(entry.name)) continue;
        for (const slug of slugs) {
          pushVerifiedSubdirectory(roots, seen, tmpBase, [entry.name, slug, sessionId, "scratchpad"]);
        }
      }
    }
    return roots;
  }

  if (chat.provider === "antigravity") {
    const fromHistory = antigravityBrainSpecFromHistoryFile(chat.history_file, sessionId);
    if (fromHistory) pushVerifiedSubdirectory(roots, seen, fromHistory.appDataDir, [fromHistory.brainDirName, sessionId]);

    const homeCandidates = new Set<string>(options.homeDirs ?? [os.homedir()]);
    if (!options.homeDirs && chat.account_id) {
      const account = database.prepare("SELECT config_dir FROM agent_accounts WHERE id = ?").get(chat.account_id) as { config_dir: string | null } | undefined;
      if (account?.config_dir) homeCandidates.add(account.config_dir);
    }
    for (const home of homeCandidates) {
      pushVerifiedSubdirectory(roots, seen, home, [".gemini", "antigravity-cli", "brain", sessionId]);
      pushVerifiedSubdirectory(roots, seen, home, [".gemini", "antigravity", "brain", sessionId]);
    }
    return roots;
  }

  return [];
}

// 요청된 외부 산출물 절대 경로가 현재 채팅의 허용 루트 내부의 안전한 일반 파일인지 검증한다.
export function resolveSessionArtifactPath(
  database: AppDatabase,
  workspaces: { workspacePath(projectId: number, chatId?: number | null): string } | undefined,
  projectId: number,
  chatId: number,
  requestedPath: string,
  options: SessionArtifactOptions = {},
): { target: string; relativePath: string } {
  if (!requestedPath || requestedPath.includes("\0")) {
    throw new TextError("유효하지 않은 산출물 경로입니다.");
  }
  const normalizedRequest = requestedPath.trim();
  if (!path.isAbsolute(normalizedRequest) && !/^[a-zA-Z]:[\\/]/.test(normalizedRequest)) {
    throw new TextError("세션 산출물은 절대 경로로만 조회할 수 있습니다.");
  }
  const roots = allowedSessionArtifactRoots(database, workspaces, projectId, chatId, options);
  if (!roots.length) throw new TextError("허용된 세션 산출물 경로가 아닙니다.");

  let actualTarget: string;
  try {
    actualTarget = fs.realpathSync(normalizedRequest);
  } catch {
    throw new TextError("산출물 파일을 찾을 수 없습니다.");
  }
  const matchedRoot = roots.find((root) => isInsideRoot(root, actualTarget));
  if (!matchedRoot) throw new TextError("허용된 세션 산출물 경로가 아닙니다.");

  if (!fs.statSync(actualTarget).isFile()) throw new TextError("산출물 대상이 파일이 아닙니다.");
  const relativePath = path.relative(matchedRoot, actualTarget);
  assertSafeArtifactRelativePath(relativePath);
  // Windows의 짧은 이름(ID_RSA~1)처럼 적은 이름이 달라도 디스크에 적힌 이름으로 다시 본다.
  assertSafeArtifactRelativePath(path.relative(fs.realpathSync.native(matchedRoot), fs.realpathSync.native(actualTarget)));
  return { target: actualTarget, relativePath: relativePath.replaceAll("\\", "/") };
}
