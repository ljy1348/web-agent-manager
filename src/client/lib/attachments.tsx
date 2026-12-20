import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, Copy } from "lucide-react";
import { resolveApiUrl } from "../api";
import {
  extractFileLine,
  findPlainTextProjectFiles,
  findPlainTextSessionArtifacts,
  isDirectDownloadFile,
  projectFileContentUrl,
  projectFileDownloadUrl,
  projectFileFromInlineCode,
  resolveMessageProjectFile,
  sessionArtifactFromInlineCode,
  sessionArtifactPathFromHref,
  sessionArtifactUrl,
  type SessionArtifactContext,
} from "./file-links";
import { copyText } from "./clipboard";
import { ImageLightbox } from "../components/ImageLightbox";

// 업로드 첨부 참조 표시("[첨부: 경로]")와 이미지 확장자 판정에 쓰는 공통 규칙.
const ATTACHMENT_MARKER = /\[첨부: ([^\]]+)\]/g;
const STORED_ATTACHMENT_PATH = /^\.(?:web-agent-manager|myagent)-uploads\/[1-9]\d*\/[^/]+$/;
const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp|bmp)$/i;
// 채팅 입력창의 "#채팅" 멘션이 삽입하는 pseudo-scheme 링크(chat:번호). 프로젝트가 달라도 그 채팅으로 바로 이동시킨다.
const CHAT_LINK = /^chat:(\d+)$/;
const FILE_SCHEME = /^file:\/\//i;
// 코드 블록(<pre>)과 기존 <a> 안에서는 인라인 코드 자동 파일 링크를 중첩 생성하지 않는다.
const InsideCodeBlockContext = createContext(false);
const InsideLinkContext = createContext(false);

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdastNode[];
}

const SKIP_AUTOLINK_NODES = new Set([
  "link", "linkReference", "image", "imageReference", "code", "inlineCode", "html", "definition",
]);

// 첨부 경로가 브라우저가 바로 그릴 수 있는 이미지 형식인지 확인한다.
export function isImagePath(path: string): boolean {
  return IMAGE_EXTENSION.test(path);
}

// 채팅·프로젝트 소속을 검증하는 첨부 전용 API URL을 만든다.
export function attachmentUrl(projectId: number, path: string, download = false): string {
  return resolveApiUrl(`/projects/${projectId}/attachments/content?path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`);
}

// 마크다운 링크 목적지에서 공백·괄호 등이 문법으로 오인되지 않도록 경로 세그먼트를 인코딩한다.
function markdownFileHref(filePath: string): string {
  return filePath.split("/").map(encodeURIComponent).join("/");
}

// 평문 자동 링크가 linkBasePath에 의해 이중 접두되지 않도록 프로젝트 루트 기준 file:// 내부 URL을 만든다.
function internalProjectFileHref(rootPath: string, relativePath: string, line?: number): string {
  const normalizedRoot = rootPath.replaceAll("\\", "/").replace(/\/+$/, "");
  const encodedRoot = normalizedRoot.split("/").map((segment, index) => (index === 0 && /^[a-zA-Z]:$/.test(segment) ? segment : encodeURIComponent(segment))).join("/");
  const leadingSlash = encodedRoot.startsWith("/") ? "" : "/";
  const suffix = line ? `#L${line}` : "";
  return `file://${leadingSlash}${encodedRoot}/${markdownFileHref(relativePath)}${suffix}`;
}

// 절대 경로를 file:// 내부 링크 URL로 안전하게 인코딩한다.
function absolutePathToFileHref(absolutePath: string): string {
  const normalized = absolutePath.replaceAll("\\", "/");
  const encoded = normalized.split("/").map((segment, index) => (index === 0 && /^[a-zA-Z]:$/.test(segment) ? segment : encodeURIComponent(segment))).join("/");
  const leadingSlash = encoded.startsWith("/") ? "" : "/";
  return `file://${leadingSlash}${encoded}`;
}

