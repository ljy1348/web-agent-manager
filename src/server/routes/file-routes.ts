import fs from "node:fs";
import path from "node:path";
import { Router } from "express";
import { ZipArchive } from "archiver";
import type { AppDatabase } from "../core/database";
import { requestReauthentication, requireAdmin, type AuthenticatedRequest } from "../core/auth";
import { isAgentControlFile } from "../core/instruction-files";
import { realTarget } from "../core/outside-paths";
import { requireTrustedNetworkOrMfa } from "../core/network";
import { foldFileName, safeBasename } from "../core/security";
import { writeAudit } from "../core/audit";
import { ATTACHMENTS_DIRNAME } from "../services/chat-prompt";
import { assertNonSensitiveRelativePath, chatWorkspacePath, getProjectPath, resolveNonSensitiveProjectPath, assertNoSymlinkPath, resolveProjectPath, writeFileAtomic, type FilePathAccess } from "./helpers";
import type { GitWorkspaceService } from "../services/git-workspaces";
import { processMultipartFiles, streamToFile } from "../core/uploads";
import { resolveSessionArtifactPath } from "../services/session-artifacts";
import { resolveFileReference } from "../services/file-reference";
import { TextError } from "../core/text-error";
import { phrase } from "../../shared/i18n";

// 재귀 압축의 민감 경로 필터링을 보강할 때까지 ZIP 다운로드를 차단한다.
const archiveDownloadEnabled = false;
const TEXT_PREVIEW_LIMIT = 256 * 1024;
const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".json", ".jsonl", ".js", ".jsx", ".ts", ".tsx", ".css", ".scss", ".html", ".xml",
  ".yml", ".yaml", ".toml", ".ini", ".conf", ".sh", ".bash", ".zsh", ".sql", ".py", ".rb", ".go", ".rs", ".java",
  ".c", ".h", ".cpp", ".hpp", ".cs", ".php", ".kt", ".swift", ".log", ".csv", ".tsv", ".gitignore",
]);
const INLINE_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown"]);
const HTML_EXTENSIONS = new Set([".html", ".htm"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".m4v", ".mov", ".webm", ".ogv"]);
const AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".ogg", ".oga", ".m4a", ".flac"]);
const ZIP_ARCHIVE_EXTENSIONS = new Set([".zip", ".epub"]);
const PREVIEW_CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".ogv": "video/ogg",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".m4a": "audio/mp4", ".flac": "audio/flac",
  ".pdf": "application/pdf", ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
};
type PreviewKind = "markdown" | "html" | "image" | "video" | "audio" | "pdf" | "archive" | "text";

// 요청의 신뢰 네트워크 여부를 일반 파일 경로 정책 옵션으로 변환한다.
function fileAccess(request: AuthenticatedRequest): { allowHidden: boolean } {
  return { allowHidden: request.trustedNetwork === true };
}

// 읽기 요청은 외부망이어도 MFA로 본인 확인했으면 민감하지 않은 숨김 폴더까지 허용한다(#131).
function fileReadAccess(request: AuthenticatedRequest): FilePathAccess {
  return { ...fileAccess(request), allowSafeHidden: request.mfa === "verified" };
}

// 채팅 첨부를 저장할 때 붙인 `시각_난수_` 접두어를 빼고 사용자가 올린 이름을 돌려준다(#103).
function attachmentFilename(target: string): string {
  return path.basename(target).replace(/^\d{13}_[0-9a-f]{8}_(?=.)/, "");
}

// 화면에 바로 보여주는 응답에도 한글 이름을 표준 형식(filename*)으로 알린다.
function inlineDisposition(filename: string): string {
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `inline; filename="${filename.replace(/[^\x20-\x7e]|["\\%]/g, "_")}"; filename*=UTF-8''${encoded}`;
}

// 디렉터리 항목을 웹 파일 탐색기용 메타데이터로 변환한다.
function listDirectory(root: string, relativePath: string, access: FilePathAccess): Array<Record<string, unknown>> {
  const directory = resolveNonSensitiveProjectPath(root, relativePath, true, access);
  if (!fs.statSync(directory).isDirectory()) throw new TextError("디렉터리가 아닙니다.");
  return fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => {
      if (entry.isSymbolicLink()) return false;
      try {
        assertNonSensitiveRelativePath(path.join(relativePath, entry.name), access);
        return true;
      } catch {
        return false;
      }
    })
    .map((entry) => {
      const target = path.join(directory, entry.name);
      const stat = fs.lstatSync(target);
      return { name: entry.name, directory: entry.isDirectory(), size: stat.size, modifiedAt: stat.mtime.toISOString() };
    })
    .sort((a, b) => Number(b.directory) - Number(a.directory) || String(a.name).localeCompare(String(b.name)));
}

