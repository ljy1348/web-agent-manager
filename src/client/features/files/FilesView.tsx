import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft, Copy, Download, File, FileArchive, FilePlus2, FileText, Film, FolderOpen, Image, Link2, Maximize2, Minimize2, Music, PanelTopOpen, Pencil, Plus, TextCursorInput, Trash2, Upload, X,
} from "lucide-react";
import { api, apiOn, ApiError, getActiveFederationNode } from "../../api";
import { ActionMenu } from "../../components/ActionMenu";
import { isImagePath, MessageBody } from "../../lib/attachments";
import { projectFileContentUrl, projectFileDownloadUrl, versionedUrl } from "../../lib/file-links";
import { openImageLightbox } from "../../components/ImageLightbox";
import { copyText } from "../../lib/clipboard";
import { useDialogHistory } from "../../lib/dialog-history";
import { bytes } from "../../lib/format";
import { enabledProviders } from "../../lib/providers";
import type { Json } from "../../types";
import { FileNameDialog } from "./FileNameDialog";
import "./files-panel.css";
import { formatDate, serverLabel, t } from "../../lib/i18n";

export interface FileTarget {
  projectId: number;
  path: string;
  line?: number | null;
  requestId: number;
}

export type LineLinkTarget = { chatId: number } | { provider: string; accountId?: number | null };

// 채팅 검색·새 채팅 만들기를 함께 보여주는 줄 단위 링크 팝오버. 목록은 열릴 때 한 번만 불러오고
// 이후 입력은 클라이언트에서 제목·번호·공급자로 걸러 보여준다(입력창의 "#채팅" 멘션과 같은 방식).
// 전체 프로젝트를 대상으로 하는 목록이라, 제목이 기본값("새 Claude 채팅" 등)으로 겹칠 수 있어
// 어느 프로젝트인지 구분할 수 있게 프로젝트 이름도 함께 보여준다.
function LineChatLinkMenu({ providers, projects, onSelect, onClose }: { providers: Json[]; projects: Json[]; onSelect: (target: LineLinkTarget) => void; onClose: () => void }): React.ReactElement {
  const [query, setQuery] = useState("");
  const [chats, setChats] = useState<Json[] | null>(null);
  useEffect(() => { void api("/chats").then((data) => setChats(data.chats || [])).catch(() => setChats([])); }, []);
  const results = useMemo(() => {
    if (!chats) return [];
    const needle = query.trim().toLowerCase();
    return chats
      .filter((item: Json) => !needle || String(item.id).includes(needle) || String(item.title || "").toLowerCase().includes(needle) || String(item.provider || "").toLowerCase().includes(needle))
      .slice(0, 20);
  }, [chats, query]);
  return <div className="line-chat-menu" role="dialog" aria-label={t("채팅에 연결")}>
    <div className="line-chat-menu-head">
      <input autoFocus placeholder={t("채팅 검색…")} value={query} onChange={(event) => setQuery(event.target.value)} />
      <button type="button" aria-label={t("닫기")} onClick={onClose}>×</button>
    </div>
    <div className="line-chat-menu-new">{enabledProviders(providers).map((provider: Json) => <button key={provider.id} type="button" onClick={() => onSelect({ provider: provider.id })}>{t("+ 새 {provider} 채팅", { provider: provider.label })}</button>)}</div>
    <div className="line-chat-menu-list">
      {chats === null && <div className="slash-empty">{t("불러오는 중…")}</div>}
      {chats !== null && !results.length && <div className="slash-empty">{t("일치하는 채팅이 없습니다.")}</div>}
      {results.map((item: Json) => <button key={item.id} type="button" className="line-chat-menu-item" onClick={() => onSelect({ chatId: item.id })}>
        <strong>{item.title || t("채팅 #{id}", { id: item.id })}</strong><small>#{item.id} · {item.provider} · {projects.find((project: Json) => project.id === item.project_id)?.name || ""}</small>
      </button>)}
    </div>
  </div>;
}

// 텍스트 미리보기를 줄 단위로 그려 특정 줄로 스크롤·강조하고, 줄마다 채팅 연결/생성 버튼을 붙인다.
function LineNumberedPreview({ content, truncated, targetLine, providers, projects, onLinkLine }: { content: string; truncated: boolean; targetLine?: number | null; providers: Json[]; projects: Json[]; onLinkLine: (line: number, target: LineLinkTarget) => void }): React.ReactElement {
  const lines = content.split("\n");
  const targetRef = useRef<HTMLDivElement>(null);
  const [openLine, setOpenLine] = useState<number | null>(null);
  useEffect(() => { if (targetLine) targetRef.current?.scrollIntoView({ block: "center" }); }, [targetLine, content]);
  return <div className="file-preview-lines">
    {lines.map((lineText, index) => {
      const lineNumber = index + 1;
      const isTarget = targetLine === lineNumber;
      return <div key={lineNumber} ref={isTarget ? targetRef : undefined} className={`file-preview-line${isTarget ? " target" : ""}`}>
        <span className="file-preview-line-number">{lineNumber}</span>
        <button type="button" className="file-preview-line-link" aria-label={t("{line}번째 줄을 채팅에 연결", { line: lineNumber })} onClick={() => setOpenLine((current) => current === lineNumber ? null : lineNumber)}><Link2 size={12} aria-hidden="true" /></button>
        <code className="file-preview-line-code">{lineText || " "}</code>
        {openLine === lineNumber && <LineChatLinkMenu providers={providers} projects={projects} onClose={() => setOpenLine(null)} onSelect={(target) => { onLinkLine(lineNumber, target); setOpenLine(null); }} />}
      </div>;
    })}
    {truncated && <p className="preview-truncated">{t("일부만 표시됨")}</p>}
  </div>;
}