// 코드 블록·인라인 코드·기존 링크 밖의 평문에서 현재 프로젝트 파일 및 허용된 세션 산출물 경로를 링크 노드로 변환한다.
function createPlainTextFileLinksPlugin(projectPath?: string, workspacePath?: string, linkBasePath = "", artifactContext?: SessionArtifactContext) {
  const anchorRoot = workspacePath || projectPath || "";
  return () => (tree: MdastNode): void => {
    if (!anchorRoot && !artifactContext?.providerSessionId) return;
    const visit = (node: MdastNode): void => {
      if (!node.children || SKIP_AUTOLINK_NODES.has(node.type)) return;
      const nextChildren: MdastNode[] = [];
      let changed = false;
      for (const child of node.children) {
        if (child.type === "text" && typeof child.value === "string") {
          const combined: Array<{ start: number; end: number; raw: string; url: string }> = [];
          if (anchorRoot) {
            for (const match of findPlainTextProjectFiles(child.value, projectPath, workspacePath, linkBasePath)) {
              combined.push({
                start: match.start,
                end: match.end,
                raw: match.raw,
                url: internalProjectFileHref(anchorRoot, match.path, match.line),
              });
            }
          }
          if (artifactContext?.providerSessionId) {
            for (const match of findPlainTextSessionArtifacts(child.value, artifactContext)) {
              combined.push({
                start: match.start,
                end: match.end,
                raw: match.raw,
                url: absolutePathToFileHref(match.artifactPath),
              });
            }
          }
          combined.sort((left, right) => left.start - right.start || right.end - left.end);
          const merged: typeof combined = [];
          let spanCursor = 0;
          for (const item of combined) {
            if (item.start < spanCursor) continue;
            merged.push(item);
            spanCursor = item.end;
          }
          if (merged.length > 0) {
            changed = true;
            let cursor = 0;
            for (const match of merged) {
              if (match.start > cursor) {
                nextChildren.push({ type: "text", value: child.value.slice(cursor, match.start) });
              }
              nextChildren.push({
                type: "link",
                url: match.url,
                children: [{ type: "text", value: match.raw }],
              });
              cursor = match.end;
            }
            if (cursor < child.value.length) {
              nextChildren.push({ type: "text", value: child.value.slice(cursor) });
            }
            continue;
          }
        } else {
          visit(child);
        }
        nextChildren.push(child);
      }
      if (changed) node.children = nextChildren;
    };
    visit(tree);
  };
}

// 메시지 본문의 "[첨부: 경로]"를 저장 첨부 API 또는 프로젝트 파일 미리보기로 변환한다.
function substituteAttachments(content: string, projectId?: number, projectPath?: string, workspacePath?: string, relativeTo = ""): string {
  if (!projectId) return content;
  return content.replace(ATTACHMENT_MARKER, (marker, attachedPath: string) => {
    if (STORED_ATTACHMENT_PATH.test(attachedPath)) return isImagePath(attachedPath)
      ? `![${attachedPath}](${attachmentUrl(projectId, attachedPath)})`
      : `[첨부: ${attachedPath}](${attachmentUrl(projectId, attachedPath, true)})`;
    const projectFile = resolveMessageProjectFile(attachedPath, projectPath, workspacePath, relativeTo);
    if (projectFile === null) return marker;
    const href = markdownFileHref(projectFile);
    return isImagePath(projectFile) ? `![${attachedPath}](${href})` : `[첨부: ${attachedPath}](${href})`;
  });
}

