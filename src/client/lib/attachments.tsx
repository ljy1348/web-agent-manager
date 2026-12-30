import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, Copy } from "lucide-react";
import { resolveApiUrl } from "../api";
import {
  cleanLinkedPath,
  bareFileNameFromInlineCode,
  downloadNameSegment,
  extractFileLine,
  findPlainTextProjectFiles,
  findPlainTextSessionArtifacts,
  isDirectDownloadFile,
  needsArtifactCheck,
  projectFileContentUrl,
  projectFileDownloadUrl,
  projectFileFromInlineCode,
  resolveMessageProjectFile,
  sessionArtifactFromInlineCode,
  sessionArtifactPathFromHref,
  sessionArtifactUrl,
  versionedUrl,
  type SessionArtifactContext,
} from "./file-links";
import { useFileReference } from "./file-reference-store";
import { copyText } from "./clipboard";
import { attachmentName } from "./draft-attachments";
import { FileChoiceDialog } from "../components/FileChoiceDialog";
import { openImageLightbox } from "../components/ImageLightbox";
import { t } from "./i18n";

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
// 이 글을 가리키는 값(메시지 번호나 파일을 고친 시각). AI가 같은 경로에 이미지를 다시 만들어도 새 답변은 새 이미지를 받게 한다(#317).
const ImageVersionContext = createContext<string | undefined>(undefined);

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
  // 저장할 때 붙은 `시각_난수_` 접두어는 내려받을 이름에서 뺀다(#103).
  const name = downloadNameSegment(path).replace(/^\/\d{13}_[0-9a-f]{8}_(?=.)/, "/");
  return resolveApiUrl(`/projects/${projectId}/attachments/content${name}?path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`);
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
      : `[${t("첨부: {name}", { name: attachmentName(attachedPath).replace(/[\\`*_[\]<>]/g, "\\$&") })}](${attachmentUrl(projectId, attachedPath, true)})`;
    const projectFile = resolveMessageProjectFile(attachedPath, projectPath, workspacePath, relativeTo);
    if (projectFile === null) return marker;
    const href = markdownFileHref(projectFile);
    return isImagePath(projectFile) ? `![${attachedPath}](${href})` : `[${t("첨부: {name}", { name: attachedPath })}](${href})`;
  });
}

// AI 응답을 마크다운으로 렌더링한다(GFM: 표·취소선·작업 목록 포함). 이미지 썸네일은 고정 크기
// 박스로 그려 가상 스크롤 흔들림을 막고, 클릭 시 전역 ImageLightboxHost로 핀치 줌·더블탭 확대·
// 드래그 이동 전체화면 뷰어를 열어 채팅 폴링·리렌더에도 뷰어가 닫히지 않게 유지한다.
// 다른 서버의 그림인지 본다.
function externalHost(source: string): string | null {
  try {
    const url = new URL(source, "http://wam.invalid/");
    return !/^https?:$/.test(url.protocol) || url.host === "wam.invalid" || (typeof window !== "undefined" && url.origin === window.location.origin) ? null : url.host;
  } catch { return null; }
}

// 외부 그림을 바로 불러오면 주소에 넣은 자료가 누르지 않아도 그 서버로 나간다. 주소만 보여주고 누를 때 연다.
function ExternalImage({ src, host, alt }: { src: string; host: string; alt?: string }): React.ReactElement {
  const label = alt ? t("외부 이미지 열기: {name} ({host})", { name: alt, host }) : t("외부 이미지 열기 ({host})", { host });
  return useContext(InsideLinkContext) ? <span title={src}>{label}</span> : <a href={src} title={src} target="_blank" rel="noreferrer noopener">{label}</a>;
}

// 브라우저로 열 수 없는 이미지. 빈 상자 대신 이유와 파일 경로를 한 줄로 알린다(#305).
function UnavailableImage({ source, alt, outside }: { source: string; alt?: string; outside: boolean }): React.ReactElement {
  const filePath = cleanLinkedPath(source) || source;
  return <span className="attachment-unavailable">{outside ? t("프로젝트 밖의 파일이라 이미지를 열 수 없습니다") : t("여기서는 이미지를 열 수 없습니다")}{alt && alt !== filePath ? `: ${alt}` : ""}{filePath && <code>{filePath}</code>}</span>;
}

function AttachmentImage({ src, alt, downloadUrl, projectFile, onOpenProjectFile }: { src: string; alt?: string; downloadUrl?: string; projectFile?: string | null; onOpenProjectFile?: (path: string, line?: number) => void }): React.ReactElement {
  const insideLink = useContext(InsideLinkContext);
  // 이미지를 다시 만들어 주소가 바뀌면 새로 받아 본다.
  const [failed, setFailed] = useState<string | null>(null);
  if (failed === src) return <span className="attachment-thumb-box attachment-thumb-broken">{t("이미지를 불러올 수 없습니다")}{alt ? `: ${alt}` : ""}{projectFile && projectFile !== alt && <code>{projectFile}</code>}</span>;
  if (insideLink) return <span className="attachment-thumb-box"><img src={src} alt={alt} loading="lazy" onError={() => setFailed(src)} /></span>;
  return <button
    type="button"
    className="attachment-thumb-box attachment-thumb-link"
    onClick={() => openImageLightbox({
      src,
      alt,
      downloadUrl: downloadUrl ?? src,
      onOpenInFiles: onOpenProjectFile && projectFile ? () => onOpenProjectFile(projectFile) : undefined,
    })}
    title={t("이미지 크게 보기 (확대·축소)")}
  >
    <img src={src} alt={alt} loading="lazy" onError={() => setFailed(src)} />
  </button>;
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
      <button type="button" className={`code-copy-button${copied ? " copied" : ""}`} aria-label={copied ? t("복사됨") : t("코드 복사")} title={t("코드 복사")} onClick={copy}>
        {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}<span className="code-copy-label">{copied ? t("복사됨") : t("복사")}</span>
      </button>
    </div>
  </InsideCodeBlockContext.Provider>;
}

// URL이 현재 프로젝트의 첨부 전용 읽기 API인지 확인한다.
function isAttachmentUrl(src: string, projectId: number | undefined): boolean {
  if (!projectId) return false;
  const route = `/projects/${projectId}/attachments/content`;
  return [resolveApiUrl(route), `/api${route}`].some((prefix) => src.startsWith(`${prefix}/`) || src.startsWith(`${prefix}?`));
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

// 본문에 넣은 프로젝트 이미지를 그린다. 적힌 위치에 없고 이름이 같은 파일이 하나면 그 파일을 보여준다(#131).
function ProjectImage({ projectFile: written, alt, projectId, chatId, onOpenProjectFile }: { projectFile: string; alt?: string; projectId: number; chatId?: number | null; onOpenProjectFile?: (path: string, line?: number) => void }): React.ReactElement {
  const { matches } = useFileReference(projectId, chatId, written);
  const projectFile = matches?.length === 1 ? matches[0] : written;
  return <AttachmentImage
    key={projectFile}
    src={versionedUrl(projectFileContentUrl(projectId, projectFile, chatId), useContext(ImageVersionContext))}
    alt={alt}
    downloadUrl={projectFileDownloadUrl(projectId, projectFile, chatId)}
    projectFile={projectFile}
    onOpenProjectFile={onOpenProjectFile}
  />;
}

// 본문에 넣은 세션 산출물 이미지를 그린다.
function SessionArtifactImage({ artifactPath, alt, projectId, chatId }: { artifactPath: string; alt?: string; projectId: number; chatId: number }): React.ReactElement {
  const src = versionedUrl(sessionArtifactUrl(projectId, chatId, artifactPath, false), useContext(ImageVersionContext));
  return <AttachmentImage src={src} alt={alt} downloadUrl={sessionArtifactUrl(projectId, chatId, artifactPath, true)} />;
}

// 폴더 없이 이름만 적힌 파일을 서버에서 확인된 경우에만 링크로 만든다. 여러 개면 누를 때 고르게 한다(#131).
function BareFileName({ name, line, projectId, chatId, onOpenProjectFile, children }: { name: string; line?: number; projectId: number; chatId?: number | null; onOpenProjectFile: (path: string, line?: number) => void; children: React.ReactElement }): React.ReactElement {
  const { matches } = useFileReference(projectId, chatId, name);
  const [choosing, setChoosing] = useState(false);
  if (!matches?.length) return children;
  // 이름만 적은 이미지는 확인 뒤 미리보기를 끼워 넣으면 읽던 글이 밀리므로 링크만 만든다.
  return <>
    <a href={projectFileDownloadUrl(projectId, matches[0], chatId)} className="project-file-link" title={matches.length === 1 ? matches[0] : t("{count}개 중에서 고르기", { count: matches.length })} onClick={(event) => {
      event.preventDefault();
      if (matches.length === 1) onOpenProjectFile(matches[0], line);
      else setChoosing(true);
    }}>{children}</a>
    {choosing && <FileChoiceDialog files={matches} onClose={() => setChoosing(false)} onSelect={(file) => onOpenProjectFile(file, line)} />}
  </>;
}

// 프로젝트 파일 링크와 바이너리·설치 파일용 즉시 다운로드 버튼, 이미지 인라인 미리보기를 렌더링한다.
// AI는 작업 중인 하위 폴더 기준으로 경로를 쓰기도 해서, 적힌 위치에 없으면 서버가 찾은 파일로 연결한다(#131).
function ProjectFileAnchor({ href, projectFile: written, line, projectId, chatId, onOpenProjectFile, hasNestedImage = false, children }: { href: string; projectFile: string; line?: number; projectId?: number; chatId?: number | null; onOpenProjectFile: (path: string, line?: number) => void; hasNestedImage?: boolean; children: React.ReactNode }): React.ReactElement {
  const { matches } = useFileReference(projectId, chatId, written);
  const [choosing, setChoosing] = useState(false);
  const projectFile = matches?.length === 1 ? matches[0] : written;
  const downloadUrl = projectId ? projectFileDownloadUrl(projectId, projectFile, chatId) : null;
  const safeHref = FILE_SCHEME.test(href) || projectFile !== written ? (downloadUrl ?? "#") : href;
  const anchor = <>
    <a href={safeHref} className="project-file-link" onClick={(event) => {
      event.preventDefault();
      if (matches && matches.length > 1) setChoosing(true);
      else onOpenProjectFile(projectFile, line);
    }}>
      <InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider>
    </a>
    {choosing && matches && <FileChoiceDialog files={matches} onClose={() => setChoosing(false)} onSelect={(file) => onOpenProjectFile(file, line)} />}
  </>;
  if (projectId && isImagePath(projectFile) && !hasNestedImage) {
    return <span className="project-file-ref project-file-ref-image">
      <span className="project-file-ref-row">
        {anchor}
        {downloadUrl && <a href={downloadUrl} className="project-file-download-link" title={t("파일 다운로드")} download>{t("다운로드")}</a>}
      </span>
      <ProjectImage projectFile={written} alt={fileBasename(projectFile)} projectId={projectId} chatId={chatId} onOpenProjectFile={onOpenProjectFile} />
    </span>;
  }
  if (downloadUrl && isDirectDownloadFile(projectFile)) {
    return <span className="project-file-ref">
      {anchor}
      <a href={downloadUrl} className="project-file-download-link" title={t("파일 다운로드")} download>{t("다운로드")}</a>
    </span>;
  }
  return anchor;
}

// 허용된 세션 전용 외부 산출물(Claude scratchpad·Antigravity brain)의 미리보기/다운로드 링크를 렌더링한다.
function SessionArtifactAnchor({ artifactPath, projectId, chatId, hasNestedImage = false, children }: { artifactPath: string; projectId: number; chatId: number; hasNestedImage?: boolean; children: React.ReactNode }): React.ReactElement {
  const unchecked = needsArtifactCheck(artifactPath);
  const { artifact } = useFileReference(projectId, chatId, unchecked ? artifactPath : null);
  // 다른 채팅의 임시 파일이거나 이미 지워진 파일이면 눌러도 열리지 않으므로 글자로만 둔다.
  if (unchecked && !artifact) return <InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider>;
  const inlineUrl = versionedUrl(sessionArtifactUrl(projectId, chatId, artifactPath, false), useContext(ImageVersionContext));
  const downloadUrl = sessionArtifactUrl(projectId, chatId, artifactPath, true);
  const image = isImagePath(artifactPath);
  const label = fileBasename(artifactPath);
  const openViewer = (event: React.MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    openImageLightbox({ src: inlineUrl, alt: label, downloadUrl });
  };
  if (image && !hasNestedImage) {
    return <span className="project-file-ref project-file-ref-image">
      <span className="project-file-ref-row">
        <a href={inlineUrl} className="project-file-link" title={t("이미지 크게 보기 (확대·축소)")} onClick={openViewer}>
          <InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider>
        </a>
        <a href={downloadUrl} className="project-file-download-link" title={t("산출물 다운로드")} download>{t("다운로드")}</a>
      </span>
      <AttachmentImage src={inlineUrl} alt={label} downloadUrl={downloadUrl} />
    </span>;
  }
  return <span className="project-file-ref">
    {image
      ? <a href={inlineUrl} className="project-file-link" title={t("이미지 크게 보기 (확대·축소)")} onClick={openViewer}>
        <InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider>
      </a>
      : <a href={downloadUrl} className="project-file-link" title={t("산출물 다운로드")} download>
        <InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider>
      </a>}
    <a href={downloadUrl} className="project-file-download-link" title={t("산출물 다운로드")} download>{t("다운로드")}</a>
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
    // Markdown 파일 미리보기의 이름은 그 문서 폴더 기준이라 프로젝트 전체에서 찾지 않는다.
    const bare = text && projectId && onOpenProjectFile && !linkBasePath ? bareFileNameFromInlineCode(text) : null;
    if (bare && projectId && onOpenProjectFile) {
      return <BareFileName name={bare.name} line={bare.line} projectId={projectId} chatId={chatId} onOpenProjectFile={onOpenProjectFile}><code className={className}>{children}</code></BareFileName>;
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

// 한국어 범위 표기("10~20분, 30~40분")가 취소선(<del>)으로 오인되지 않도록 단일 물결(~)은 끄고
// 정식 GFM 이중 물결(~~취소선~~)만 취소선으로 렌더링한다.
const REMARK_GFM_NO_SINGLE_TILDE: [typeof remarkGfm, { singleTilde: false }] = [remarkGfm, { singleTilde: false }];

// Markdown 링크·인라인 코드·평문 중 현재 프로젝트 파일은 파일 탭으로, 허용된 세션 산출물은 전용 읽기 API로 연결한다.
export function MessageBody({ content, projectId, projectPath, workspacePath, chatId, provider, providerSessionId, historyFile, linkBasePath = "", imageVersion, onOpenProjectFile, onOpenChat }: { content: string; imageVersion?: string; projectId?: number; projectPath?: string; workspacePath?: string; chatId?: number | null; provider?: string; providerSessionId?: string | null; historyFile?: string | null; linkBasePath?: string; onOpenProjectFile?: (path: string, line?: number) => void; onOpenChat?: (chatId: number) => void }): React.ReactElement {
  const hasOpenProjectFile = Boolean(onOpenProjectFile);
  const artifactContext = useMemo<SessionArtifactContext>(
    () => ({ projectPath, workspacePath, historyFile, provider, providerSessionId }),
    [projectPath, workspacePath, historyFile, provider, providerSessionId],
  );
  const hasArtifactAccess = Boolean(projectId && chatId && providerSessionId);
  const remarkPlugins = useMemo(
    () => ((hasOpenProjectFile && (projectPath || workspacePath)) || hasArtifactAccess
      ? [REMARK_GFM_NO_SINGLE_TILDE, createPlainTextFileLinksPlugin(
        hasOpenProjectFile ? projectPath : undefined,
        hasOpenProjectFile ? workspacePath : undefined,
        linkBasePath,
        hasArtifactAccess ? artifactContext : undefined,
      )]
      : [REMARK_GFM_NO_SINGLE_TILDE]),
    [hasOpenProjectFile, hasArtifactAccess, projectPath, workspacePath, linkBasePath, artifactContext],
  );

  // react-markdown의 defaultUrlTransform은 XSS 방지를 위해 file://·chat: 등 비표준 스킴을 빈 문자열로
  // 지운다. chat: 멘션과 현재 프로젝트·작업공간 내부 또는 허용된 세션 산출물을 가리키는 file:// 링크만
  // 예외로 통과시키고, 그 외 file:// 및 위험 스킴은 기본 정책으로 차단한다.
  function urlTransform(url: string, key: string): string {
    if (CHAT_LINK.test(url)) return url;
    // 마크다운은 윈도우 경로의 \를 %5C로 바꾸므로 /로 맞춘다.
    const drive = /^[a-z]:(?:[\\/]|%5C)/i.test(url);
    const value = drive ? url.replace(/%5C|\\/gi, "/") : url;
    if (drive || FILE_SCHEME.test(value)) {
      // 그림은 주소로 쓰지 않고, 열 수 없으면 경로를 글자로만 보여준다(#305).
      if (key === "src") return value;
      if (resolveMessageProjectFile(value, projectPath, workspacePath, linkBasePath) !== null) return value;
      if (hasArtifactAccess && sessionArtifactPathFromHref(value, artifactContext) !== null) return value;
    }
    return defaultUrlTransform(value);
  }

  // 부품을 렌더링마다 새로 만들면 React가 다른 부품으로 보고 그림·링크·코드 상자를 통째로 갈아 끼운다.
  // 그림을 다시 요청하며 깜빡이므로 한 번만 만들고, 자주 바뀌는 콜백은 ref로 부른다(#244).
  const handlers = useRef({ onOpenProjectFile, onOpenChat });
  handlers.current = { onOpenProjectFile, onOpenChat };
  const hasOpenChat = Boolean(onOpenChat);
  const components = useMemo<Components>(() => {
    const openProjectFile = hasOpenProjectFile ? (path: string, line?: number): void => handlers.current.onOpenProjectFile?.(path, line) : undefined;
    return {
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
          onOpenProjectFile={openProjectFile}
        >
          {children}
        </InlineCodeOrFileLink>
      ),
      img: ({ src, alt }) => {
        const source = String(src ?? "");
        const projectFile = isAttachmentUrl(source, projectId) ? null : resolveMessageProjectFile(source, projectPath, workspacePath, linkBasePath);
        if (projectFile !== null && projectId) {
          return <ProjectImage projectFile={projectFile} alt={alt} projectId={projectId} chatId={chatId} onOpenProjectFile={openProjectFile} />;
        }
        const artifactPath = hasArtifactAccess && !isAttachmentUrl(source, projectId) ? sessionArtifactPathFromHref(source, artifactContext) : null;
        if (artifactPath && projectId && chatId) {
          return <SessionArtifactImage artifactPath={artifactPath} alt={alt} projectId={projectId} chatId={chatId} />;
        }
        const host = externalHost(source);
        if (host) return <ExternalImage src={source} host={host} alt={alt} />;
        const attachmentDownload = isAttachmentUrl(source, projectId)
          ? (source.includes("download=1") ? source : `${source}${source.includes("?") ? "&" : "?"}download=1`)
          : undefined;
        // 남은 것은 컴퓨터 안의 경로다. 그대로 요청하면 WAM 주소로 잘못 찾아가 이유 없이 실패한다(#305).
        if (!isAttachmentUrl(source, projectId) && !/^(?:\/api\/|https?:)/i.test(source)) return <UnavailableImage source={source} alt={alt} outside={Boolean(projectPath || workspacePath)} />;
        return <AttachmentImage src={source} alt={alt} downloadUrl={attachmentDownload} projectFile={null} onOpenProjectFile={openProjectFile} />;
      },
      a: ({ node, href, children }) => {
        const chatMatch = href ? href.match(CHAT_LINK) : null;
        if (chatMatch && hasOpenChat) {
          const targetChatId = Number(chatMatch[1]);
          return <a href={href} className="project-file-link" onClick={(event) => { event.preventDefault(); handlers.current.onOpenChat?.(targetChatId); }}><InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider></a>;
        }
        const nestedImage = hasHastImageChild(node as HastLikeNode | undefined);
        const projectFile = href && isAttachmentUrl(href, projectId) ? null : resolveMessageProjectFile(href, projectPath, workspacePath, linkBasePath);
        if (projectFile !== null && openProjectFile) {
          return <ProjectFileAnchor
            href={href ?? "#"}
            projectFile={projectFile}
            line={extractFileLine(href)}
            projectId={projectId}
            chatId={chatId}
            onOpenProjectFile={openProjectFile}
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
        // 프로젝트 밖의 로컬 경로는 브라우저가 WAM 주소로 잘못 해석해 엉뚱한 화면을 열므로 링크로 만들지 않는다(#131).
        if (!href || FILE_SCHEME.test(href) || /^(?:\/(?!api\/)|~\/)/.test(href)) return <span>{children}</span>;
        return <a href={href} target="_blank" rel="noreferrer"><InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider></a>;
      },
    };
  }, [projectId, projectPath, workspacePath, chatId, linkBasePath, artifactContext, hasArtifactAccess, hasOpenProjectFile, hasOpenChat]);

  return <ImageVersionContext.Provider value={imageVersion}><div className="message-body markdown-body">
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      urlTransform={urlTransform}
      components={components}
    >
      {substituteAttachments(content, projectId, projectPath, workspacePath, linkBasePath)}
    </ReactMarkdown>
  </div></ImageVersionContext.Provider>;
}
