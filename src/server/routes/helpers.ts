import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { AppDatabase } from "../core/database";
import { isSecretFileName } from "../core/secret-files";
import { foldFileName } from "../core/security";
import { TextError } from "../core/text-error";

const SENSITIVE_SEGMENTS = new Set([".git", ".codex", ".claude", ".web-agent-manager-uploads", ".myagent-uploads", "agents.md", "agents.override.md", "claude.md", "claude.local.md", "gemini.md"]);
// 외부망에서 MFA로 확인했어도 열지 않는 숨김 경로. 로그인 정보·키·명령 기록이 들어 있는 이름들이다(#131).
const SECRET_HIDDEN_SEGMENT = /^\.(?:ssh|aws|azure|gcloud|gnupg|kube|docker|config|gemini|grok|terraform.*|my\.cnf|pgpass|htpasswd)$|rc(?:\.[a-z]+)?$|credential|history|token|secret|passw/;
export interface FilePathAccess {
  // 내부망 요청 여부. 참이면 숨김 경로와 민감 경로 제한을 모두 적용하지 않는다.
  allowHidden?: boolean;
  // 외부망이지만 MFA로 본인 확인한 읽기 요청. 숨김 폴더는 열되 민감 경로는 계속 막는다.
  allowSafeHidden?: boolean;
}