// AI 응답을 마크다운으로 렌더링한다(GFM: 표·취소선·작업 목록 포함). 이미지 썸네일은 고정 크기
// 박스로 그려 가상 스크롤 흔들림을 막고, 클릭 시 핀치 줌·더블탭 확대·드래그 이동을 지원하는
// 전체화면 ImageLightbox(포털 + 캔버스 전용 touch-action: none)로 연다.
function AttachmentImage({ src, alt, downloadUrl, projectFile, onOpenProjectFile }: { src: string; alt?: string; downloadUrl?: string; projectFile?: string | null; onOpenProjectFile?: (path: string, line?: number) => void }): React.ReactElement {
  const insideLink = useContext(InsideLinkContext);
  const [failed, setFailed] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  if (failed) return <span className="attachment-thumb-box attachment-thumb-broken">이미지를 불러올 수 없습니다{alt ? `: ${alt}` : ""}</span>;
  if (insideLink) return <span className="attachment-thumb-box"><img src={src} alt={alt} loading="lazy" onError={() => setFailed(true)} /></span>;
  return <>
    <button type="button" className="attachment-thumb-box attachment-thumb-link" onClick={() => setLightboxOpen(true)} title="이미지 크게 보기 (확대·축소)">
      <img src={src} alt={alt} loading="lazy" onError={() => setFailed(true)} />
    </button>
    {lightboxOpen && <ImageLightbox
      src={src}
      alt={alt}
      downloadUrl={downloadUrl ?? src}
      onOpenInFiles={onOpenProjectFile && projectFile ? () => onOpenProjectFile(projectFile) : undefined}
      onClose={() => setLightboxOpen(false)}
    />}
  </>;
}

// 응답 속 명령·코드를 드래그 없이 옮기도록 코드 블록 오른쪽 위에 복사 버튼을 둔다(#101). 모바일은
// hover가 없어 항상 보이게 하고, 렌더된 텍스트를 그대로 복사하되 코드 끝 줄바꿈은 뺀다.
function CopyableCodeBlock({ children }: { children?: React.ReactNode }): React.ReactElement {
  const preRef = useRef<HTMLPreElement>(null);
  const resetTimer = useRef<number | undefined>(undefined);
  const [copied, setCopied] = useState(false);
  useEffect(() => () => window.clearTimeout(resetTimer.current), []);
  function copy(): void {
    copyText((preRef.current?.textContent ?? "").replace(/\n$/, ""));
    setCopied(true);
    window.clearTimeout(resetTimer.current);
    resetTimer.current = window.setTimeout(() => setCopied(false), 1500);
  }
  return <InsideCodeBlockContext.Provider value={true}>
    <div className="code-block">
      <pre ref={preRef}>{children}</pre>
      <button type="button" className={`code-copy-button${copied ? " copied" : ""}`} aria-label={copied ? "복사됨" : "코드 복사"} title="코드 복사" onClick={copy}>
        {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}<span className="code-copy-label">{copied ? "복사됨" : "복사"}</span>
      </button>
    </div>
  </InsideCodeBlockContext.Provider>;
}

// URL이 현재 프로젝트의 첨부 전용 읽기 API인지 확인한다.
function isAttachmentUrl(src: string, projectId: number | undefined): boolean {
  if (!projectId) return false;
  return src.startsWith(resolveApiUrl(`/projects/${projectId}/attachments/content?`))
    || src.startsWith(`/api/projects/${projectId}/attachments/content?`);
}

// React children이 단순 텍스트로만 이뤄졌을 때 문자열을 추출한다.
function plainTextChildren(children: React.ReactNode): string | null {
  if (typeof children === "string") return children;
  if (Array.isArray(children) && children.every((item) => typeof item === "string")) return children.join("");
  return null;
}

interface HastLikeNode {
  type?: string;
  tagName?: string;
  children?: HastLikeNode[];
}

// 링크 자식에 이미 <img>가 포함돼 있는지 확인해 인라인 미리보기 중복 생성을 막는다.
function hasHastImageChild(node: HastLikeNode | undefined): boolean {
  if (!node?.children) return false;
  return node.children.some((child) => (child.type === "element" && child.tagName === "img") || hasHastImageChild(child));
}

// 파일 경로에서 표시용 파일명만 뽑는다.
function fileBasename(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1) || filePath;
}