// 이름 검색이 무의미하게 오래 걸리지 않도록 재귀 탐색에서 건너뛸 무거운 디렉터리(민감 경로가 아니라 크기 때문).
const SEARCH_SKIP_DIRS = new Set(["node_modules", "dist", "build", ".next", "target", "vendor", "__pycache__", ".venv", "venv", "coverage"]);
const FILE_REFERENCE_BATCH_LIMIT = 20;
const FILE_SEARCH_RESULT_LIMIT = 40;
const FILE_SEARCH_MAX_SCANNED = 20000;

interface FileSearchMatch {
  path: string;
  directory: boolean;
}

// 채팅 입력창의 "@파일" 자동완성을 위해 프로젝트 트리를 이름 부분일치로 얕게 탐색한다. 폴더도
// 이름이 일치하면 결과에 포함하되(선택하면 파일 탭에서 그 폴더를 바로 열 수 있게) 계속 재귀는 한다.
// listDirectory와 동일한 민감 경로 정책을 항목마다 적용하고, 결과·스캔 수 상한으로 큰 트리에서도 응답이 늦어지지 않게 한다.
function searchFiles(root: string, query: string, access: FilePathAccess): FileSearchMatch[] {
  const needle = query.trim().toLowerCase();
  const matches: FileSearchMatch[] = [];
  let scanned = 0;
  const stack: string[] = [""];
  while (stack.length && matches.length < FILE_SEARCH_RESULT_LIMIT && scanned < FILE_SEARCH_MAX_SCANNED) {
    const relativeDir = stack.pop()!;
    const directory = relativeDir ? path.join(root, relativeDir) : root;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      scanned += 1;
      if (scanned > FILE_SEARCH_MAX_SCANNED) break;
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      try {
        assertNonSensitiveRelativePath(relativePath, access);
      } catch {
        continue;
      }
      const isDirectory = entry.isDirectory();
      if (isDirectory && SEARCH_SKIP_DIRS.has(entry.name)) continue;
      if (!needle || relativePath.toLowerCase().includes(needle)) {
        matches.push({ path: relativePath, directory: isDirectory });
        if (matches.length >= FILE_SEARCH_RESULT_LIMIT) break;
      }
      if (isDirectory) stack.push(relativePath);
    }
  }
  return matches.sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path));
}

