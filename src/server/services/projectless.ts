import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../core/config";
import type { AppDatabase } from "../core/database";
import { canonicalPath, isInsideRoot } from "../core/security";

// Codex·Claude 데스크톱 앱은 프로젝트 없이 시작해도 대화마다 전용 폴더를 만든다. 폴더마다 프로젝트로
// 등록하면 목록이 대화 수만큼 늘어나므로, 앱이 만드는 폴더 모양을 알아보고 한 프로젝트로 모은다(#104).
const PROJECTLESS_NAME = "프로젝트 없음";
const PROJECTLESS_DIRNAME = "wam-no-project";
// Codex 기본 위치: <홈>/Documents/Codex/<날짜>/<대화 이름>
const CODEX_WORKSPACE = /[\\/]Documents[\\/]Codex[\\/]\d{4}-\d{2}-\d{2}[\\/][^\\/]+/i;
// Claude 위치: <앱 데이터 폴더>/scratch-workspaces/<계정>/<조직>/scratch-<날짜>-<값>
const CLAUDE_WORKSPACE = /[\\/](?:Claude|Claude-3p|Claude-Data[\\/][^\\/]+)[\\/]scratch-workspaces[\\/][^\\/]+/i;
const CLAUDE_WORKSPACE_ROOT = /^.*[\\/]scratch-\d{4}-\d{2}-\d{2}[^\\/]*(?=[\\/]|$)/i;

// Codex 설정에서 바꾼 프로젝트 없는 대화의 기준 폴더를 읽는다. 다른 설정값은 읽거나 남기지 않는다.
function configuredCodexRoot(historyFile: string | null): string | null {
  const codexHome = historyFile?.match(/^(.*?)[\\/](?:archived_)?sessions[\\/]/)?.[1];
  if (!codexHome) return null;
  try {
    const value = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8")
      .match(/^\s*(?:[\w.]+\.)?projectless(?:WorkspaceRoot|_workspace_root)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/m)?.[1];
    if (!value) return null;
    return canonicalPath(value.startsWith("'") ? value.slice(1, -1) : JSON.parse(value) as string);
  } catch {
    return null;
  }
}

// 앱이 만든 프로젝트 없는 대화의 폴더면 이어서 실행할 폴더를, 아니면 null을 돌려준다.
export function projectlessWorkspace(provider: string, cwd: string, historyFile: string | null): string | null {
  if (provider === "claude") {
    // Claude 기록의 cwd는 작업 중 `cd`로 바뀌지만 대화를 다시 열려면 처음 폴더가 필요하다.
    return CLAUDE_WORKSPACE.test(cwd) ? cwd.match(CLAUDE_WORKSPACE_ROOT)?.[0] ?? cwd : null;
  }
  if (provider !== "codex") return null;
  if (CODEX_WORKSPACE.test(cwd)) return cwd;
  const root = configuredCodexRoot(historyFile);
  if (!root) return null;
  const relative = path.relative(root, cwd);
  return /^\d{4}-\d{2}-\d{2}[\\/][^\\/]+/.test(relative) ? cwd : null;
}

// AI가 잠깐 쓰는 임시 폴더이거나 그 아래인지 본다(#330).
export function isTemporaryFolder(config: Pick<AppConfig, "temporaryRoots">, folder: string): boolean {
  return (config.temporaryRoots ?? []).some((root) => fs.existsSync(root) && isInsideRoot(folder, canonicalPath(root)));
}

// '프로젝트 없음'이 등록돼 있으면 돌려준다.
function findProjectlessProject(database: AppDatabase): { id: number; path: string } | undefined {
  return database.prepare("SELECT id, path FROM projects WHERE projectless = 1").get() as { id: number; path: string } | undefined;
}

// 프로젝트 없는 대화를 모으는 프로젝트를 찾거나 만든다. 새 채팅을 시작하는 기본 항목이라 삭제할 수 없다(#104).
export function projectlessProject(database: AppDatabase, config: Pick<AppConfig, "dataDir" | "projectsDir">): { id: number; path: string } {
  const existing = findProjectlessProject(database);
  if (existing) return existing;
  const directory = path.join(config.projectsDir ?? config.dataDir, PROJECTLESS_DIRNAME);
  fs.mkdirSync(directory, { recursive: true });
  database.prepare(`
    INSERT INTO projects(name, path, source, projectless) VALUES (?, ?, 'discovered', 1)
    ON CONFLICT(path) DO UPDATE SET projectless = 1, active = 1
  `).run(PROJECTLESS_NAME, canonicalPath(directory));
  return findProjectlessProject(database)!;
}

// WAM에서 프로젝트 없이 시작한 채팅의 전용 폴더를 만든다. 채팅끼리 파일이 섞이지 않게 매번 새 폴더를 쓴다(#104).
export function createProjectlessWorkspace(root: string, chatId: number, now = new Date()): string {
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
  const directory = path.join(root, date);
  fs.mkdirSync(directory, { recursive: true });
  return canonicalPath(fs.mkdtempSync(path.join(directory, `chat-${chatId}-`)));
}

// WAM이 만든 전용 폴더나 그 하위면 전용 폴더를, 아니면 null을 돌려준다.
export function managedProjectlessWorkspace(database: AppDatabase, cwd: string): string | null {
  const root = findProjectlessProject(database)?.path;
  if (!root) return null;
  const folder = path.relative(root, cwd).match(/^\d{4}-\d{2}-\d{2}[\\/][^\\/]+/)?.[0];
  return folder ? path.join(root, folder) : null;
}

// 예전 버전이 대화마다 등록한 프로젝트를 한곳으로 옮긴다. 일정·프로필 등 다른 데이터가 연결됐으면 그대로 둔다.
export function mergeProjectlessProjects(database: AppDatabase, config: Pick<AppConfig, "dataDir" | "projectsDir" | "temporaryRoots">): number {
  const linkedTables = (database.prepare(`
    SELECT m.name AS name, f."from" AS column FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
    WHERE m.type = 'table' AND f."table" = 'projects' AND m.name NOT IN ('chats', 'users')
  `).all() as Array<{ name: string; column: string }>);
  const projects = database.prepare("SELECT id, path FROM projects WHERE source = 'discovered' AND active = 1 AND projectless = 0").all() as Array<{ id: number; path: string }>;
  let merged = 0;
  for (const project of projects) {
    const chats = database.prepare("SELECT provider, history_file FROM chats WHERE project_id = ?").all(project.id) as Array<{ provider: string; history_file: string | null }>;
    // 임시 폴더는 채팅이 남아 있지 않아도 목록에서 치운다(#330).
    if (!isTemporaryFolder(config, project.path) && (!chats.length || !chats.every((chat) => projectlessWorkspace(chat.provider, project.path, chat.history_file)))) continue;
    if (linkedTables.some((table) => database.prepare(`SELECT 1 FROM "${table.name}" WHERE "${table.column}" = ?`).get(project.id))) continue;
    database.transaction(() => {
      const target = projectlessProject(database, config);
      database.prepare("UPDATE chats SET project_id = ?, worktree_path = COALESCE(worktree_path, ?) WHERE project_id = ?").run(target.id, project.path, project.id);
      database.prepare("UPDATE users SET last_project_id = ? WHERE last_project_id = ?").run(target.id, project.id);
      database.prepare("DELETE FROM projects WHERE id = ?").run(project.id);
    })();
    merged += 1;
  }
  return merged;
}