// 프로젝트 파일 링크와 바이너리·설치 파일용 즉시 다운로드 버튼, 이미지 인라인 미리보기를 렌더링한다.
function ProjectFileAnchor({ href, projectFile, line, projectId, chatId, onOpenProjectFile, hasNestedImage = false, children }: { href: string; projectFile: string; line?: number; projectId?: number; chatId?: number | null; onOpenProjectFile: (path: string, line?: number) => void; hasNestedImage?: boolean; children: React.ReactNode }): React.ReactElement {
  const downloadUrl = projectId ? projectFileDownloadUrl(projectId, projectFile, chatId) : null;
  const safeHref = FILE_SCHEME.test(href) ? (downloadUrl ?? "#") : href;
  const anchor = <a href={safeHref} className="project-file-link" onClick={(event) => { event.preventDefault(); onOpenProjectFile(projectFile, line); }}>
    <InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider>
  </a>;
  if (projectId && isImagePath(projectFile) && !hasNestedImage) {
    return <span className="project-file-ref project-file-ref-image">
      <span className="project-file-ref-row">
        {anchor}
        {downloadUrl && <a href={downloadUrl} className="project-file-download-link" title="파일 다운로드" download>다운로드</a>}
      </span>
      <AttachmentImage
        src={projectFileContentUrl(projectId, projectFile, chatId)}
        alt={fileBasename(projectFile)}
        downloadUrl={downloadUrl ?? undefined}
        projectFile={projectFile}
        onOpenProjectFile={onOpenProjectFile}
      />
    </span>;
  }
  if (downloadUrl && isDirectDownloadFile(projectFile)) {
    return <span className="project-file-ref">
      {anchor}
      <a href={downloadUrl} className="project-file-download-link" title="파일 다운로드" download>다운로드</a>
    </span>;
  }
  return anchor;
}

// 허용된 세션 전용 외부 산출물(Claude scratchpad·Antigravity brain)의 미리보기/다운로드 링크를 렌더링한다.
function SessionArtifactAnchor({ artifactPath, projectId, chatId, hasNestedImage = false, children }: { artifactPath: string; projectId: number; chatId: number; hasNestedImage?: boolean; children: React.ReactNode }): React.ReactElement {
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const inlineUrl = sessionArtifactUrl(projectId, chatId, artifactPath, false);
  const downloadUrl = sessionArtifactUrl(projectId, chatId, artifactPath, true);
  const image = isImagePath(artifactPath);
  const label = fileBasename(artifactPath);
  if (image && !hasNestedImage) {
    return <span className="project-file-ref project-file-ref-image">
      <span className="project-file-ref-row">
        <a
          href={inlineUrl}
          className="project-file-link"
          title="이미지 크게 보기 (확대·축소)"
          onClick={(event) => { event.preventDefault(); setLightboxOpen(true); }}
        >
          <InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider>
        </a>
        <a href={downloadUrl} className="project-file-download-link" title="산출물 다운로드" download>다운로드</a>
      </span>
      <AttachmentImage src={inlineUrl} alt={label} downloadUrl={downloadUrl} />
      {lightboxOpen && <ImageLightbox src={inlineUrl} alt={label} downloadUrl={downloadUrl} onClose={() => setLightboxOpen(false)} />}
    </span>;
  }
  return <span className="project-file-ref">
    {image
      ? <>
        <a
          href={inlineUrl}
          className="project-file-link"
          title="이미지 크게 보기 (확대·축소)"
          onClick={(event) => { event.preventDefault(); setLightboxOpen(true); }}
        >
          <InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider>
        </a>
        {lightboxOpen && <ImageLightbox src={inlineUrl} alt={label} downloadUrl={downloadUrl} onClose={() => setLightboxOpen(false)} />}
      </>
      : <a href={downloadUrl} className="project-file-link" title="산출물 다운로드" download>
        <InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider>
      </a>}
    <a href={downloadUrl} className="project-file-download-link" title="산출물 다운로드" download>다운로드</a>
  </span>;
}

