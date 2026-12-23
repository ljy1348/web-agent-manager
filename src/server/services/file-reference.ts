import fs from "node:fs";
import path from "node:path";
import { assertNonSensitiveRelativePath, resolveNonSensitiveProjectPath, type FilePathAccess } from "../routes/helpers";

// 이름만으로 찾을 때 건너뛸 폴더. 파일이 아주 많고 AI가 답변에서 가리킬 일이 거의 없다.
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", ".gradle", "target", "vendor", "__pycache__", ".venv", "venv", "coverage"]);
// /tmp처럼 폴더가 수만 개인 프로젝트에서도 서버를 오래 붙잡지 않게 한다. 얕은 폴더부터 보므로 주요 파일은 상한 안에 든다.
const MAX_INDEXED_FILES = 50_000;
const MAX_INDEXED_DIRS = 5_000;
const MAX_INDEX_MS = 1_500;
const MAX_CACHED_ROOTS = 6;
const INDEX_TTL_MS = 15_000;
export const FILE_REFERENCE_MATCH_LIMIT = 10;

type FileIndex = Map<string, string[]>;
const indexes = new Map<string, { expiresAt: number; index: Promise<FileIndex> }>();

// 프로젝트의 파일을 이름별로 모은다. 큰 프로젝트에서도 다른 요청이 멈추지 않게 비동기로 읽는다.
async function buildIndex(root: string): Promise<FileIndex> {
  const index: FileIndex = new Map();
  const pending = [""];
  const deadline = Date.now() + MAX_INDEX_MS;
  let count = 0;
  for (let position = 0; position < Math.min(pending.length, MAX_INDEXED_DIRS) && count < MAX_INDEXED_FILES && Date.now() < deadline; position += 1) {
    const directory = pending[position];
    const entries = await fs.promises.readdir(path.join(root, directory), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const relative = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) pending.push(relative);
      } else if (entry.isFile()) {
        count += 1;
        const paths = index.get(entry.name);
        if (paths) paths.push(relative);
        else index.set(entry.name, [relative]);
      }
    }
  }
  return index;
}

// 채팅을 열 때 이어지는 조회가 폴더를 매번 다시 훑지 않도록 짧게 재사용한다.
function indexFor(root: string): Promise<FileIndex> {
  const now = Date.now();
  const cached = indexes.get(root);
  if (cached && cached.expiresAt > now) return cached.index;
  indexes.delete(root);
  if (indexes.size >= MAX_CACHED_ROOTS) indexes.delete(indexes.keys().next().value!);
  const index = buildIndex(root);
  indexes.set(root, { expiresAt: now + INDEX_TTL_MS, index });
  return index;
}

// AI가 답변에 쓴 상대 경로나 파일 이름이 가리키는 실제 파일을 찾는다. 적힌 위치에 있으면 그것만, 없으면 끝이 같은 파일을 모두 돌려준다(#131).
export async function resolveFileReference(root: string, reference: string, access: FilePathAccess): Promise<string[]> {
  const segments = reference.replaceAll("\\", "/").split("/").filter((segment) => segment && segment !== ".");
  if (!segments.length || reference.includes("\0")) return [];
  if (!segments.includes("..")) {
    const exact = segments.join("/");
    try {
      if (fs.statSync(resolveNonSensitiveProjectPath(root, exact, true, access)).isFile()) return [exact];
    } catch {
      // 적힌 위치에 없거나 볼 수 없는 파일이면 아래에서 이름으로 찾는다.
    }
  }
  while (segments[0] === "..") segments.shift();
  if (!segments.length || segments.includes("..")) return [];
  const suffix = segments.join("/");
  const candidates = (await indexFor(root)).get(segments[segments.length - 1]) ?? [];
  return candidates
    .filter((candidate) => {
      if (candidate !== suffix && !candidate.endsWith(`/${suffix}`)) return false;
      try {
        assertNonSensitiveRelativePath(candidate, access);
        return true;
      } catch {
        return false;
      }
    })
    .sort((left, right) => left.split("/").length - right.split("/").length || left.localeCompare(right))
    .slice(0, FILE_REFERENCE_MATCH_LIMIT);
}