// 파일 전체를 읽지 않고 형식 판별에 필요한 앞부분만 읽는다.
function readFilePrefix(target: string, length: number): Buffer {
  const header = Buffer.alloc(length);
  const fd = fs.openSync(target, "r");
  let read = 0;
  try {
    read = fs.readSync(fd, header, 0, header.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  return header.subarray(0, read);
}

// 브라우저 미리보기 형식이 실제 파일 앞부분과 일치하는지 확인한다.
function hasPreviewSignature(target: string, extension = path.extname(target).toLowerCase()): boolean {
  const header = readFilePrefix(target, 1024);
  if (extension === ".png") return header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (extension === ".jpg" || extension === ".jpeg") return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  if (extension === ".gif") return header.subarray(0, 6).toString("ascii") === "GIF87a" || header.subarray(0, 6).toString("ascii") === "GIF89a";
  if (extension === ".webp") return header.subarray(0, 4).toString("ascii") === "RIFF" && header.subarray(8, 12).toString("ascii") === "WEBP";
  if (extension === ".bmp") return header[0] === 0x42 && header[1] === 0x4d;
  if ([".mp4", ".m4v", ".mov", ".m4a"].includes(extension)) return header.subarray(4, 8).toString("ascii") === "ftyp";
  if (extension === ".webm") return header.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  if (extension === ".ogv" || extension === ".ogg" || extension === ".oga") return header.subarray(0, 4).toString("ascii") === "OggS";
  if (extension === ".mp3") return header.subarray(0, 3).toString("ascii") === "ID3" || (header[0] === 0xff && (header[1] & 0xe0) === 0xe0);
  if (extension === ".wav") return header.subarray(0, 4).toString("ascii") === "RIFF" && header.subarray(8, 12).toString("ascii") === "WAVE";
  if (extension === ".flac") return header.subarray(0, 4).toString("ascii") === "fLaC";
  if (extension === ".pdf") return header.indexOf(Buffer.from("%PDF-")) >= 0;
  if (ZIP_ARCHIVE_EXTENSIONS.has(extension)) {
    const signature = header.subarray(0, 4);
    return signature.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
      || signature.equals(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
      || signature.equals(Buffer.from([0x50, 0x4b, 0x07, 0x08]));
  }
  return false;
}

// 브라우저에서 inline으로 렌더해도 스크립트가 실행되지 않는 이미지 형식만 허용한다.
function assertInlinePreviewAllowed(target: string): void {
  if (!INLINE_IMAGE_EXTENSIONS.has(path.extname(target).toLowerCase())) throw new TextError("inline 미리보기를 허용하지 않는 파일 형식입니다.");
  if (!hasPreviewSignature(target)) throw new TextError("파일 내용이 이미지 형식과 일치하지 않습니다.");
}

// 확장자와 앞부분 바이트를 기준으로 브라우저 텍스트 미리보기에 적합한 파일인지 확인한다.
function isTextPreviewable(target: string): boolean {
  const extension = path.extname(target).toLowerCase();
  const knownText = TEXT_EXTENSIONS.has(extension) || TEXT_EXTENSIONS.has(path.basename(target).toLowerCase());
  const sample = readFilePrefix(target, 4096);
  if (sample.includes(0)) return false;
  if (!sample.length) return true;
  let control = 0;
  for (const byte of sample) if (byte < 9 || (byte > 13 && byte < 32)) control += 1;
  return knownText || control / sample.length < 0.02;
}

// 확장자와 파일 시그니처를 함께 사용해 안전한 미리보기 종류를 결정한다.
function previewKind(target: string): PreviewKind | null {
  const extension = path.extname(target).toLowerCase();
  if (MARKDOWN_EXTENSIONS.has(extension) && isTextPreviewable(target)) return "markdown";
  if (HTML_EXTENSIONS.has(extension) && isTextPreviewable(target)) return "html";
  if (INLINE_IMAGE_EXTENSIONS.has(extension)) return hasPreviewSignature(target, extension) ? "image" : null;
  if (VIDEO_EXTENSIONS.has(extension)) return hasPreviewSignature(target, extension) ? "video" : null;
  if (AUDIO_EXTENSIONS.has(extension)) return hasPreviewSignature(target, extension) ? "audio" : null;
  if (extension === ".pdf") return hasPreviewSignature(target, extension) ? "pdf" : null;
  if (ZIP_ARCHIVE_EXTENSIONS.has(extension)) return hasPreviewSignature(target, extension) ? "archive" : null;
  return isTextPreviewable(target) ? "text" : null;
}

// Express 5 wildcard 파라미터를 프로젝트 상대 경로 문자열로 복원한다.
function wildcardPath(value: unknown): string {
  if (Array.isArray(value)) return value.map(String).join("/");
  return typeof value === "string" ? value : "";
}

// 첨부 경로를 채팅 ID와 단일 저장 파일명으로 제한해 일반 숨김 경로 접근과 분리한다.
function parseAttachmentPath(relativePath: string): { chatId: number; normalized: string } {
  const normalized = relativePath.replaceAll("\\", "/").replace(/^\/+/, "");
  const match = normalized.match(/^\.(?:web-agent-manager|myagent)-uploads\/([1-9]\d*)\/([^/]+)$/);
  if (!match || safeBasename(match[2]) !== match[2]) throw new TextError("유효하지 않은 첨부 경로입니다.");
  return { chatId: Number(match[1]), normalized };
}

const CONTROL_SCAN_LIMIT = 3_000;

// 안에 지침이나 CLI 설정이 든 폴더인지 본다. 너무 커서 다 보지 못하면 들어 있는 것으로 친다(#303).
function holdsControlFile(folder: string, configFolders: string[]): boolean {
  const waiting = [folder];
  let seen = 0;
  for (let current = waiting.pop(); current; current = waiting.pop()) {
    for (const entry of fs.statSync(current, { throwIfNoEntry: false })?.isDirectory() ? fs.readdirSync(current, { withFileTypes: true }) : []) {
      // 설치한 패키지에 든 지침은 CLI가 읽지 않는다.
      if (entry.name === "node_modules") continue;
      const target = path.join(current, entry.name);
      if ((seen += 1) > CONTROL_SCAN_LIMIT || isAgentControlFile(target, configFolders)) return true;
      if (entry.isDirectory()) waiting.push(target);
    }
  }
  return false;
}

// 프로젝트 파일 탐색·업로드·다운로드·ZIP API를 구성한다.
// 업로드 도중 본인 확인이 필요한 파일을 만났음을 알린다.
class ReauthenticationNeeded extends Error {}

export function createFileRouter(database: AppDatabase, workspaces?: GitWorkspaceService): Router {
  // 선택한 채팅이 전용 worktree를 쓰면 파일 탭도 그 폴더를 봐야 한다(요청의 chatId 기준).
  const rootFor = (request: AuthenticatedRequest, projectId: number): string =>
    chatWorkspacePath(database, workspaces, projectId, Number(request.query.chatId) || null);
  // 읽을 파일을 찾는다. 채팅의 폴더를 옮기기 전에 붙인 첨부와 그림은 원래 프로젝트 폴더에 남아 있으므로 거기서도 찾는다(#284).
  // 코드 파일까지 넓히면 다른 브랜치의 내용이 이 채팅의 것처럼 보이므로 하지 않는다.
  const readTarget = (request: AuthenticatedRequest, projectId: number, relativePath: string): string => {
    const root = rootFor(request, projectId);
    const find = (folder: string): string => resolveNonSensitiveProjectPath(folder, relativePath, true, fileReadAccess(request));
    try { return find(root); } catch (error) {
      const movable = INLINE_IMAGE_EXTENSIONS.has(path.extname(relativePath).toLowerCase()) || relativePath.split(/[\\/]/)[0] === ATTACHMENTS_DIRNAME;
      const original = movable && (error as NodeJS.ErrnoException).code === "ENOENT" ? getProjectPath(database, projectId) : root;
      if (original === root) throw error;
      return find(original);
    }
  };
  // 지침과 CLI 설정은 저장하면 이후 모든 채팅에 적용되므로, 지침 화면과 똑같이 최근 본인 확인을 요구한다.
  const configFolders = (): string[] => [...(database.prepare("SELECT config_dir FROM agent_accounts WHERE config_dir IS NOT NULL").all() as Array<{ config_dir: string }>).map((row) => row.config_dir),
    ...["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME"].flatMap((name) => process.env[name] ?? [])];
  const mayWrite = (request: AuthenticatedRequest, target: string): boolean => request.recentReauth === true || !isAgentControlFile(target, configFolders());
  // 폴더를 옮기면 그 안에 든 계정 설정 폴더도 함께 바뀌므로, 안쪽에 설정 폴더가 있는 경로도 본인 확인을 요구한다(#301).
  const mayMoveFolder = (request: AuthenticatedRequest, target: string): boolean => request.recentReauth === true
    || (mayWrite(request, target) && !configFolders().some((folder) => foldFileName(realTarget(path.resolve(folder))).startsWith(`${foldFileName(target)}${path.sep}`)) && !holdsControlFile(target, configFolders()));
  const router = Router();
  // 권한 정책: 파일 목록 조회는 로그인 사용자에게 허용하고, 파일 반출·업로드·압축은 관리자만 허용한다.
  router.get("/projects/:id/files", (request: AuthenticatedRequest, response, next) => {
    try {
      const root = rootFor(request, Number(request.params.id));
      const relativePath = typeof request.query.path === "string" ? request.query.path : "";
      response.json({ path: relativePath, entries: listDirectory(root, relativePath, fileReadAccess(request)), hiddenFilesVisible: request.trustedNetwork === true });
    } catch (error) {
      next(error);
    }
  });
  // 채팅 입력창의 "@파일" 멘션 자동완성이 쓰는 이름 검색. 목록 조회와 같은 권한(로그인 사용자)으로 연다.
  router.get("/projects/:id/files/search", (request: AuthenticatedRequest, response, next) => {
    try {
      const root = rootFor(request, Number(request.params.id));
      const query = typeof request.query.q === "string" ? request.query.q : "";
      response.json({ query, matches: searchFiles(root, query, fileReadAccess(request)) });
    } catch (error) {
      next(error);
    }
  });
  // AI가 답변에 쓴 파일 표기들이 실제로 가리키는 파일을 찾는다(#131). 이름만 알려 주므로 검색과 같은 권한으로 연다.
  router.get("/projects/:id/files/resolve", (request: AuthenticatedRequest, response, next) => {
    void (async () => {
      const projectId = Number(request.params.id);
      const root = rootFor(request, projectId);
      const access = fileReadAccess(request);
      const references = [request.query.ref ?? []].flat().filter((item): item is string => typeof item === "string" && item.length > 0 && item.length <= 500).slice(0, FILE_REFERENCE_BATCH_LIMIT);
      const results = await Promise.all(references.map(async (reference) => {
        if (!path.isAbsolute(reference) && !/^[a-zA-Z]:[\\/]/.test(reference)) return { ref: reference, matches: await resolveFileReference(root, reference, access) };
        // 절대 경로는 이 채팅이 만든 임시 산출물인지만 답한다. 다른 위치의 파일이 있는지는 알려 주지 않는다.
        let artifact = false;
        try {
          resolveSessionArtifactPath(database, workspaces, projectId, Number(request.query.chatId) || 0, reference);
          artifact = true;
        } catch {
          // 이 채팅의 산출물이 아니면 링크로 만들지 않는다.
        }
        return { ref: reference, matches: [], artifact };
      }));
      response.json({ results });
    })().catch(next);
  });
  router.post("/projects/:id/files/upload", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    const projectId = Number(request.params.id);
    let root: string;
    try {
      root = rootFor(request, projectId);
    } catch (error) {
      next(error);
      return;
    }
    const relativeDirectory = typeof request.query.path === "string" ? request.query.path : "";
    const overwrite = request.query.overwrite === "true";
    try {
      const access = fileAccess(request);
      const destination = resolveNonSensitiveProjectPath(root, relativeDirectory, true, access);
      if (!fs.statSync(destination).isDirectory()) throw new TextError("업로드 대상이 디렉터리가 아닙니다.");
      const uploads: Array<{ name: string; size: number; hash: string }> = [];
      void processMultipartFiles(request, {
        destinationDir: destination,
        maxFileBytes: 100 * 1024 * 1024,
        maxTotalBytes: 200 * 1024 * 1024,
        maxFiles: 20,
      }, async (stream, info, accountBytes) => {
        const filename = safeBasename(info.filename);
        resolveNonSensitiveProjectPath(root, path.join(relativeDirectory, filename), false, access);
        if (!mayWrite(request, path.join(destination, filename))) throw new ReauthenticationNeeded();
        const { size, hash } = await streamToFile(stream, destination, filename, {
          overwrite,
          maxBytes: 100 * 1024 * 1024,
          accountBytes,
        });
        uploads.push({ name: filename, size, hash });
      }).then(() => {
        writeAudit(database, request.authUser!.id, "file.upload", "project", projectId, { path: relativeDirectory, uploads });
        response.status(201).json({ uploads });
      }).catch((error) => error instanceof ReauthenticationNeeded ? requestReauthentication(response) : next(error));
    } catch (error) {
      next(error);
    }
  });
  // 주소 끝의 이름은 헤더의 한글 이름을 못 읽는 안드로이드 앱이 저장할 이름으로 쓴다. 서버는 path만 사용한다(#103).
  router.get(["/projects/:id/files/download", "/projects/:id/files/download/:filename"], requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const relativePath = String(request.query.path ?? "");
      const target = readTarget(request, projectId, relativePath);
      if (!fs.statSync(target).isFile()) throw new TextError("다운로드 대상이 파일이 아닙니다.");
      writeAudit(database, request.authUser!.id, "file.download", "project", projectId, { path: relativePath, size: fs.statSync(target).size });
      // res.download()은 항상 Content-Disposition: attachment를 보내 브라우저가 무조건 저장 창을
      // 띄운다 — 채팅에 첨부된 이미지를 탭해서 "크게 보기"로 쓰는 경우(inline=1)에는 그 자리에서
      // 바로 보여줘야 하는데, 모바일 브라우저는 attachment 응답을 받으면 페이지 이동 없이 다운로드
      // 알림만 띄워 아무 반응이 없는 것처럼 보였다(실기기로 확인). 파일 탭의 진짜 "다운로드" 버튼은
      // inline 파라미터 없이 이 라우트를 그대로 쓰므로 기존 저장 동작이 그대로 유지된다.
      const filename = path.basename(target);
      response.setHeader("X-Content-Type-Options", "nosniff");
      if (request.query.inline) {
        assertInlinePreviewAllowed(target);
        // response.download과 동일하게 dotfiles를 허용해야 숨김 첨부 폴더 안의 파일도 열린다.
        response.sendFile(target, { dotfiles: "allow", headers: { "Content-Disposition": inlineDisposition(filename) } });
      } else {
        response.download(target, filename, { dotfiles: "allow" });
      }
    } catch (error) {
      next(error);
    }
  });
  router.get(["/projects/:id/attachments/content", "/projects/:id/attachments/content/:filename"], requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const { chatId, normalized } = parseAttachmentPath(String(request.query.path ?? ""));
      const chat = database.prepare("SELECT id FROM chats WHERE id = ? AND project_id = ?").get(chatId, projectId);
      if (!chat) throw new TextError("이 프로젝트의 첨부파일이 아닙니다.");
      const workspacePath = chatWorkspacePath(database, workspaces, projectId, chatId);
      assertNoSymlinkPath(workspacePath, normalized);
      const target = resolveProjectPath(workspacePath, normalized);
      if (!fs.statSync(target).isFile()) throw new TextError("첨부 대상이 파일이 아닙니다.");
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Cache-Control", "private, no-store");
      if (request.query.download === "1") {
        writeAudit(database, request.authUser!.id, "chat.attachment_download", "chat", chatId, { path: normalized });
        response.download(target, attachmentFilename(target), { dotfiles: "allow" });
      } else {
        assertInlinePreviewAllowed(target);
        response.sendFile(target, { dotfiles: "allow", headers: { "Content-Disposition": inlineDisposition(attachmentFilename(target)) } });
      }
    } catch (error) {
      next(error);
    }
  });
  // 현재 채팅의 허용된 세션 전용 외부 산출물(Claude scratchpad·Antigravity brain)만 읽기 전용으로 제공한다.
  router.get(["/projects/:id/chats/:chatId/artifacts/content", "/projects/:id/chats/:chatId/artifacts/content/:filename"], requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const chatId = Number(request.params.chatId);
      if (!Number.isInteger(projectId) || projectId <= 0 || !Number.isInteger(chatId) || chatId <= 0) {
        throw new TextError("유효하지 않은 프로젝트 또는 채팅 ID입니다.");
      }
      const { target, relativePath } = resolveSessionArtifactPath(database, workspaces, projectId, chatId, String(request.query.path ?? ""));
      const forceDownload = request.query.download === "1";
      const canInlineImage = !forceDownload
        && INLINE_IMAGE_EXTENSIONS.has(path.extname(target).toLowerCase())
        && hasPreviewSignature(target);
      writeAudit(database, request.authUser!.id, "chat.artifact_read", "chat", chatId, { path: relativePath, download: !canInlineImage });
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Cache-Control", "private, no-store");
      response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      if (canInlineImage) {
        response.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
        response.sendFile(target, { dotfiles: "allow", headers: { "Content-Disposition": inlineDisposition(path.basename(target)) } });
      } else {
        response.download(target, path.basename(target), { dotfiles: "allow" });
      }
    } catch (error) {
      next(error);
    }
  });
  router.get("/projects/:id/files/content/{*filePath}", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const relativePath = wildcardPath(request.params.filePath);
      const target = readTarget(request, projectId, relativePath);
      if (!fs.statSync(target).isFile()) throw new TextError("미리보기 대상이 파일이 아닙니다.");
      const kind = previewKind(target);
      if (!kind || kind === "archive") throw new TextError("미리보기 콘텐츠를 제공하지 않는 파일 형식입니다.");
      const extension = path.extname(target).toLowerCase();
      response.setHeader("Content-Type", PREVIEW_CONTENT_TYPES[extension] ?? "text/plain; charset=utf-8");
      response.setHeader("Content-Disposition", "inline");
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Cache-Control", "private, no-store");
      response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      if (kind === "html") {
        response.setHeader("X-Frame-Options", "SAMEORIGIN");
        response.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; script-src 'none'; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'");
      }
      if (kind === "pdf") {
        response.setHeader("X-Frame-Options", "SAMEORIGIN");
        response.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'self'");
      }
      response.sendFile(target, { dotfiles: "allow" });
    } catch (error) {
      next(error);
    }
  });
  router.get("/projects/:id/files/preview", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const relativePath = String(request.query.path ?? "");
      let target: string;
      try {
        target = readTarget(request, projectId, relativePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new TextError("파일이 없습니다. 지워졌거나 옮겨졌을 수 있습니다.");
        throw error;
      }
      const stat = fs.statSync(target);
      if (!stat.isFile()) throw new TextError("미리보기 대상이 파일이 아닙니다.");
      const modifiedAt = stat.mtime.toISOString();
      // 열어 둔 화면이 바뀐 것이 있는지만 물을 때는 내용을 다시 보내지 않는다(#301).
      if (request.query.known === modifiedAt) {
        response.json({ unchanged: true, modifiedAt });
        return;
      }
      const kind = previewKind(target);
      if (!kind) {
        response.json({ previewable: false, reason: phrase("지원하거나 검증할 수 없는 파일 형식입니다."), size: stat.size, modifiedAt });
        return;
      }
      if (!["markdown", "text"].includes(kind)) {
        response.json({ previewable: true, kind, size: stat.size, modifiedAt });
        return;
      }
      const buffer = Buffer.alloc(Math.min(stat.size, TEXT_PREVIEW_LIMIT));
      const fd = fs.openSync(target, "r");
      try {
        fs.readSync(fd, buffer, 0, buffer.length, 0);
      } finally {
        fs.closeSync(fd);
      }
      response.json({ previewable: true, kind, content: buffer.toString("utf8"), truncated: stat.size > TEXT_PREVIEW_LIMIT, size: stat.size, modifiedAt });
    } catch (error) {
      next(error);
    }
  });
  // 텍스트로 미리볼 수 있는 파일만 편집을 허용한다. 미리보기가 잘린 파일은 편집 화면에 전체 내용이
  // 없어 그대로 저장하면 뒷부분이 사라지므로 클라이언트뿐 아니라 여기서도 막는다.
  router.put("/projects/:id/files/content", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const relativePath = String(request.body?.path ?? "");
      if (typeof request.body?.content !== "string") throw new TextError("저장할 내용이 필요합니다.");
      const content = request.body.content as string;
      const size = Buffer.byteLength(content);
      if (size > TEXT_PREVIEW_LIMIT) throw new TextError("텍스트 편집은 {max}KiB를 초과할 수 없습니다.", { max: TEXT_PREVIEW_LIMIT / 1024 });
      const target = resolveNonSensitiveProjectPath(rootFor(request, projectId), relativePath, true, fileAccess(request));
      const stat = fs.statSync(target);
      if (!stat.isFile()) throw new TextError("편집 대상이 파일이 아닙니다.");
      if (stat.size > TEXT_PREVIEW_LIMIT) throw new TextError("미리보기에서 일부만 읽은 파일은 편집할 수 없습니다.");
      const kind = previewKind(target);
      if (kind !== "text" && kind !== "markdown") throw new TextError("텍스트 형식이 아닌 파일은 편집할 수 없습니다.");
      if (!mayWrite(request, target)) return requestReauthentication(response);
      // 편집하는 사이 에이전트가 같은 파일을 고쳤으면 그 내용을 말없이 지우지 않는다(#301).
      if (typeof request.body?.modifiedAt === "string" && request.body.modifiedAt !== stat.mtime.toISOString()) {
        response.status(409).json({ error: phrase("편집하는 사이 파일이 바뀌었습니다.") });
        return;
      }
      writeFileAtomic(target, content);
      writeAudit(database, request.authUser!.id, "file.write", "project", projectId, { path: relativePath, bytes: size });
      response.json({ saved: true, size, modifiedAt: fs.statSync(target).mtime.toISOString() });
    } catch (error) {
      next(error);
    }
  });
  // 새로 만들거나 옮겨 갈 자리를 찾는다. 폴더가 이미 있어야 하고, 링크를 거친 경로와 쓸 수 없는 이름은 거부한다(#301).
  const newEntryTarget = (root: string, relativePath: string, access: FilePathAccess): string => {
    safeBasename(relativePath.split("/").at(-1) ?? "");
    assertNoSymlinkPath(root, relativePath);
    const target = resolveNonSensitiveProjectPath(root, relativePath, false, access);
    if (!fs.statSync(path.dirname(target), { throwIfNoEntry: false })?.isDirectory()) throw new TextError("넣을 폴더가 없습니다. 폴더를 먼저 만들어 주세요.");
    return target;
  };
  // 빈 파일이나 폴더를 만든다. 같은 이름이 있으면 건드리지 않는다.
  router.post("/projects/:id/files/entry", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const relativePath = String(request.body?.path ?? "").trim();
      const directory = request.body?.directory === true;
      const target = newEntryTarget(rootFor(request, projectId), relativePath, fileAccess(request));
      if (!mayWrite(request, target)) return requestReauthentication(response);
      try {
        if (directory) fs.mkdirSync(target);
        else fs.writeFileSync(target, "", { flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new TextError("같은 이름이 이미 있습니다.");
        throw error;
      }
      writeAudit(database, request.authUser!.id, "file.create", "project", projectId, { path: relativePath, directory });
      response.status(201).json({ path: relativePath, directory });
    } catch (error) {
      next(error);
    }
  });
  // 파일이나 폴더의 이름을 바꾸거나 프로젝트 안의 다른 폴더로 옮긴다. 이미 있는 것은 덮어쓰지 않는다.
  router.post("/projects/:id/files/move", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const from = String(request.body?.from ?? "").trim();
      const to = String(request.body?.to ?? "").trim();
      if (!from) throw new TextError("이름을 바꿀 파일이 필요합니다.");
      const root = rootFor(request, projectId);
      assertNoSymlinkPath(root, from);
      // 막힌 파일이 있는지 없는지도 알려 주지 않게 먼저 거른다.
      resolveNonSensitiveProjectPath(root, from, false, fileAccess(request));
      const directory = fs.lstatSync(resolveProjectPath(root, from)).isDirectory();
      // 폴더는 안에 든 것까지 함께 움직이므로 삭제와 똑같이 .git 같은 숨김 폴더를 막는다.
      const access = directory ? {} : fileAccess(request);
      const source = resolveNonSensitiveProjectPath(root, from, true, access);
      const target = newEntryTarget(root, to, access);
      const sameCase = (value: string): string => process.platform === "linux" ? value : foldFileName(value);
      if (directory && sameCase(target).startsWith(`${sameCase(source)}${path.sep}`)) throw new TextError("폴더를 자기 안으로 옮길 수 없습니다.");
      const allowed = directory ? mayMoveFolder : mayWrite;
      if (!allowed(request, source) || !allowed(request, target)) return requestReauthentication(response);
      const existing = fs.lstatSync(target, { throwIfNoEntry: false });
      const current = fs.lstatSync(source);
      // 맥과 윈도우에서 대소문자만 바꿀 때는 같은 파일이 이미 있는 것으로 보인다.
      const sameEntry = existing?.ino === current.ino && existing.dev === current.dev && foldFileName(source) === foldFileName(target);
      if (existing && !sameEntry) throw new TextError("같은 이름이 이미 있습니다.");
      fs.renameSync(source, target);
      writeAudit(database, request.authUser!.id, "file.move", "project", projectId, { path: from, to, directory });
      response.json({ path: to, directory });
    } catch (error) {
      next(error);
    }
  });
  // 파일·폴더 삭제는 되돌릴 수 없어 다른 파괴적 작업(채팅·프로젝트 삭제 등)과 같은 정책으로
  // 관리자·신뢰 네트워크에서만 허용한다. 요청이 신뢰 네트워크라도 숨김·민감 경로(.git 등)는 이 API로는
  // 절대 지울 수 없게 access를 강제로 비워둔다 — 목록·미리보기와 달리 삭제는 실수 한 번의 대가가 크다.
  router.delete("/projects/:id/files", requireAdmin, requireTrustedNetworkOrMfa, (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const relativePath = String(request.query.path ?? "").trim();
      if (!relativePath) throw new TextError("삭제할 경로가 필요합니다.");
      const root = rootFor(request, projectId);
      assertNoSymlinkPath(root, relativePath);
      const target = resolveNonSensitiveProjectPath(root, relativePath, true, {});
      const directory = fs.lstatSync(target).isDirectory();
      fs.rmSync(target, { recursive: true, force: false });
      writeAudit(database, request.authUser!.id, "file.delete", "project", projectId, { path: relativePath, directory });
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });
  router.post("/projects/:id/files/archive", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    if (!archiveDownloadEnabled) {
      response.status(503).json({ error: phrase("ZIP 다운로드 기능은 현재 비활성화되어 있습니다.") });
      return;
    }
    try {
      const projectId = Number(request.params.id);
      const root = rootFor(request, projectId);
      const paths = Array.isArray(request.body?.paths) ? request.body.paths.filter((item: unknown) => typeof item === "string").slice(0, 100) as string[] : [];
      if (!paths.length) throw new TextError("압축할 파일을 선택해주세요.");
      response.attachment("project-files.zip");
      const archive = new ZipArchive({ zlib: { level: 6 } });
      archive.on("error", next);
      archive.pipe(response);
      for (const relativePath of paths) {
        const target = resolveNonSensitiveProjectPath(root, relativePath, true, fileAccess(request));
        const stat = fs.statSync(target);
        if (stat.isDirectory()) archive.directory(target, relativePath);
        else archive.file(target, { name: relativePath });
      }
      writeAudit(database, request.authUser!.id, "file.archive", "project", projectId, { count: paths.length });
      void archive.finalize();
    } catch (error) {
      next(error);
    }
  });
  return router;
}