const FILE_DATE_FORMAT: Intl.DateTimeFormatOptions = {
  year: "2-digit", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
};

// 현재 디렉터리와 파일명을 프로젝트 상대 경로로 합친다.
function joinPath(directory: string, name: string): string {
  return [directory, name].filter(Boolean).join("/");
}

// 파일 목록의 수정 시각을 짧고 일관된 현지 형식으로 표시한다.
function fileDate(value: unknown): string {
  if (typeof value !== "string") return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return formatDate(date, FILE_DATE_FORMAT);
}

// 파일 확장자에 맞는 목록 아이콘을 선택한다.
function FileIcon({ path }: { path: string }): React.ReactElement {
  if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(path)) return <Image aria-hidden="true" />;
  if (/\.(mp4|m4v|mov|webm|ogv)$/i.test(path)) return <Film aria-hidden="true" />;
  if (/\.(mp3|wav|ogg|oga|m4a|flac)$/i.test(path)) return <Music aria-hidden="true" />;
  if (/\.(zip|epub)$/i.test(path)) return <FileArchive aria-hidden="true" />;
  if (/\.(md|markdown|txt|html?|pdf)$/i.test(path)) return <FileText aria-hidden="true" />;
  return <File aria-hidden="true" />;
}

// 열어 둔 파일이 바뀌었는지 확인하는 간격
const FILE_CHECK_INTERVAL_MS = 4_000;
// 저장하지 않은 편집. 채팅이나 화면을 옮겨도 같은 파일을 다시 열면 이어서 고칠 수 있게 페이지가 열려 있는 동안 갖고 있는다(#301).
const keptDrafts = new Map<string, { content: string; base?: string; edit: number }>();
// 편집을 새로 시작할 때마다 붙이는 번호. 늦게 끝난 저장이 새로 시작한 편집을 건드리지 않게 구분한다(#308).
let lastEdit = 0;
// 파일 칸을 닫아도 쓰던 글은 남아 있으므로, 창을 닫거나 새로고침하려 하면 언제든 브라우저가 묻게 한다(#303).
if (typeof window !== "undefined") window.addEventListener("beforeunload", (event) => { if (keptDrafts.size) event.preventDefault(); });

// 서버가 텍스트로 판정했고 전체 내용을 받은 파일만 편집을 허용한다(잘린 내용으로 저장하면 뒷부분이 사라짐).
function isEditable(preview: Json | null): boolean {
  return !!preview?.previewable && !preview.truncated && (preview.kind === "text" || preview.kind === "markdown");
}

// 서버가 판정한 파일 종류에 맞는 미리보기 본문을 렌더링한다.
function PreviewContent({ preview, project, chatId, workspacePath, openProjectFile, targetLine, providers, projects, onLinkLine }: { preview: Json; project: Json; chatId?: number | null; workspacePath?: string; openProjectFile: (path: string, line?: number) => void; targetLine?: number | null; providers: Json[]; projects: Json[]; onLinkLine: (line: number, target: LineLinkTarget) => void }): React.ReactElement {
  // 파일이 바뀌면 주소도 달라져야 그림과 HTML이 새 내용으로 다시 그려진다.
  const url = versionedUrl(projectFileContentUrl(project.id, preview.path, chatId), preview.modifiedAt);
  const downloadUrl = projectFileDownloadUrl(project.id, preview.path, chatId);
  if (!preview.previewable) return <div className="file-preview-empty">
    <p className="muted">{serverLabel(preview.reason) || t("미리볼 수 없는 파일입니다.")}</p>
    {!preview.error && <a className="file-preview-download-btn" href={downloadUrl} download><Download size={14} aria-hidden="true" />{t("파일 다운로드")}</a>}
  </div>;
  if (preview.kind === "markdown") {
    const linkBasePath = preview.path.split("/").slice(0, -1).join("/");
    return <div className="file-preview-markdown"><MessageBody content={preview.content || ""} projectId={project.id} projectPath={project.path} workspacePath={workspacePath} chatId={chatId} linkBasePath={linkBasePath} imageVersion={preview.modifiedAt} onOpenProjectFile={openProjectFile} />{preview.truncated && <p className="preview-truncated">{t("일부만 표시됨")}</p>}</div>;
  }
  if (preview.kind === "html") return <iframe className="file-preview-frame" src={url} sandbox="" title={t("{path} HTML 미리보기", { path: preview.path })} />;
  if (preview.kind === "image") return <button type="button" className="file-preview-media-button" onClick={() => openImageLightbox({ src: url, alt: preview.path, downloadUrl })} title={t("이미지 크게 보기 (확대·축소)")}>
    <img className="file-preview-media" src={url} alt={preview.path} />
  </button>;
  if (preview.kind === "video") return <video className="file-preview-media" src={url} controls preload="metadata" />;
  if (preview.kind === "audio") return <audio className="file-preview-audio" src={url} controls preload="metadata" />;
  if (preview.kind === "pdf") return <iframe className="file-preview-frame" src={url} title={t("{path} PDF 미리보기", { path: preview.path })} />;
  if (preview.kind === "archive") return <div className="file-preview-empty">
    <p className="muted">{t("압축파일입니다.")}</p>
    <a className="file-preview-download-btn" href={downloadUrl} download><Download size={14} aria-hidden="true" />{t("파일 다운로드")}</a>
  </div>;
  return <LineNumberedPreview content={preview.content || ""} truncated={!!preview.truncated} targetLine={targetLine} providers={providers} projects={projects} onLinkLine={onLinkLine} />;
}

