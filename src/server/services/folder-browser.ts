import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../core/config";
import type { AppDatabase } from "../core/database";
import { assertAllowedPath, canonicalPath, isInsideRoot, safeBasename } from "../core/security";
import { TextError } from "../core/text-error";

const MAX_FOLDERS = 1_000;
const MAX_RECENT = 4;
// macOS가 안을 들여다보기만 해도 권한 창을 띄우는 홈 아래 폴더. 사용자가 직접 들어가기 전에는 건드리지 않는다.
const MAC_PROTECTED = new Set(["Desktop", "Documents", "Downloads", "Library", "Movies", "Music", "Pictures"]);

type FolderConfig = Pick<AppConfig, "homeDir" | "projectsDir" | "allowedRoots">;
export interface FolderPlace { kind: "home" | "projects" | "root" | "recent"; path: string }
export interface FolderEntry { name: string; path: string; git: boolean; project: string | null }
export interface FolderListing { path: string; parent: string | null; places: FolderPlace[]; folders: FolderEntry[]; truncated: boolean }

// 경로를 비교할 때 쓰는 값. Windows는 대소문자를 구분하지 않는다.
const samePathKey = (target: string): string => process.platform === "win32" ? target.toLowerCase() : target;

// 폴더를 못 읽은 이유를 사용자가 풀 수 있는 말로 바꾼다.
function readFailure(error: unknown): Error {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return new TextError("폴더를 찾을 수 없습니다.");
  if (code === "ENOTDIR") return new TextError("폴더가 아닙니다.");
  if (code === "EACCES" || code === "EPERM") return new TextError("이 폴더를 볼 권한이 없습니다. 그 컴퓨터에서 web-agent-manager의 폴더 접근을 허용했는지 확인해 주세요.");
  return error instanceof Error ? error : new Error(String(error));
}

// 안을 확인하면 macOS 권한 창이 뜰 수 있는 폴더인지 본다.
export function isPrivateMacFolder(target: string, home: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "darwin") return false;
  if (path.posix.dirname(target) === "/Volumes") return true;
  if (isInsideRoot(target, `${home}/Library`, path.posix)) return true;
  return path.posix.dirname(target) === home && MAC_PROTECTED.has(path.posix.basename(target));
}

// 바로 갈 수 있는 곳: 홈, 프로젝트 폴더, 드라이브나 최상위, 최근 프로젝트가 있는 폴더.
function places(database: AppDatabase, config: FolderConfig, home: string): FolderPlace[] {
  const found: FolderPlace[] = [{ kind: "home", path: home }];
  const projects = config.projectsDir ?? path.join(home, "Projects");
  if (fs.existsSync(projects)) found.push({ kind: "projects", path: canonicalPath(projects) });
  for (const root of config.allowedRoots) if (fs.existsSync(root)) found.push({ kind: "root", path: canonicalPath(root) });
  const seen = new Set(found.map((place) => samePathKey(place.path)));
  const recent = database.prepare("SELECT path FROM projects WHERE active = 1 AND projectless = 0 ORDER BY updated_at DESC LIMIT 50").all() as Array<{ path: string }>;
  const parents = recent.map((project) => path.dirname(project.path)).filter((parent) => !seen.has(samePathKey(parent)) && Boolean(seen.add(samePathKey(parent))));
  return [...found, ...parents.slice(0, MAX_RECENT).map((parent): FolderPlace => ({ kind: "recent", path: parent }))]
    .filter((place) => config.allowedRoots.some((root) => fs.existsSync(root) && isInsideRoot(place.path, canonicalPath(root))));
}

// 프로젝트를 추가할 때 고를 폴더를 보여준다. 폴더 이름만 돌려주고 파일은 알리지 않는다(#326).
export async function listFolders(database: AppDatabase, config: FolderConfig, requested: string, hidden = false): Promise<FolderListing> {
  const home = canonicalPath(config.homeDir);
  let current: string;
  let entries: fs.Dirent[];
  try {
    if (requested && !path.isAbsolute(requested)) throw new TextError("절대 경로가 필요합니다.");
    current = assertAllowedPath(requested || home, config.allowedRoots);
    entries = await fs.promises.readdir(current, { withFileTypes: true });
  } catch (error) {
    throw readFailure(error);
  }
  const registered = new Map((database.prepare("SELECT name, path FROM projects WHERE active = 1 AND projectless = 0").all() as Array<{ name: string; path: string }>).map((project) => [samePathKey(project.path), project.name]));
  const candidates = entries
    .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && (hidden || !/^[.$]/.test(entry.name)) && entry.name !== "System Volume Information")
    .sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
  const folders = await Promise.all(candidates.slice(0, MAX_FOLDERS).map(async (entry): Promise<FolderEntry | null> => {
    const target = path.join(current, entry.name);
    if (entry.isSymbolicLink() && !(await fs.promises.stat(target).catch(() => null))?.isDirectory()) return null;
    const git = !isPrivateMacFolder(target, home) && await fs.promises.access(path.join(target, ".git")).then(() => true, () => false);
    return { name: entry.name, path: target, git, project: registered.get(samePathKey(target)) ?? null };
  }));
  const parent = path.dirname(current);
  const parentAllowed = parent !== current && config.allowedRoots.some((root) => isInsideRoot(parent, canonicalPath(root)));
  const listed = folders.filter((folder): folder is FolderEntry => folder !== null);
  // Git 저장소를 먼저 보여준다. 나머지 이름 순서는 그대로 둔다.
  return { path: current, parent: parentAllowed ? parent : null, places: places(database, config, home), folders: [...listed.filter((folder) => folder.git), ...listed.filter((folder) => !folder.git)], truncated: candidates.length > MAX_FOLDERS };
}

// 고르는 화면에서 새 폴더를 만든다. 같은 이름이 있으면 건드리지 않는다.
export function createFolder(config: FolderConfig, parent: string, name: string): string {
  if (!path.isAbsolute(parent)) throw new TextError("절대 경로가 필요합니다.");
  const target = path.join(assertAllowedPath(parent, config.allowedRoots), safeBasename(name));
  try {
    fs.mkdirSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new TextError("같은 이름이 이미 있습니다.");
    throw readFailure(error);
  }
  return target;
}
