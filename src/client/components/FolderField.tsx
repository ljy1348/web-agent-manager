import React, { useEffect, useId, useRef, useState } from "react";
import { ArrowUp, Folder, FolderGit2, FolderPlus, FolderSearch } from "lucide-react";
import { api, ApiError, InterruptedResponseError } from "../api";
import { t } from "../lib/i18n";

interface FolderEntry { name: string; path: string; git: boolean; project: string | null }
interface FolderPlace { kind: "home" | "projects" | "root" | "recent"; path: string }
interface FolderListing { path: string; parent: string | null; places: FolderPlace[]; folders: FolderEntry[]; truncated: boolean }

const SUGGEST_DELAY_MS = 250;

// 바로 가기 단추에 적을 이름. 드라이브와 최근 폴더는 경로로 구분한다.
function placeLabel(place: FolderPlace): string {
  if (place.kind === "home") return t("홈");
  if (place.kind === "projects") return t("프로젝트 폴더");
  if (place.kind === "root") return place.path === "/" ? t("최상위") : place.path;
  return place.path.split(/[\\/]/).filter(Boolean).pop() || place.path;
}

// 폴더 목록을 받는다. 이 기능이 없는 옛 버전 컴퓨터면 이유를 알 수 있게 바꿔 말한다.
async function loadFolders(path: string, hidden = false): Promise<FolderListing> {
  try {
    return await api(`/folders?path=${encodeURIComponent(path)}${hidden ? "&hidden=1" : ""}`);
  } catch (error) {
    // 옛 버전은 모르는 주소에 화면 HTML을 돌려줘, 다시 물어도 읽을 수 없는 응답이 된다.
    if (error instanceof InterruptedResponseError || (error instanceof ApiError && error.status === 404)) throw new Error(t("이 컴퓨터의 web-agent-manager를 업데이트해야 폴더를 고를 수 있습니다. 경로는 직접 입력할 수 있습니다."));
    throw error;
  }
}

// 경로를 직접 입력하거나 그 컴퓨터의 폴더를 눌러 들어가며 고르는 칸(#326).
export function FolderField({ label, value, onChange }: { label: string; value: string; onChange: (path: string) => void }): React.ReactElement {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [newName, setNewName] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [typed, setTyped] = useState(false);
  const request = useRef(0);

  // 입력하는 동안 같은 폴더 아래의 이름을 제안한다. 없는 경로를 쓰는 중일 수 있으므로 실패는 알리지 않는다.
  useEffect(() => {
    if (!typed) return;
    const split = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
    if (split < 0) { setSuggestions([]); return; }
    let active = true;
    const timer = setTimeout(() => {
      void loadFolders(value.slice(0, split + 1), value[split + 1] === ".").then(({ folders }) => { if (active) setSuggestions(folders.map((folder) => folder.path)); }).catch(() => { if (active) setSuggestions([]); });
    }, SUGGEST_DELAY_MS);
    return () => { active = false; clearTimeout(timer); };
  }, [value, typed]);

  // 폴더를 연다. 빠르게 여러 번 눌러도 마지막에 누른 폴더만 보여준다.
  async function show(path: string, fallback = false): Promise<void> {
    const current = ++request.current;
    setLoading(true);
    setError("");
    setNewName(null);
    try {
      const next = await loadFolders(path).catch((caught) => { if (fallback && path) return loadFolders(""); throw caught; });
      if (current === request.current) setListing(next);
    } catch (caught) {
      if (current === request.current) setError(caught instanceof Error ? caught.message : t("폴더를 불러오지 못했습니다."));
    } finally {
      if (current === request.current) setLoading(false);
    }
  }

  function toggle(): void {
    if (!open) void show(value.trim(), true);
    setOpen(!open);
  }

  function choose(path: string): void {
    setTyped(false);
    onChange(path);
    setOpen(false);
  }

  async function createFolder(): Promise<void> {
    if (!listing || !newName?.trim() || loading) return;
    setLoading(true);
    setError("");
    try {
      const created = await api("/folders", { method: "POST", body: JSON.stringify({ parent: listing.path, name: newName }) });
      await show(created.path);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("폴더를 만들지 못했습니다."));
      setLoading(false);
    }
  }

  return <div className="folder-field">
    <label htmlFor={id}>{label}</label>
    <div className="folder-field-row">
      <input id={id} list={`${id}-suggestions`} value={value} onChange={(event) => { setTyped(true); onChange(event.target.value); }} required autoCapitalize="off" autoCorrect="off" spellCheck={false} />
      <datalist id={`${id}-suggestions`}>{suggestions.map((path) => <option key={path} value={path} />)}</datalist>
      <button type="button" onClick={toggle} aria-expanded={open}><FolderSearch size={16} aria-hidden="true" />{open ? t("닫기") : t("폴더 고르기")}</button>
    </div>
    {open && <div className="folder-browser" role="group" aria-label={t("폴더 고르기")} aria-busy={loading}>
      {listing && <>
        <div className="folder-places">{listing.places.map((place) => <button type="button" key={`${place.kind}:${place.path}`} title={place.path} className={place.path === listing.path ? "active" : ""} onClick={() => void show(place.path)}>{placeLabel(place)}</button>)}</div>
        <div className="folder-current">
          <button type="button" className="icon-button" aria-label={t("위 폴더로")} title={t("위 폴더로")} disabled={!listing.parent || loading} onClick={() => void show(listing.parent!)}><ArrowUp size={16} /></button>
          <span>{listing.path}</span>
        </div>
      </>}
      {error && <div className="error" role="alert">{error}</div>}
      {!listing && loading && <p className="folder-empty">{t("불러오는 중…")}</p>}
      {listing && <>
        <ul className="folder-list">
          {listing.folders.map((folder) => <li key={folder.path}>
            <button type="button" className="folder-open" onClick={() => void show(folder.path)}>
              {folder.git ? <FolderGit2 size={17} aria-hidden="true" /> : <Folder size={17} aria-hidden="true" />}
              <span>{folder.name}</span>
              {folder.git && <small>Git</small>}
              {folder.project && <small className="registered" title={folder.project}>{t("등록됨")}</small>}
            </button>
            <button type="button" className="folder-choose" aria-label={t("{name} 선택", { name: folder.name })} onClick={() => choose(folder.path)}>{t("선택||단추")}</button>
          </li>)}
          {!listing.folders.length && <li className="folder-empty">{t("안에 폴더가 없습니다.")}</li>}
        </ul>
        {listing.truncated && <p className="folder-empty">{t("폴더가 많아 일부만 보입니다. 찾는 폴더가 없으면 경로를 직접 입력해 주세요.")}</p>}
        <div className="folder-actions">
          {newName === null
            ? <button type="button" onClick={() => setNewName("")}><FolderPlus size={16} aria-hidden="true" />{t("새 폴더")}</button>
            : <><input aria-label={t("새 폴더 이름")} placeholder={t("새 폴더 이름")} value={newName} autoFocus maxLength={120} onChange={(event) => setNewName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void createFolder(); } }} /><button type="button" disabled={!newName.trim() || loading} onClick={() => void createFolder()}>{t("만들기")}</button></>}
          <button type="button" className="primary" onClick={() => choose(listing.path)}>{t("지금 폴더 선택")}</button>
        </div>
      </>}
    </div>}
  </div>;
}