// 임시 파일에 먼저 쓰고 rename으로 교체해 중간에 실패해도 원본이 반쯤 덮인 상태로 남지 않게 한다. 쓰다 만 임시 파일도 지운다.
// 기존 파일이 있으면 실행 권한 등 원래 모드와 소유자를 유지하고, 새로 만들 때만 0600을 적용한다.
export function writeFileAtomic(target: string, content: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const original = fs.existsSync(target) ? fs.statSync(target) : null;
  const mode = original ? original.mode & 0o777 : 0o600;
  const temporary = `${target}.web-agent-manager-${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(temporary, content, { mode });
    // 서버가 다른 계정으로 돌면 새 파일의 소유자가 바뀌어 원래 주인이 읽지 못한다. 되돌릴 권한이 없으면 그대로 저장한다.
    if (original) try { fs.chownSync(temporary, original.uid, original.gid); } catch { /* 저장은 이어 간다 */ }
    fs.renameSync(temporary, target);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

// CLI 설정 파일을 바꾼다. 링크로 관리하는 파일이면 링크를 둔 채 실제 파일을 바꾼다.
export function replaceConfigFile(file: string, content: string): void {
  writeFileAtomic(fs.existsSync(file) ? fs.realpathSync(file) : file, content);
}

// 파일을 고친 시각. 화면이 연 뒤 바뀌었는지 견주는 값이며, 파일이 없으면 null이다.
export function fileModifiedAt(target: string): string | null {
  return fs.existsSync(target) ? fs.statSync(target).mtime.toISOString() : null;
}

// 화면이 파일을 연 뒤 다른 곳에서 고쳤는지 본다(#301, #398). 시각을 보내지 않는 옛 화면이면 확인하지 않는다.
export function changedSinceOpened(target: string, opened: unknown): boolean {
  return (typeof opened === "string" || opened === null) && opened !== fileModifiedAt(target);
}

// 선택한 채팅이 전용 worktree를 쓰면 그 경로를, 아니면 프로젝트 공유 checkout을 돌려준다.
// 파일 탭·지침처럼 "지금 이 채팅이 실제로 보고 있는 폴더"를 기준으로 동작해야 하는 API가 쓴다.
export function chatWorkspacePath(
  database: AppDatabase,
  workspaces: { workspacePath(projectId: number, chatId?: number | null): string } | undefined,
  projectId: number,
  chatId?: number | null,
): string {
  if (workspaces && chatId) {
    try {
      return workspaces.workspacePath(projectId, chatId);
    } catch {
      // 연결이 끊긴 worktree는 프로젝트 경로로 되돌아가 화면이 비지 않게 한다.
    }
  }
  return getProjectPath(database, projectId);
}

// 프로젝트 ID로 등록된 실제 프로젝트 경로를 조회한다.
export function getProjectPath(database: AppDatabase, projectId: number): string {
  const row = database.prepare("SELECT path FROM projects WHERE id = ? AND active = 1").get(projectId) as { path: string } | undefined;
  if (!row) throw new TextError("프로젝트를 찾을 수 없습니다.");
  return fs.realpathSync(row.path);
}

// 두 실제 경로가 프로젝트 루트 안의 동일한 경계에 있는지 확인한다.
function assertInsideProject(projectRoot: string, target: string): void {
  if (target !== projectRoot && !target.startsWith(`${projectRoot}${path.sep}`)) throw new TextError("프로젝트 경로를 벗어났습니다.");
}

// 프로젝트 상대 경로를 symlink 우회 없이 실제 또는 안전한 생성 예정 경로로 변환한다.
export function resolveProjectPath(projectRoot: string, relativePath: string, mustExist = true): string {
  if (path.isAbsolute(relativePath) || relativePath.includes("\0")) throw new TextError("유효하지 않은 상대 경로입니다.");
  const actualRoot = fs.realpathSync(projectRoot);
  const candidate = path.resolve(actualRoot, relativePath || ".");
  assertInsideProject(actualRoot, candidate);
  if (mustExist || fs.existsSync(candidate)) {
    const actual = fs.realpathSync(candidate);
    assertInsideProject(actualRoot, actual);
    return actual;
  }
  let ancestor = path.dirname(candidate);
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw new TextError("생성 경로의 상위 디렉터리를 찾을 수 없습니다.");
    ancestor = parent;
  }
  assertInsideProject(actualRoot, fs.realpathSync(ancestor));
  return candidate;
}

// 심볼릭 링크를 거친 경로와 프로젝트 폴더 자체를 거부한다. 링크를 따라가 다른 파일을 읽거나 지우지 않게 한다(#176).
export function assertNoSymlinkPath(projectRoot: string, relativePath: string): void {
  const actualRoot = fs.realpathSync(projectRoot);
  const target = path.resolve(actualRoot, relativePath);
  assertInsideProject(actualRoot, target);
  if (target === actualRoot) throw new TextError("프로젝트 폴더 자체는 이 기능의 대상이 아닙니다.");
  let current = actualRoot;
  for (const segment of path.relative(actualRoot, target).split(path.sep)) {
    current = path.join(current, segment);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new TextError("symlink를 거친 경로는 사용할 수 없습니다.");
  }
}

// 일반 파일 API에서 접근하면 안 되는 민감 경로를 거부한다.
// 내부망(allowHidden) 요청은 사용자 결정에 따라 .env·.git 등 민감 경로까지 일반 파일처럼 다룬다.
export function assertNonSensitiveRelativePath(relativePath: string, access: FilePathAccess = {}): void {
  if (access.allowHidden) return;
  const segments = relativePath.split(/[\\/]+/).filter(Boolean);
  if (segments.some((segment) => {
    const normalized = foldFileName(segment.trim());
    return SENSITIVE_SEGMENTS.has(normalized) || normalized.startsWith(".env") || isSecretFileName(normalized);
  })) {
    throw new TextError("일반 파일 기능으로 접근할 수 없는 경로입니다.");
  }
  const hidden = segments.filter((segment) => segment.startsWith("."));
  if (access.allowSafeHidden && !hidden.some((segment) => SECRET_HIDDEN_SEGMENT.test(foldFileName(segment)))) return;
  if (hidden.length) {
    throw new TextError("외부 네트워크에서는 숨김 경로에 접근할 수 없습니다.");
  }
}

// symlink 해석 후의 실제 프로젝트 상대 경로에도 민감 세그먼트가 없는지 확인한다.
export function assertNonSensitiveResolvedPath(projectRoot: string, target: string, access: FilePathAccess = {}): void {
  const actualRoot = fs.realpathSync(projectRoot);
  const relative = path.relative(actualRoot, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new TextError("프로젝트 경로를 벗어났습니다.");
  if (!relative || access.allowHidden) return;
  assertNonSensitiveRelativePath(relative, access);
  // 적은 이름이 달라도 같은 파일로 열릴 수 있어 디스크에 적힌 이름으로도 본다.
  assertNonSensitiveRelativePath(path.relative(nameOnDisk(actualRoot), nameOnDisk(target)), access);
}

// 디스크에 적힌 실제 경로. 아직 없는 부분은 적은 대로 둔다.
function nameOnDisk(target: string): string {
  try { return fs.realpathSync.native(target); } catch { const parent = path.dirname(target); return parent === target ? target : path.join(nameOnDisk(parent), path.basename(target)); }
}

// 일반 파일 API용으로 경계 검증과 민감 경로 검증을 모두 적용해 프로젝트 경로를 해석한다.
export function resolveNonSensitiveProjectPath(projectRoot: string, relativePath: string, mustExist = true, access: FilePathAccess = {}): string {
  assertNonSensitiveRelativePath(relativePath, access);
  const target = resolveProjectPath(projectRoot, relativePath, mustExist);
  assertNonSensitiveResolvedPath(projectRoot, target, access);
  return target;
}