// 코드 블록 밖 인라인 코드가 현재 프로젝트 파일 또는 허용된 세션 산출물 경로이면 클릭 가능한 링크로 바꾼다.
function InlineCodeOrFileLink({ className, children, projectId, projectPath, workspacePath, chatId, linkBasePath, artifactContext, onOpenProjectFile }: { className?: string; children?: React.ReactNode; projectId?: number; projectPath?: string; workspacePath?: string; chatId?: number | null; linkBasePath: string; artifactContext: SessionArtifactContext; onOpenProjectFile?: (path: string, line?: number) => void }): React.ReactElement {
  const insideCodeBlock = useContext(InsideCodeBlockContext);
  const insideLink = useContext(InsideLinkContext);
  if (!insideCodeBlock && !insideLink) {
    const text = plainTextChildren(children);
    if (text && onOpenProjectFile) {
      const match = projectFileFromInlineCode(text, projectPath, workspacePath, linkBasePath);
      if (match) {
        return <ProjectFileAnchor
          href={projectId ? projectFileDownloadUrl(projectId, match.path, chatId) : "#"}
          projectFile={match.path}
          line={match.line}
          projectId={projectId}
          chatId={chatId}
          onOpenProjectFile={onOpenProjectFile}
        >
          <code className={className}>{children}</code>
        </ProjectFileAnchor>;
      }
    }
    if (text && projectId && chatId) {
      const artifactPath = sessionArtifactFromInlineCode(text, artifactContext);
      if (artifactPath) {
        return <SessionArtifactAnchor artifactPath={artifactPath} projectId={projectId} chatId={chatId}>
          <code className={className}>{children}</code>
        </SessionArtifactAnchor>;
      }
    }
  }
  return <code className={className}>{children}</code>;
}

