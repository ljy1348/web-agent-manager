import { resolveApiUrl } from "../api";

const DIRECT_DOWNLOAD_EXTENSION = /\.(?:apk|aab|ipa|exe|msi|dmg|pkg|deb|rpm|appimage|zip|tar\.gz|tgz|tar|gz|bz2|xz|7z|rar|iso|wasm|bin|jar|whl)$/i;
const KNOWN_FILE_EXT_PATTERN = "(?:tar\\.gz|tsx|ts|jsx|js|mjs|cjs|markdown|md|jpeg|jpg|yaml|yml|tgz|tar|gz|html|htm|scss|sass|less|css|hpp|hh|h|cpp|cc|cxx|c|jsonc|jsonl|json|kts|kt|apk|aab|ipa|exe|msi|dmg|pkg|deb|rpm|appimage|zip|bz2|xz|7z|rar|iso|wasm|bin|jar|whl|png|gif|webp|bmp|svg|ico|mp4|m4v|mov|webm|mp3|wav|ogg|m4a|flac|pdf|csv|tsv|txt|log|sql|py|rb|go|rs|java|cs|php|swift|vue|svelte|sh|bash|zsh|ps1|bat|cmd|toml|ini|conf|cfg|env|xml|gradle|properties|lock|prisma|graphql|gql|proto)";
const HAS_KNOWN_FILE_EXTENSION = new RegExp(`\\.${KNOWN_FILE_EXT_PATTERN}$`, "i");
const KNOWN_ROOT_FILES = new Set([
  "readme.md", "agents.md", "claude.md", "gemini.md", "changelog.md", "history.md",
  "codetree.md", "package.json", "package-lock.json", "tsconfig.json", "dockerfile", "makefile", ".gitignore",
]);
const DOMAIN_FIRST_SEGMENT = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|app|ai|kr|co|edu|gov|gg|me|tv|xyz|sh|cloud|site|info|biz)$/i;
const INLINE_CODE_FORBIDDEN = /[\r\n|;&$(){}=<>*?"'`]/;
const NON_FILE_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_DRIVE_PATH = /^[a-zA-Z]:[\\/]/;
const HASH_LINE_FRAGMENT = /#L(\d+)(?:-L?\d+)?$/i;
// :42, :42:3, :42-50, :15,21처럼 AI가 쓰는 줄 표기. 여러 줄이면 첫 줄로 이동한다(#131).
const COLON_LINE_SUFFIX = /:(\d+)(?:[-:,]\d+)*$/;
// 파일명 중간 확장자에서 잘려 다른 파일로 링크되지 않도록(예: app.apk.sha256 → app.apk, app.js.map → app.js)
// 영숫자·슬래시·추가 확장자(.xxx)가 이어지면 매치를 거부한다. 문장 마침표(app.ts. 다음)는 허용한다.
const FILE_END_BOUNDARY = "(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9])";
const FILE_URL_TOKEN = new RegExp(
  `file://(?:[^\\s"'<>()\\[\\]{}|,;]*\\.${KNOWN_FILE_EXT_PATTERN}(?::\\d+(?:[-:,]\\d+)*|#L\\d+(?:-L?\\d+)?)?${FILE_END_BOUNDARY}|[A-Za-z0-9._/@:%+-]*[A-Za-z0-9._%+-](?::\\d+(?:[-:,]\\d+)*|#L\\d+(?:-L?\\d+)?)?${FILE_END_BOUNDARY})`,
  "gi",
);
const RELATIVE_PATH_TOKEN = new RegExp(
  `(?:\\./)?(?:[A-Za-z0-9._-]+/)+[A-Za-z0-9가-힣._-]+\\.${KNOWN_FILE_EXT_PATTERN}(?::\\d+(?:[-:,]\\d+)*|#L\\d+(?:-L?\\d+)?)?${FILE_END_BOUNDARY}`,
  "gi",
);

// 정규식 메타문자를 안전하게 이스케이프한다.
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 링크나 경로 문자열 끝의 줄 번호(#L10, #L10-L20, :42, :42:3)를 추출한다.
export function extractFileLine(href: string | undefined): number | undefined {
  if (!href) return undefined;
  const hashMatch = href.match(HASH_LINE_FRAGMENT);
  if (hashMatch) {
    const line = Number(hashMatch[1]);
    return Number.isInteger(line) && line > 0 ? line : undefined;
  }
  const withoutFragment = href.split("#", 1)[0].split("?", 1)[0];
  const colonMatch = withoutFragment.match(COLON_LINE_SUFFIX);
  if (colonMatch) {
    const line = Number(colonMatch[1]);
    return Number.isInteger(line) && line > 0 ? line : undefined;
  }
  return undefined;
}

// URL 조각과 에디터 줄 번호를 제거해 실제 파일 경로 후보로 정규화한다.
export function cleanLinkedPath(href: string): string {
  const withoutFragment = href.split("#", 1)[0].split("?", 1)[0];
  let decoded: string;
  try {
    decoded = decodeURIComponent(withoutFragment);
  } catch {
    return "";
  }
  const withoutScheme = decoded.replace(/^file:\/\//i, "").replaceAll("\\", "/");
  // file:///C:/Users/... 형태의 Windows 파일 URL은 선행 슬래시 하나를 벗겨 드라이브 경로로 맞춘다.
  const normalizedDrive = withoutScheme.replace(/^\/([a-zA-Z]:\/)/, "$1");
  return normalizedDrive.replace(COLON_LINE_SUFFIX, "");
}

// 슬래시 경로를 정규화하되 프로젝트 위로 벗어나는 상대 경로는 거부한다.
function normalizeRelativePath(value: string): string | null {
  const parts: string[] = [];
  for (const segment of value.replaceAll("\\", "/").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!parts.length) return null;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.join("/");
}

// 채팅 링크가 현재 프로젝트 내부 파일이면 프로젝트 상대 경로를 반환한다.
export function projectFilePathFromHref(href: string | undefined, projectPath: string | undefined, relativeTo = ""): string | null {
  if (!href || !projectPath || href.startsWith("#")) return null;
  if (NON_FILE_SCHEME.test(href) && !/^file:\/\//i.test(href) && !WINDOWS_DRIVE_PATH.test(href)) return null;
  const linkedPath = cleanLinkedPath(href);
  if (!linkedPath || /^~(?:\/|$)/.test(linkedPath)) return null;
  const normalizedRoot = projectPath.replaceAll("\\", "/").replace(/\/+$/, "");
  const isAbsolute = linkedPath.startsWith("/") || WINDOWS_DRIVE_PATH.test(linkedPath);
  if (isAbsolute) {
    const caseInsensitive = WINDOWS_DRIVE_PATH.test(normalizedRoot);
    const comparePath = caseInsensitive ? linkedPath.toLowerCase() : linkedPath;
    const compareRoot = caseInsensitive ? normalizedRoot.toLowerCase() : normalizedRoot;
    if (comparePath !== compareRoot && !comparePath.startsWith(`${compareRoot}/`)) return null;
    return normalizeRelativePath(linkedPath.slice(normalizedRoot.length));
  }
  return normalizeRelativePath([relativeTo, linkedPath].filter(Boolean).join("/"));
}

// 현재 작업공간과 공유 프로젝트 루트 중 하나에 속하는 경로를 상대 경로로 변환한다.
export function resolveMessageProjectFile(path: string | undefined, projectPath?: string, workspacePath?: string, relativeTo = ""): string | null {
  const workspaceFile = projectFilePathFromHref(path, workspacePath || projectPath, relativeTo);
  if (workspaceFile !== null) return workspaceFile;
  return workspacePath && workspacePath !== projectPath ? projectFilePathFromHref(path, projectPath, relativeTo) : null;
}

// 브라우저 미리보기 대신 즉시 내려받는 바이너리·설치·압축 파일인지 판별한다.
export function isDirectDownloadFile(filePath: string): boolean {
  return DIRECT_DOWNLOAD_EXTENSION.test(filePath);
}

// 상대 경로 후보가 URL 도메인·API 경로가 아닌 실제 프로젝트 파일 경로인지 검사한다.
function isPlausibleRelativeProjectFile(relativePath: string): boolean {
  if (!relativePath || relativePath.startsWith("api/")) return false;
  const firstSegment = relativePath.split("/", 1)[0] || "";
  if (DOMAIN_FIRST_SEGMENT.test(firstSegment)) return false;
  if (relativePath.includes("/")) return HAS_KNOWN_FILE_EXTENSION.test(relativePath);
  return KNOWN_ROOT_FILES.has(relativePath.toLowerCase());
}

// 인라인 코드(`src/client/main.tsx:42`, `/proj/release/app.apk` 등)가 프로젝트 파일이면 경로와 줄 번호를 반환한다.
export function projectFileFromInlineCode(codeText: string, projectPath?: string, workspacePath?: string, relativeTo = ""): { path: string; line?: number } | null {
  if (!projectPath && !workspacePath) return null;
  const trimmed = codeText.trim();
  if (!trimmed || trimmed.length > 400 || INLINE_CODE_FORBIDDEN.test(trimmed)) return null;
  if (NON_FILE_SCHEME.test(trimmed) && !/^file:\/\//i.test(trimmed) && !WINDOWS_DRIVE_PATH.test(trimmed)) return null;
  const isAbsolute = /^file:\/\//i.test(trimmed) || trimmed.startsWith("/") || WINDOWS_DRIVE_PATH.test(trimmed);
  if (!isAbsolute) {
    if (/\s/.test(trimmed)) return null;
    // 하위 폴더 Markdown 미리보기(linkBasePath="docs")에서 `console.log`가 `docs/console.log`로
    // 둔갑하지 않도록, relativeTo를 붙이기 전의 원본 상대 토큰으로 먼저 파일 경로 타당성을 검사한다.
    const rawRelative = cleanLinkedPath(trimmed);
    const normalizedRaw = rawRelative.replace(/^(?:\.\.?\/)+/, "");
    if (!rawRelative) return null;
    const hasDirectory = rawRelative.includes("/");
    if (hasDirectory) {
      if (!normalizedRaw || normalizedRaw.startsWith("api/")) return null;
      const firstSegment = rawRelative.replace(/^\.\//, "").split("/", 1)[0] || "";
      if (DOMAIN_FIRST_SEGMENT.test(firstSegment) || !HAS_KNOWN_FILE_EXTENSION.test(normalizedRaw)) return null;
    } else if (relativeTo || !KNOWN_ROOT_FILES.has(rawRelative.toLowerCase())) {
      return null;
    }
  }
  const resolved = resolveMessageProjectFile(trimmed, projectPath, workspacePath, relativeTo);
  if (!resolved) return null;
  if (!isAbsolute && !isPlausibleRelativeProjectFile(resolved)) return null;
  return { path: resolved, line: extractFileLine(trimmed) };
}

// 폴더 없이 이름만 적은 인라인 코드(`styles.css:42`)를 실제 파일이 있는지 확인할 후보로 돌려준다.
// 이름만으로는 `console.log` 같은 코드와 구분할 수 없어, 서버가 파일을 찾았을 때만 링크로 만든다(#131).
export function bareFileNameFromInlineCode(codeText: string): { name: string; line?: number } | null {
  const trimmed = codeText.trim();
  if (!trimmed || trimmed.length > 200 || /\s/.test(trimmed) || INLINE_CODE_FORBIDDEN.test(trimmed)) return null;
  const name = cleanLinkedPath(trimmed);
  if (!name || name.includes("/") || NON_FILE_SCHEME.test(name) || /^\.env/i.test(name) || !HAS_KNOWN_FILE_EXTENSION.test(name)) return null;
  return { name, line: extractFileLine(trimmed) };
}

export interface PlainTextFileMatch {
  start: number;
  end: number;
  raw: string;
  path: string;
  line?: number;
}

// 일반 텍스트 앞쪽 경계가 경로 시작 위치(문장 처음·공백·여는 괄호 등)인지 확인한다.
function isValidLeadingBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text[index - 1];
  if (prev === "/" || prev === "@" || /[A-Za-z0-9_-]/.test(prev)) return false;
  if (index >= 3 && text.slice(index - 3, index) === "://") return false;
  return true;
}

// 평문 끝에 붙은 문장부호(.,;) 등을 떼어낸다.
function trimTrailingPunctuation(token: string): string {
  return token.replace(/[.,;!?]+$/, "");
}

// 평문(코드 블록·인라인 코드·기존 링크 밖)에서 현재 프로젝트 파일 경로를 겹치지 않게 추출한다.
export function findPlainTextProjectFiles(text: string, projectPath?: string, workspacePath?: string, relativeTo = ""): PlainTextFileMatch[] {
  if (!text || (!projectPath && !workspacePath)) return [];
  const candidates: PlainTextFileMatch[] = [];
  const roots = Array.from(new Set([workspacePath, projectPath]
    .filter((root): root is string => Boolean(root))
    .map((root) => root.replaceAll("\\", "/").replace(/\/+$/, ""))
    .filter(Boolean)))
    .sort((left, right) => right.length - left.length);

  const collect = (regex: RegExp, requireRelativeCheck: boolean): void => {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const start = match.index;
      if (!isValidLeadingBoundary(text, start)) continue;
      const raw = trimTrailingPunctuation(match[0]);
      if (!raw) continue;
      const resolved = resolveMessageProjectFile(raw, projectPath, workspacePath, relativeTo);
      if (!resolved) continue;
      if (requireRelativeCheck && !isPlausibleRelativeProjectFile(resolved)) continue;
      candidates.push({ start, end: start + raw.length, raw, path: resolved, line: extractFileLine(raw) });
    }
  };

  // 1) file:// 절대 URL
  collect(FILE_URL_TOKEN, false);

  // 2) 프로젝트·작업공간 루트로 시작하는 절대 경로 (한국어 조사 등이 뒤에 바로 붙어도 확장자에서 끊는다)
  for (const root of roots) {
    const escapedRoot = escapeRegex(root).replaceAll("/", "[/\\\\]");
    const absPattern = new RegExp(
      `(?:${escapedRoot}[/\\\\][^\\s"'<>()\\[\\]{}|,;]*\\.${KNOWN_FILE_EXT_PATTERN}(?::\\d+(?:[-:,]\\d+)*|#L\\d+(?:-L?\\d+)?)?${FILE_END_BOUNDARY}|${escapedRoot}[/\\\\][A-Za-z0-9._/@:%+-]*[A-Za-z0-9._%+-](?::\\d+(?:[-:,]\\d+)*|#L\\d+(?:-L?\\d+)?)?${FILE_END_BOUNDARY})`,
      WINDOWS_DRIVE_PATH.test(root) ? "gi" : "g",
    );
    collect(absPattern, false);
  }

  // 3) 슬래시와 알려진 확장자를 갖춘 상대 파일 경로
  collect(RELATIVE_PATH_TOKEN, true);

  candidates.sort((left, right) => left.start - right.start || right.end - left.end);
  const nonOverlapping: PlainTextFileMatch[] = [];
  let cursor = 0;
  for (const item of candidates) {
    if (item.start < cursor) continue;
    nonOverlapping.push(item);
    cursor = item.end;
  }
  return nonOverlapping;
}

// 프로젝트 상대 파일 경로를 현재 채팅 작업공간의 inline 콘텐츠 API URL로 만든다.
export function projectFileContentUrl(projectId: number, filePath: string, chatId?: number | null): string {
  const encodedPath = filePath.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  return resolveApiUrl(`/projects/${projectId}/files/content/${encodedPath}${chatId ? `?chatId=${chatId}` : ""}`);
}

// 브라우저는 한 화면에서 주소가 같은 이미지를 다시 받지 않으므로, 내용이 달라질 수 있을 때마다 주소를 바꾼다.
export function versionedUrl(url: string, version?: string | null): string {
  return version ? `${url}${url.includes("?") ? "&" : "?"}v=${encodeURIComponent(version)}` : url;
}

// 다운로드 주소 끝에 붙일 실제 파일 이름을 만든다. 안드로이드 앱은 헤더의 한글 이름을 못 읽으면 주소 끝을 이름으로 쓴다(#103).
export function downloadNameSegment(filePath: string): string {
  const name = filePath.replaceAll("\\", "/").split("/").pop();
  return name ? `/${encodeURIComponent(name)}` : "";
}

// 프로젝트 상대 파일을 현재 채팅 작업공간에서 내려받는 attachment URL로 만든다.
export function projectFileDownloadUrl(projectId: number, filePath: string, chatId?: number | null): string {
  return resolveApiUrl(`/projects/${projectId}/files/download${downloadNameSegment(filePath)}?path=${encodeURIComponent(filePath)}${chatId ? `&chatId=${chatId}` : ""}`);
}

export interface SessionArtifactContext {
  projectPath?: string;
  workspacePath?: string;
  historyFile?: string | null;
  provider?: string;
  providerSessionId?: string | null;
}

const SENSITIVE_ARTIFACT_NAMES = new Set([
  "google-services.json",
  "credentials.json",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
]);
const SENSITIVE_ARTIFACT_EXTENSIONS = /\.(?:key|pem|p12|pfx|jks|keystore)$/i;
// 서버는 os.tmpdir() 화이트리스트로 최종 권한을 검증하고, 클라이언트는 POSIX·macOS·Windows·커스텀 TMPDIR
// 아래의 claude-<uid>/<slug>/<sessionId>/scratchpad 경로를 일관되게 인식한다.
const CLAUDE_SCRATCHPAD_PATH = /^(?:\/|[a-zA-Z]:\/).+\/claude-\d+\/([^/]+)\/([A-Za-z0-9_-]{8,128})\/scratchpad\/(.+)$/i;
// 새 Claude Code의 임시 폴더. 경로에 세션 ID가 없어 어느 채팅 것인지는 서버에 확인해야 한다(#131).
const CLAUDE_NUMBERED_SCRATCHPAD_PATH = /^(?:\/|[a-zA-Z]:\/).+\/claude-\d+\/s\/\d+\/scratchpad\/(.+)$/i;
const ANTIGRAVITY_BRAIN_PATH = /^(?:\/|[a-zA-Z]:\/).+\/\.gemini\/antigravity(?:-cli)?\/brain\/([A-Za-z0-9_-]{8,128})\/(.+)$/i;
const CLAUDE_SCRATCHPAD_TOKEN = new RegExp(
  `(?:(?:(?:/|[a-zA-Z]:[/\\\\])[^\\s"'<>()\\[\\]{}|,;]*[/\\\\]claude-\\d+[/\\\\][^\\s"'<>()\\[\\]{}|,;]*\\.${KNOWN_FILE_EXT_PATTERN}(?::\\d+(?:[-:,]\\d+)*|#L\\d+(?:-L?\\d+)?)?${FILE_END_BOUNDARY})|(?:(?:/|[a-zA-Z]:[/\\\\])[A-Za-z0-9._/@:%+\\\\-]*[/\\\\]claude-\\d+[/\\\\][A-Za-z0-9._/@:%+\\\\-]*[A-Za-z0-9._%+-](?::\\d+(?:[-:,]\\d+)*|#L\\d+(?:-L?\\d+)?)?${FILE_END_BOUNDARY}))`,
  "gi",
);
const ANTIGRAVITY_BRAIN_TOKEN = new RegExp(
  `(?:(?:(?:/|[a-zA-Z]:[/\\\\])[^\\s"'<>()\\[\\]{}|,;]*\\.gemini[/\\\\]antigravity(?:-cli)?[/\\\\]brain[/\\\\][^\\s"'<>()\\[\\]{}|,;]*\\.${KNOWN_FILE_EXT_PATTERN}(?::\\d+(?:[-:,]\\d+)*|#L\\d+(?:-L?\\d+)?)?${FILE_END_BOUNDARY})|(?:(?:/|[a-zA-Z]:[/\\\\])[A-Za-z0-9._/@:%+\\\\-]*\\.gemini[/\\\\]antigravity(?:-cli)?[/\\\\]brain[/\\\\][A-Za-z0-9._/@:%+\\\\-]*[A-Za-z0-9._%+-](?::\\d+(?:[-:,]\\d+)*|#L\\d+(?:-L?\\d+)?)?${FILE_END_BOUNDARY}))`,
  "gi",
);

// Claude Code가 프로젝트별 임시 scratchpad 폴더 이름으로 쓰는 슬러그 규칙.
export function claudeProjectSlug(dirPath: string): string {
  return dirPath.replaceAll("\\", "/").replace(/\/+$/, "").replace(/[^a-zA-Z0-9-]/g, "-");
}

// Claude JSONL history_file(.../projects/<slug>/<id>.jsonl)에서 실제 작업 디렉터리 슬러그를 추출한다.
function claudeSlugFromHistoryFile(historyFile: string | null | undefined): string | null {
  if (!historyFile) return null;
  const parts = historyFile.replaceAll("\\", "/").split("/").filter(Boolean);
  if (parts.length < 3) return null;
  if (parts[parts.length - 3].toLowerCase() !== "projects") return null;
  const slug = parts[parts.length - 2];
  return slug && slug !== "." && slug !== ".." ? slug : null;
}

// 허용된 세션 산출물 루트 안의 하위 경로가 숨김·상위·자격증명 경로가 아닌지 검사한다.
function hasSafeArtifactSubpath(subpath: string): boolean {
  const segments = subpath.split("/").filter(Boolean);
  if (!segments.length) return false;
  for (const segment of segments) {
    if (segment === "." || segment === ".." || segment.startsWith(".")) return false;
    if (SENSITIVE_ARTIFACT_NAMES.has(segment.toLowerCase())) return false;
  }
  return !SENSITIVE_ARTIFACT_EXTENSIONS.test(segments[segments.length - 1]);
}

// 이 채팅의 산출물인지 서버에 확인한 뒤에만 링크로 만들어야 하는 경로인지 판정한다.
export function needsArtifactCheck(artifactPath: string): boolean {
  return CLAUDE_NUMBERED_SCRATCHPAD_PATH.test(artifactPath);
}

// 링크·경로가 현재 채팅의 허용된 외부 세션 산출물(Claude scratchpad·Antigravity brain)이면 절대 경로를 반환한다.
export function sessionArtifactPathFromHref(href: string | undefined, context: SessionArtifactContext): string | null {
  if (!href || !context.providerSessionId || href.startsWith("#")) return null;
  if (NON_FILE_SCHEME.test(href) && !/^file:\/\//i.test(href) && !WINDOWS_DRIVE_PATH.test(href)) return null;
  const linkedPath = cleanLinkedPath(href);
  if (!linkedPath || (!linkedPath.startsWith("/") && !WINDOWS_DRIVE_PATH.test(linkedPath))) return null;
  if (linkedPath.split("/").includes("..")) return null;

  if (!context.provider || context.provider === "claude") {
    const numberedMatch = linkedPath.match(CLAUDE_NUMBERED_SCRATCHPAD_PATH);
    if (numberedMatch) return hasSafeArtifactSubpath(numberedMatch[1]) ? linkedPath : null;
    const claudeMatch = linkedPath.match(CLAUDE_SCRATCHPAD_PATH);
    if (claudeMatch) {
      const [, slug, sessionId, subpath] = claudeMatch;
      if (sessionId !== context.providerSessionId) return null;
      const expectedSlugs = new Set(
        [context.projectPath, context.workspacePath].filter((item): item is string => Boolean(item)).map(claudeProjectSlug),
      );
      const historySlug = claudeSlugFromHistoryFile(context.historyFile);
      if (historySlug) expectedSlugs.add(historySlug);
      if (!expectedSlugs.has(slug)) return null;
      return hasSafeArtifactSubpath(subpath) ? linkedPath : null;
    }
  }

  if (!context.provider || context.provider === "antigravity") {
    const agyMatch = linkedPath.match(ANTIGRAVITY_BRAIN_PATH);
    if (agyMatch) {
      const [, sessionId, subpath] = agyMatch;
      if (sessionId !== context.providerSessionId) return null;
      return hasSafeArtifactSubpath(subpath) ? linkedPath : null;
    }
  }

  return null;
}

// 인라인 코드가 현재 채팅의 허용된 세션 산출물 경로이면 정규화된 절대 경로를 반환한다.
export function sessionArtifactFromInlineCode(codeText: string, context: SessionArtifactContext): string | null {
  if (!context.providerSessionId) return null;
  const trimmed = codeText.trim();
  if (!trimmed || trimmed.length > 500 || INLINE_CODE_FORBIDDEN.test(trimmed)) return null;
  return sessionArtifactPathFromHref(trimmed, context);
}

export interface PlainTextArtifactMatch {
  start: number;
  end: number;
  raw: string;
  artifactPath: string;
}

// 평문에서 현재 채팅의 허용된 세션 산출물 경로(Claude scratchpad·Antigravity brain·file://)를 추출한다.
export function findPlainTextSessionArtifacts(text: string, context: SessionArtifactContext): PlainTextArtifactMatch[] {
  if (!text || !context.providerSessionId) return [];
  const candidates: PlainTextArtifactMatch[] = [];
  const collect = (regex: RegExp): void => {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const start = match.index;
      if (!isValidLeadingBoundary(text, start)) continue;
      const raw = trimTrailingPunctuation(match[0]);
      if (!raw) continue;
      const artifactPath = sessionArtifactPathFromHref(raw, context);
      if (!artifactPath) continue;
      candidates.push({ start, end: start + raw.length, raw, artifactPath });
    }
  };
  collect(FILE_URL_TOKEN);
  if (!context.provider || context.provider === "claude") collect(CLAUDE_SCRATCHPAD_TOKEN);
  if (!context.provider || context.provider === "antigravity") collect(ANTIGRAVITY_BRAIN_TOKEN);

  candidates.sort((left, right) => left.start - right.start || right.end - left.end);
  const nonOverlapping: PlainTextArtifactMatch[] = [];
  let cursor = 0;
  for (const item of candidates) {
    if (item.start < cursor) continue;
    nonOverlapping.push(item);
    cursor = item.end;
  }
  return nonOverlapping;
}

// 허용된 세션 전용 외부 산출물을 읽기 전용으로 불러오거나 내려받는 API URL을 만든다.
export function sessionArtifactUrl(projectId: number, chatId: number, artifactPath: string, download = false): string {
  return resolveApiUrl(`/projects/${projectId}/chats/${chatId}/artifacts/content${download ? downloadNameSegment(artifactPath) : ""}?path=${encodeURIComponent(artifactPath)}${download ? "&download=1" : ""}`);
}