interface FilesViewProps {
  project: Json | null;
  chat?: Json | null;
  target?: FileTarget | null;
  onNavigate?: (path: string) => void;
  providers?: Json[];
  projects?: Json[];
  onLinkFileLine?: (path: string, line: number, target: LineLinkTarget) => void;
  // 파일 탭에서 채팅으로 돌아간다.
  onBackToChat?: () => void;
  // 채팅 옆 칸으로 쓸 때. 휴대폰처럼 좁으면 화면을 덮는다.
  panel?: { floating: boolean; onClose: () => void; onOpenInTab: (path: string) => void };
}

// 선택 프로젝트의 파일 목록과 탐색·업로드·형식별 미리보기를 제공한다. 파일 탭과 채팅 옆 칸이 함께 쓴다.
export function FilesView({ project, chat, target, onNavigate, providers, projects, onLinkFileLine, onBackToChat, panel }: FilesViewProps): React.ReactElement {
  // 선택한 채팅이 전용 worktree를 쓰면 파일 탭도 그 폴더를 봐야 한다.
  const chatQuery = chat?.id ? `&chatId=${chat.id}` : "";
  const [directory, setDirectory] = useState("");
  const [entries, setEntries] = useState<Json[]>([]);
  const [preview, setPreview] = useState<Json | null>(null);
  const [previewFullscreen, setPreviewFullscreen] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [listError, setListError] = useState("");
  const [uploadCount, setUploadCount] = useState(0);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [editStatus, setEditStatus] = useState("");
  // 채팅 메시지의 줄 링크로 들어왔을 때 텍스트 미리보기에서 스크롤·강조할 대상 줄.
  const [previewTargetLine, setPreviewTargetLine] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  // 편집을 시작했을 때의 파일 시각과, 그 뒤에 다른 곳에서 바뀌었는지
  const [editBase, setEditBase] = useState<string | undefined>();
  const [editId, setEditId] = useState(0);
  const [changedOutside, setChangedOutside] = useState(false);
  const [nameDialog, setNameDialog] = useState<{ mode: "file" | "folder" } | { mode: "move"; from: string; directory: boolean } | null>(null);
  const previewRequest = useRef(0);
  // 옆 칸에서 목록을 거쳐 연 파일은 Esc로 목록에 돌아가고, 채팅에서 바로 연 파일은 칸을 닫는다.
  const openedFromList = useRef(false);
  const dismissFullscreen = useDialogHistory(previewFullscreen, () => setPreviewFullscreen(false), "file-fullscreen");
  const dirty = draft !== null && draft !== (preview?.content ?? "");
  // 이 화면이 열린 컴퓨터. 저장을 기다리는 사이 다른 컴퓨터로 바꿔도 그쪽을 건드리지 않게 고정한다(#308).
  const [nodeId] = useState(getActiveFederationNode);
  const draftKey = (filePath: string): string => [nodeId ?? "", project?.id, chat?.id ?? "", filePath].join("\n");

  const call = (path: string, options?: RequestInit): Promise<any> => apiOn(nodeId, path, options);
  // 지금 보여 주는 프로젝트·채팅. 화면이 닫히면 비운다.
  const place = `${project?.id ?? ""}:${chat?.id ?? ""}`;
  const shown = useRef<{ place: string; directory: string } | null>(null);
  useEffect(() => { shown.current = { place, directory }; });
  // 마지막으로 열려고 한 폴더. 목록이 오기 전에도 어디로 가는 중인지 안다.
  const wantedDirectory = useRef(directory);
  useEffect(() => () => { shown.current = null; }, []);
  const directoryRequest = useRef(0);

  // 기다리는 사이 다른 폴더나 화면으로 옮기지 않았을 때만 목록을 다시 읽는다(#308).
  async function refreshDirectory(clearPreview = true): Promise<void> {
    if (shown.current?.place === place && wantedDirectory.current === directory) await loadDirectory(directory, clearPreview);
  }

  // 지정 디렉터리의 목록을 불러오고 현재 탐색 위치를 갱신한다.
  async function loadDirectory(nextPath: string, clearPreview = true): Promise<Json[]> {
    if (!project) return [];
    const request = ++directoryRequest.current;
    wantedDirectory.current = nextPath;
    try {
      const data = await call(`/projects/${project.id}/files?path=${encodeURIComponent(nextPath)}${chatQuery}`);
      if (request !== directoryRequest.current) return [];
      const nextEntries = data.entries || [];
      setDirectory(nextPath);
      setEntries(nextEntries);
      setListError("");
      if (clearPreview) { setPreview(null); setPreviewFullscreen(false); }
      return nextEntries;
    } catch (error) {
      if (request !== directoryRequest.current) return [];
      wantedDirectory.current = shown.current?.directory ?? "";
      setListError(error instanceof Error ? error.message : t("파일 목록을 불러오지 못했습니다."));
      return [];
    }
  }

  // 편집 중인 내용을 버려도 되는지 묻기만 한다. 실제로 버리는 것은 다음 동작이 끝난 뒤다.
  function mayDiscard(): boolean {
    return !dirty || window.confirm(t("편집 중인 내용이 저장되지 않았습니다. 변경을 버리고 이동할까요?"));
  }

  // 편집 중인 내용을 버리고 다른 곳으로 이동해도 되는지 사용자에게 확인한다.
  function confirmDiscard(): boolean {
    if (!mayDiscard()) return false;
    if (preview) keptDrafts.delete(draftKey(preview.path));
    return true;
  }

  // 미리보기를 닫고 목록으로 돌아간다. 전체 화면이었으면 뒤로가기 기록부터 정리한다.
  function closePreview(): void {
    if (!confirmDiscard()) return;
    const close = (): void => { setDraft(null); setPreview(null); setPreviewFullscreen(false); onNavigate?.(directory); };
    if (previewFullscreen) dismissFullscreen(close); else close();
  }

  // 편집을 버릴지 확인한 뒤 채팅 옆 칸을 닫는다.
  function closePanel(): void {
    if (confirmDiscard()) panel?.onClose();
  }

  // 편집을 시작하고 그때의 파일 시각을 기억한다.
  function startEdit(content: string, base?: string, edit = ++lastEdit): void {
    setDraft(content);
    setEditId(edit);
    setEditBase(base);
    setEditStatus("");
  }

  // 서버의 형식 판정을 읽어 선택 파일의 미리보기를 연다. 대상 줄은 revealPath가 이 함수의 완료를
  // 기다린 뒤 별도로 설정하므로, 여기서는 직접 클릭 등 줄 지정 없는 진입을 기본값(null)으로 되돌린다.
  async function previewFile(filePath: string): Promise<Json | null> {
    if (!project) return null;
    const request = ++previewRequest.current;
    if (preview?.path !== filePath) setPreviewFullscreen(false);
    setDraft(null);
    setEditStatus("");
    setPreviewTargetLine(null);
    setChangedOutside(false);
    setPreviewLoading(true);
    setPreview({ path: filePath, previewable: true, kind: "loading" });
    try {
      const data = await call(`/projects/${project.id}/files/preview?path=${encodeURIComponent(filePath)}${chatQuery}`);
      if (request !== previewRequest.current) return null;
      setPreview({ ...data, path: filePath });
      const kept = keptDrafts.get(draftKey(filePath));
      if (kept && isEditable(data)) {
        startEdit(kept.content, kept.base, kept.edit);
        setChangedOutside(kept.base !== data.modifiedAt);
        setEditStatus(t("저장하지 않은 편집을 이어서 보여 줍니다."));
      }
      return data;
    } catch (error) {
      if (request === previewRequest.current) setPreview({ path: filePath, previewable: false, error: true, reason: error instanceof Error ? error.message : t("미리보기 실패") });
      return null;
    } finally {
      if (request === previewRequest.current) setPreviewLoading(false);
    }
  }

  // 프로젝트 상대 경로를 파일 탭에서 드러내고 폴더면 진입, 파일이면 미리보기를 연다. line이 있으면
  // (채팅 메시지의 줄 링크를 눌러 들어온 경우) 미리보기가 실제로 로드된 뒤에 대상 줄을 지정한다.
  async function revealPath(filePath: string, line?: number): Promise<void> {
    const normalized = filePath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    openedFromList.current = false;
    if (!normalized) {
      await loadDirectory("");
      return;
    }
    const parts = normalized.split("/");
    const name = parts.pop() || "";
    const parent = parts.join("/");
    const parentEntries = await loadDirectory(parent, false);
    const entry = parentEntries.find((item: Json) => item.name === name);
    if (entry?.directory) await loadDirectory(normalized);
    else {
      await previewFile(normalized);
      if (line) setPreviewTargetLine(line);
    }
  }

  useEffect(() => {
    setDraft(null);
    setEditStatus("");
    setPreviewFullscreen(false);
    if (!project) {
      setDirectory("");
      setEntries([]);
      setPreview(null);
      return;
    }
    const targetPath = target && target.projectId === project.id ? target.path : null;
    if (targetPath !== null) void revealPath(targetPath, target?.line ?? undefined);
    else void loadDirectory("");
  }, [project?.id, chat?.id, target?.requestId]);

  // 화면을 가득 채운 미리보기에서 배경 스크롤을 막는다.
  useEffect(() => {
    if (!previewFullscreen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previousOverflow; };
  }, [previewFullscreen]);

  // Esc는 전체 화면 → 미리보기 → 옆 칸이나 파일 탭 순서로 한 단계씩 채팅으로 돌아간다(#301).
  const stepBack = useRef<(event: KeyboardEvent) => void>(() => undefined);
  stepBack.current = (event) => {
    if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
    // 위에 떠 있는 창이나 메뉴가 먼저 닫혀야 한다.
    if (document.querySelector(".modal-backdrop, .action-menu-panel, [role=dialog][aria-modal=true]:not(.file-preview)")) return;
    if (previewFullscreen) { dismissFullscreen(); return; }
    if ((event.target as HTMLElement).closest?.("input, textarea, select, [contenteditable=true], .xterm")) return;
    if (preview && (!panel || openedFromList.current)) closePreview();
    else if (panel) closePanel();
    else onBackToChat?.();
  };
  useEffect(() => {
    // 다른 창이 같은 Esc로 먼저 닫혀 화면에서 사라지면 겹쳐 떠 있었는지 알 수 없으므로 가장 먼저 본다.
    const onKeyDown = (event: KeyboardEvent): void => stepBack.current(event);
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  // 저장이 끝났을 때 지금 편집 중인 파일과 글을 알기 위한 값. 화면이 닫히면 비운다.
  const editingNow = useRef<{ key: string; edit: number; draft: string | null } | null>(null);
  useEffect(() => { editingNow.current = preview ? { key: draftKey(preview.path), edit: editId, draft } : null; });
  useEffect(() => () => { editingNow.current = null; }, []);

  // 저장하지 않은 편집을 기억해 둔다.
  useEffect(() => {
    if (draft === null || !preview || previewLoading) return;
    if (!dirty) { keptDrafts.delete(draftKey(preview.path)); return; }
    keptDrafts.set(draftKey(preview.path), { content: draft, base: editBase, edit: editId });
  }, [draft, dirty, editBase, editId]);

  // 에이전트가 열어 둔 파일을 고치면 새 내용으로 바꾼다. 내가 편집하는 중이면 알리기만 한다(#301).
  const previewPath = preview?.path;
  const shownModifiedAt = preview?.modifiedAt;
  const editing = draft !== null;
  useEffect(() => {
    if (!project || !previewPath || !shownModifiedAt || (editing && changedOutside)) return;
    let checking = false;
    let stopped = false;
    const timer = window.setInterval(() => {
      if (checking || document.visibilityState !== "visible") return;
      checking = true;
      void call(`/projects/${project.id}/files/preview?path=${encodeURIComponent(previewPath)}&known=${encodeURIComponent(shownModifiedAt)}${chatQuery}`).then((data) => {
        if (stopped || data.unchanged || data.modifiedAt === shownModifiedAt) return;
        if (editing) setChangedOutside(true);
        else setPreview({ ...data, path: previewPath });
      }).catch(() => undefined).finally(() => { checking = false; });
    }, FILE_CHECK_INTERVAL_MS);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [project?.id, chat?.id, previewPath, shownModifiedAt, editing, changedOutside]);

  // 에이전트가 작업을 시작하거나 마치면 새로 생긴 파일이 보이게 목록을 다시 읽는다.
  const lastStatus = useRef(chat?.status);
  useEffect(() => {
    if (lastStatus.current === chat?.status) return;
    lastStatus.current = chat?.status;
    void loadDirectory(directory, false);
  }, [chat?.status]);

  // 선택한 파일들을 현재 디렉터리에 업로드한 뒤 목록을 갱신한다.
  async function upload(): Promise<void> {
    if (!project || !input.current?.files?.length) return;
    const form = new FormData();
    Array.from(input.current.files).forEach((file) => form.append("files", file));
    await call(`/projects/${project.id}/files/upload?path=${encodeURIComponent(directory)}${chatQuery}`, { method: "POST", body: form });
    input.current.value = "";
    setUploadCount(0);
    await refreshDirectory();
  }

  // 새 파일·새 폴더를 만들거나 이름을 바꾼다.
  async function submitName(value: string): Promise<void> {
    if (!project || !nameDialog) return;
    const [action, body] = nameDialog.mode === "move"
      ? ["move", { from: nameDialog.from, to: value }]
      : ["entry", { path: joinPath(directory, value), directory: nameDialog.mode === "folder" }];
    await call(`/projects/${project.id}/files/${action}?chatId=${chat?.id ?? ""}`, { method: "POST", body: JSON.stringify(body) });
  }

  // 만든 파일은 바로 편집할 수 있게 열고, 보고 있던 파일을 옮겼으면 새 경로로 이어서 보여 준다.
  async function afterName(value: string): Promise<void> {
    if (!nameDialog || shown.current?.place !== place) return;
    if (nameDialog.mode === "file") {
      if (preview) keptDrafts.delete(draftKey(preview.path));
      setDraft(null);
      const created = joinPath(directory, value);
      const folder = created.split("/").slice(0, -1).join("/");
      onNavigate?.(created);
      await loadDirectory(folder, false);
      if (shown.current?.place !== place) return;
      openedFromList.current = true;
      const data = await previewFile(created);
      if (data && isEditable(data)) startEdit(data.content || "", data.modifiedAt);
      return;
    }
    await refreshDirectory(false);
    if (nameDialog.mode !== "move" || !preview || shown.current?.place !== place) return;
    const { from } = nameDialog;
    if (preview.path !== from && !preview.path.startsWith(`${from}/`)) return;
    keptDrafts.delete(draftKey(preview.path));
    setDraft(null);
    const moved = value + preview.path.slice(from.length);
    onNavigate?.(moved);
    await previewFile(moved);
  }

  // 이름을 바꿀 항목이 편집 중인 파일이면 저장하지 않은 내용을 어떻게 할지 먼저 묻는다.
  function askMove(from: string, isDirectory: boolean): void {
    if (preview && (preview.path === from || preview.path.startsWith(`${from}/`)) && !mayDiscard()) return;
    setNameDialog({ mode: "move", from, directory: isDirectory });
  }

  // 편집 중인 텍스트를 저장하고 미리보기와 목록의 크기·수정 시각을 갱신한다.
  // 저장하는 사이 더 쓴 글이나 새로 연 파일은 건드리지 않는다(#308).
  async function saveDraft(): Promise<void> {
    if (!project || !preview || draft === null) return;
    const key = draftKey(preview.path);
    const edit = editId;
    const stillEditing = (): boolean => editingNow.current?.key === key && editingNow.current.edit === edit && editingNow.current.draft !== null;
    setSaving(true);
    setEditStatus("");
    try {
      let content = draft;
      let expected = editBase;
      let saved: Json | null = null;
      while (!saved) {
        try {
          saved = await call(`/projects/${project.id}/files/content?chatId=${chat?.id ?? ""}`, { method: "PUT", body: JSON.stringify({ path: preview.path, content, modifiedAt: expected }) }) as Json;
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 409) throw error;
          // 다른 파일로 옮겼거나 화면을 닫았으면 묻지 않는다. 쓰던 글은 남아 있어 다시 열면 바뀌었다고 알린다(#308).
          if (!stillEditing()) return;
          setChangedOutside(true);
          // 지금 있는 버전만 덮어쓰도록 확인한다. 묻는 사이 또 바뀌면 다시 묻는다.
          const current = await call(`/projects/${project.id}/files/preview?path=${encodeURIComponent(preview.path)}${chatQuery}`);
          if (!stillEditing() || !window.confirm(`${t("편집하는 사이 에이전트나 다른 곳에서 이 파일을 고쳤습니다. 내 편집으로 덮어쓸까요?")}\n${preview.path}`)) return;
          expected = current.modifiedAt;
          content = editingNow.current?.draft ?? content;
        }
      }
      // 시각을 알려주지 않는 이전 버전이면 앞의 시각을 두어 다음 저장에서 덮어쓸지 묻게 한다.
      const base = saved?.modifiedAt ?? editBase;
      const kept = keptDrafts.get(key);
      if (kept?.edit === edit && kept.content === content) keptDrafts.delete(key);
      else if (kept?.edit === edit) keptDrafts.set(key, { ...kept, base });
      if (!stillEditing()) return;
      if (editingNow.current?.draft !== content) {
        setPreview((current) => current && { ...current, content, modifiedAt: base });
        setEditBase(base);
        setChangedOutside(false);
        setEditStatus(t("저장했습니다. 그 뒤에 쓴 글은 아직 저장하지 않았습니다."));
        return;
      }
      setDraft(null);
      await previewFile(preview.path);
      await refreshDirectory(false);
      if (editingNow.current?.key === key) setEditStatus(t("저장했습니다."));
    } catch (error) {
      if (editingNow.current?.key === key) setEditStatus(error instanceof Error ? error.message : t("저장하지 못했습니다."));
    } finally {
      setSaving(false);
    }
  }

  // 파일·폴더를 삭제한다(되돌릴 수 없음, 관리자·신뢰 네트워크 전용). 지우려는 항목이 지금 미리보기
  // 중이면 미리보기도 함께 닫고, 성공하면 현재 디렉터리 목록을 다시 읽는다.
  async function deleteEntry(entryPath: string, isDirectory: boolean): Promise<void> {
    if (!project) return;
    const message = isDirectory
      ? t("\"{path}\" 폴더와 그 안의 모든 내용을 삭제할까요? 되돌릴 수 없습니다.", { path: entryPath })
      : t("\"{path}\"을(를) 삭제할까요? 되돌릴 수 없습니다.", { path: entryPath });
    if (!window.confirm(message)) return;
    try {
      await call(`/projects/${project.id}/files?path=${encodeURIComponent(entryPath)}${chatQuery}`, { method: "DELETE" });
      for (const key of keptDrafts.keys()) if (key === draftKey(entryPath) || key.startsWith(`${draftKey(entryPath)}/`)) keptDrafts.delete(key);
      if (preview && (preview.path === entryPath || preview.path.startsWith(`${entryPath}/`))) { setDraft(null); setPreview(null); setPreviewFullscreen(false); }
      await refreshDirectory(false);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : t("삭제하지 못했습니다."));
    }
  }

  // 목록 항목의 기본 동작을 폴더 진입 또는 파일 미리보기로 연결한다.
  function openEntry(entry: Json, relativePath: string): void {
    if (!confirmDiscard()) return;
    onNavigate?.(relativePath);
    openedFromList.current = true;
    if (entry.directory) { setDraft(null); void loadDirectory(relativePath); }
    else void previewFile(relativePath);
  }

  // 경로 표시에서 고른 폴더로 옮긴다.
  const openFolder = (path: string): void => {
    if (!confirmDiscard()) return;
    setDraft(null);
    onNavigate?.(path);
    void loadDirectory(path);
  };
  const createMenu = project && <ActionMenu label={t("새로 만들기")} trigger={<><Plus size={18} aria-hidden="true" />{!panel && t("새로 만들기")}</>}>
    <button type="button" onClick={() => { if (mayDiscard()) setNameDialog({ mode: "file" }); }}>{t("새 파일")}</button>
    <button type="button" onClick={() => setNameDialog({ mode: "folder" })}>{t("새 폴더")}</button>
  </ActionMenu>;
  const head = panel ? <div className="files-panel-bar">
    <h2>{t("파일")}</h2>
    {createMenu}
    <button type="button" className="icon-button" title={t("파일 탭에서 열기")} aria-label={t("파일 탭에서 열기")} onClick={() => panel.onOpenInTab(preview?.path ?? directory)}><PanelTopOpen size={18} aria-hidden="true" /></button>
    <button type="button" className="icon-button" title={t("파일 닫기 (Esc)")} aria-label={t("파일 닫기")} onClick={closePanel}><X size={19} aria-hidden="true" /></button>
  </div> : <div className="section-head"><div>
    {onBackToChat && <button type="button" className="files-back" title={t("채팅으로 돌아가기 (Esc)")} onClick={() => { if (confirmDiscard()) onBackToChat(); }}><ArrowLeft size={16} aria-hidden="true" />{t("채팅으로 돌아가기")}</button>}
    <h2>{project?.name || t("프로젝트를 선택하세요")}</h2></div><div className="file-upload-controls">
    {createMenu}
    <input ref={input} className="file-input" type="file" multiple onChange={(event) => setUploadCount(event.currentTarget.files?.length || 0)} />
    <button type="button" onClick={() => input.current?.click()}><FilePlus2 />{t("파일 선택")}</button>
    {uploadCount > 0 && <span>{t("{count}개 선택", { count: uploadCount })}</span>}
    <button type="button" className="primary" disabled={!uploadCount} onClick={() => void upload()}><Upload />{t("업로드")}</button>
  </div></div>;

  return <section className={panel ? `files-panel${panel.floating ? " floating" : ""}` : "panel"} aria-label={panel ? t("채팅 옆 파일") : undefined}>{head}
    <div className="breadcrumb"><button onClick={() => openFolder("")}>{t("맨 위 폴더")}</button>{directory.split("/").filter(Boolean).map((part, index, all) => {
      const targetPath = all.slice(0, index + 1).join("/");
      return <button key={index} onClick={() => openFolder(targetPath)}>/ {part}</button>;
    })}</div>
    {listError && <p className="error-text">{listError}</p>}
    <div className={`file-browser${preview ? " has-preview" : ""}`}>{!(panel && preview) && <div className="file-list">
      <div className="file-list-head" aria-hidden="true"><span>{t("이름")}</span><span>{t("크기")}</span><span>{t("수정||바꾼 날짜")}</span><span>{t("작업||표의 열")}</span></div>
      {entries.map((entry) => {
      const relativePath = joinPath(directory, entry.name);
      const image = !entry.directory && project && isImagePath(relativePath);
      return <div
        key={entry.name}
        className={`file-row ${entry.directory ? "file-folder" : "file-item"}${preview?.path === relativePath ? " active" : ""}`}
      >
        <button type="button" className="file-row-open" title={entry.name} aria-label={entry.directory ? t("폴더 열기: {name}", { name: entry.name }) : t("파일 미리보기: {name}", { name: entry.name })} onClick={() => openEntry(entry, relativePath)}>
          {image && <span className="file-thumb"><img src={versionedUrl(projectFileContentUrl(project.id, relativePath, chat?.id), entry.modifiedAt)} alt={entry.name} loading="lazy" /></span>}
          {!image && <span className="file-row-icon">{entry.directory ? <FolderOpen aria-hidden="true" /> : <FileIcon path={relativePath} />}</span>}
          <b>{entry.name}</b>
        </button>
        <span className="file-row-size">{entry.directory ? "-" : bytes(entry.size)}</span>
        <time className="file-row-modified" dateTime={entry.modifiedAt || undefined}>{fileDate(entry.modifiedAt)}</time>
        <div className="file-actions">
          {!entry.directory && project && <a title={t("다운로드")} aria-label={t("{name} 다운로드", { name: entry.name })} href={projectFileDownloadUrl(project.id, relativePath, chat?.id)}><Download /></a>}
          {project && <button type="button" title={t("이름 바꾸기·옮기기")} aria-label={t("{name} 이름 바꾸기", { name: entry.name })} onClick={() => askMove(relativePath, !!entry.directory)}><TextCursorInput /></button>}
          {project && <button type="button" className="danger" title={t("삭제")} aria-label={t("{name} 삭제", { name: entry.name })} onClick={() => void deleteEntry(relativePath, !!entry.directory)}><Trash2 /></button>}
        </div>
      </div>;
    })}
      {!entries.length && <p className="file-list-empty">{t("이 폴더는 비어 있습니다.")}</p>}
    </div>}
    {preview && project && <aside className={`file-preview${previewFullscreen ? " is-fullscreen" : ""}`} role={panel ? "region" : "dialog"} aria-modal={panel ? undefined : true} aria-label={t("{name} 미리보기", { name: preview.path })}><div className="git-box-head"><h3>{draft === null ? t("미리보기") : t("편집")}</h3><div className="file-preview-head-actions">
      <a title={t("다운로드")} aria-label={t("{name} 다운로드", { name: preview.path })} href={projectFileDownloadUrl(project.id, preview.path, chat?.id)}><Download /></a>
      {draft === null && isEditable(preview) && <button type="button" title={t("편집")} aria-label={t("{name} 편집", { name: preview.path })} onClick={() => startEdit(preview.content || "", preview.modifiedAt)}><Pencil /></button>}
      <button type="button" title={t("이름 바꾸기·옮기기")} aria-label={t("{name} 이름 바꾸기", { name: preview.path })} onClick={() => askMove(preview.path, false)}><TextCursorInput /></button>
      <button type="button" title={t("경로 복사")} aria-label={t("경로 복사")} onClick={() => { copyText(preview.path); setEditStatus(t("경로를 복사했습니다.")); }}><Copy /></button>
      <button type="button" title={previewFullscreen ? t("전체화면 종료") : t("전체화면 보기")} aria-label={previewFullscreen ? t("전체화면 종료") : t("전체화면 보기")} aria-pressed={previewFullscreen} onClick={() => { if (previewFullscreen) dismissFullscreen(); else setPreviewFullscreen(true); }}>{previewFullscreen ? <Minimize2 /> : <Maximize2 />}</button>
      <button type="button" className="danger" title={t("삭제")} aria-label={t("{name} 삭제", { name: preview.path })} onClick={() => void deleteEntry(preview.path, false)}><Trash2 /></button>
      <button type="button" title={t("미리보기 닫기")} aria-label={t("미리보기 닫기")} onClick={closePreview}><X /></button>
    </div></div>
      {preview && <strong>{preview.path}</strong>}
      {changedOutside && draft !== null && <p className="file-changed" role="status">{t("편집하는 사이 에이전트나 다른 곳에서 이 파일을 고쳤습니다.")}<button type="button" onClick={() => { if (confirmDiscard()) void previewFile(preview.path); }}>{t("새 내용 보기")}</button></p>}
      {previewLoading ? <p className="muted">{t("불러오는 중...")}</p> : draft !== null ? <>
        <textarea className="file-preview-editor" value={draft} onChange={(event) => setDraft(event.target.value)} spellCheck={false} aria-label={t("{name} 내용 편집", { name: preview.path })} />
        <div className="file-edit-actions">
          <button type="button" className="primary" disabled={saving} onClick={() => void saveDraft()}>{saving ? t("저장 중...") : t("저장")}</button>
          <button type="button" disabled={saving} onClick={() => { if (confirmDiscard()) void previewFile(preview.path); }}>{t("취소")}</button>
          {editStatus && <span className="inline-status">{editStatus}</span>}
        </div>
      </> : preview && project ? <><PreviewContent
          preview={preview}
          project={project}
          chatId={chat?.id}
          workspacePath={chat?.worktree_path}
          openProjectFile={(path, line) => { if (!confirmDiscard()) return; onNavigate?.(path); void revealPath(path, line); }}
          targetLine={previewTargetLine}
          providers={providers || []}
          projects={projects || []}
          onLinkLine={(line, target) => onLinkFileLine?.(preview.path, line, target)}
        />
        {editStatus && <p className="inline-status">{editStatus}</p>}
      </> : <p className="muted">{t("파일을 선택하면 형식에 맞는 미리보기가 표시됩니다.")}</p>}
    </aside>}</div>
    {nameDialog && <FileNameDialog
      key={nameDialog.mode}
      title={nameDialog.mode === "file" ? t("새 파일") : nameDialog.mode === "folder" ? t("새 폴더") : t("이름 바꾸기·옮기기")}
      hint={nameDialog.mode === "move" ? t("경로의 폴더를 고치면 그 폴더로 옮깁니다") : t("{folder}에 만들 이름", { folder: directory || t("맨 위 폴더") })}
      action={nameDialog.mode === "move" ? t("바꾸기") : t("만들기")}
      initial={nameDialog.mode === "move" ? nameDialog.from : ""}
      onSubmit={submitName}
      onDone={(value) => void afterName(value)}
      onClose={() => setNameDialog(null)}
    />}
  </section>;
}