// Markdown 링크·인라인 코드·평문 중 현재 프로젝트 파일은 파일 탭으로, 허용된 세션 산출물은 전용 읽기 API로 연결한다.
export function MessageBody({ content, projectId, projectPath, workspacePath, chatId, provider, providerSessionId, historyFile, linkBasePath = "", onOpenProjectFile, onOpenChat }: { content: string; projectId?: number; projectPath?: string; workspacePath?: string; chatId?: number | null; provider?: string; providerSessionId?: string | null; historyFile?: string | null; linkBasePath?: string; onOpenProjectFile?: (path: string, line?: number) => void; onOpenChat?: (chatId: number) => void }): React.ReactElement {
  const hasOpenProjectFile = Boolean(onOpenProjectFile);
  const artifactContext = useMemo<SessionArtifactContext>(
    () => ({ projectPath, workspacePath, historyFile, provider, providerSessionId }),
    [projectPath, workspacePath, historyFile, provider, providerSessionId],
  );
  const hasArtifactAccess = Boolean(projectId && chatId && providerSessionId);
  const remarkPlugins = useMemo(
    () => ((hasOpenProjectFile && (projectPath || workspacePath)) || hasArtifactAccess
      ? [remarkGfm, createPlainTextFileLinksPlugin(
        hasOpenProjectFile ? projectPath : undefined,
        hasOpenProjectFile ? workspacePath : undefined,
        linkBasePath,
        hasArtifactAccess ? artifactContext : undefined,
      )]
      : [remarkGfm]),
    [hasOpenProjectFile, hasArtifactAccess, projectPath, workspacePath, linkBasePath, artifactContext],
  );

  // react-markdown의 defaultUrlTransform은 XSS 방지를 위해 file://·chat: 등 비표준 스킴을 빈 문자열로
  // 지운다. chat: 멘션과 현재 프로젝트·작업공간 내부 또는 허용된 세션 산출물을 가리키는 file:// 링크만
  // 예외로 통과시키고, 그 외 file:// 및 위험 스킴은 기본 정책으로 차단한다.
  function urlTransform(value: string): string {
    if (CHAT_LINK.test(value)) return value;
    if (FILE_SCHEME.test(value)) {
      if (resolveMessageProjectFile(value, projectPath, workspacePath, linkBasePath) !== null) return value;
      if (hasArtifactAccess && sessionArtifactPathFromHref(value, artifactContext) !== null) return value;
    }
    return defaultUrlTransform(value);
  }

  return <div className="message-body markdown-body">
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      urlTransform={urlTransform}
      components={{
        pre: ({ children }) => <CopyableCodeBlock>{children}</CopyableCodeBlock>,
        code: ({ className, children }) => (
          <InlineCodeOrFileLink
            className={className}
            projectId={projectId}
            projectPath={projectPath}
            workspacePath={workspacePath}
            chatId={chatId}
            linkBasePath={linkBasePath}
            artifactContext={artifactContext}
            onOpenProjectFile={onOpenProjectFile}
          >
            {children}
          </InlineCodeOrFileLink>
        ),
        img: ({ src, alt }) => {
          const source = String(src ?? "");
          const projectFile = isAttachmentUrl(source, projectId) ? null : resolveMessageProjectFile(source, projectPath, workspacePath, linkBasePath);
          if (projectFile !== null && projectId) {
            return <AttachmentImage
              src={projectFileContentUrl(projectId, projectFile, chatId)}
              alt={alt}
              downloadUrl={projectFileDownloadUrl(projectId, projectFile, chatId)}
              projectFile={projectFile}
              onOpenProjectFile={onOpenProjectFile}
            />;
          }
          const artifactPath = hasArtifactAccess && !isAttachmentUrl(source, projectId) ? sessionArtifactPathFromHref(source, artifactContext) : null;
          if (artifactPath && projectId && chatId) {
            return <AttachmentImage
              src={sessionArtifactUrl(projectId, chatId, artifactPath, false)}
              alt={alt}
              downloadUrl={sessionArtifactUrl(projectId, chatId, artifactPath, true)}
            />;
          }
          const attachmentDownload = isAttachmentUrl(source, projectId)
            ? (source.includes("download=1") ? source : `${source}${source.includes("?") ? "&" : "?"}download=1`)
            : undefined;
          return <AttachmentImage src={source} alt={alt} downloadUrl={attachmentDownload} projectFile={null} onOpenProjectFile={onOpenProjectFile} />;
        },
        a: ({ node, href, children }) => {
          const chatMatch = href ? href.match(CHAT_LINK) : null;
          if (chatMatch && onOpenChat) {
            const targetChatId = Number(chatMatch[1]);
            return <a href={href} className="project-file-link" onClick={(event) => { event.preventDefault(); onOpenChat(targetChatId); }}><InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider></a>;
          }
          const nestedImage = hasHastImageChild(node as HastLikeNode | undefined);
          const projectFile = href && isAttachmentUrl(href, projectId) ? null : resolveMessageProjectFile(href, projectPath, workspacePath, linkBasePath);
          if (projectFile !== null && onOpenProjectFile) {
            return <ProjectFileAnchor
              href={href ?? "#"}
              projectFile={projectFile}
              line={extractFileLine(href)}
              projectId={projectId}
              chatId={chatId}
              onOpenProjectFile={onOpenProjectFile}
              hasNestedImage={nestedImage}
            >
              {children}
            </ProjectFileAnchor>;
          }
          const artifactPath = hasArtifactAccess && href && !isAttachmentUrl(href, projectId) ? sessionArtifactPathFromHref(href, artifactContext) : null;
          if (artifactPath && projectId && chatId) {
            return <SessionArtifactAnchor artifactPath={artifactPath} projectId={projectId} chatId={chatId} hasNestedImage={nestedImage}>
              {children}
            </SessionArtifactAnchor>;
          }
          if (!href || FILE_SCHEME.test(href)) return <span>{children}</span>;
          return <a href={href} target="_blank" rel="noreferrer"><InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider></a>;
        },
      }}
    >
      {substituteAttachments(content, projectId, projectPath, workspacePath, linkBasePath)}
    </ReactMarkdown>
  </div>;
}
