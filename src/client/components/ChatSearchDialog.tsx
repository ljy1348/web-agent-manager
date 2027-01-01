import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { ApiError, apiOn } from "../api";
import { useComputerApi } from "../computer-scope";
import { useDialogHistory } from "../lib/dialog-history";
import { confirmRestore, restoreWarning, type RestoredBackup } from "../lib/backup-restore";
import { formatDate, serverLabel, t } from "../lib/i18n";

interface SearchHit { messageId: string; role: "user" | "assistant"; createdAt: string; snippet: string }
interface SearchResult { chatId: number | null; title: string; provider: string; projectId: number | null; projectName: string; updatedAt: string; titleMatch: boolean; count: number; hits: SearchHit[]; backup?: { id: string; backedUpAt: string }; earlierAccount?: string }
interface SearchResponse { terms: string[]; results: SearchResult[]; truncated: boolean; indexing: boolean; indexedAt: string | null }

// 찾아볼 컴퓨터. projectId는 지금 프로젝트와 같은 프로젝트가 그 컴퓨터에 있을 때만 있다.
export interface SearchPlace { nodeId: string | null; computer: string; projectId: number | null }
interface PlaceAnswer { data?: SearchResponse; error?: string }
type PlacedResult = SearchResult & { place: SearchPlace };

const TYPING_DELAY_MS = 250;
const INDEXING_RETRY_MS = 3_000;

// 찾은 낱말을 표시한다. 정규식으로 만들지 않고 글자 위치로 나눠 특수문자도 그대로 찾는다.
export function markTerms(text: string, terms: string[]): Array<{ text: string; hit: boolean }> {
  const lower = text.toLowerCase();
  // 소문자로 바꾸면 길이가 달라지는 글자가 있으면 위치가 어긋나므로 표시하지 않는다.
  if (lower.length !== text.length) return [{ text, hit: false }];
  const parts: Array<{ text: string; hit: boolean }> = [];
  let from = 0;
  while (from < text.length) {
    const next = terms.map((term) => ({ term, index: lower.indexOf(term, from) })).filter((item) => item.index >= 0)
      .sort((left, right) => left.index - right.index || right.term.length - left.term.length)[0];
    if (!next) break;
    if (next.index > from) parts.push({ text: text.slice(from, next.index), hit: false });
    parts.push({ text: text.slice(next.index, next.index + next.term.length), hit: true });
    from = next.index + next.term.length;
  }
  if (from < text.length) parts.push({ text: text.slice(from), hit: false });
  return parts;
}

function Marked({ text, terms }: { text: string; terms: string[] }): React.ReactElement {
  return <>{markTerms(text, terms).map((part, index) => part.hit ? <mark key={index}>{part.text}</mark> : <React.Fragment key={index}>{part.text}</React.Fragment>)}</>;
}

// 올해면 월·일, 아니면 연도까지 보여준다.
function shortDate(value: string): string {
  const date = new Date(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
  if (Number.isNaN(date.getTime())) return "";
  return formatDate(date, { month: "long", day: "numeric", ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });
}

const placeKey = (place: SearchPlace): string => place.nodeId ?? "";

// 여러 컴퓨터에서 찾은 채팅을 서버와 같은 순서(제목이 맞는 것, 최근 글)로 한 목록에 섞는다.
function mergeResults(places: SearchPlace[], answers: Record<string, PlaceAnswer>): PlacedResult[] {
  return places.flatMap((place) => (answers[placeKey(place)]?.data?.results ?? []).map((result) => ({ ...result, place })))
    .sort((left, right) => Number(right.titleMatch) - Number(left.titleMatch) || (right.hits[0]?.createdAt ?? "").localeCompare(left.hits[0]?.createdAt ?? ""));
}

// 컴퓨터 한 대에서 찾지 못한 이유. 이전 버전은 이 주소를 채팅 번호로 알아듣고 400이나 404로 답한다.
function searchError(caught: unknown, place: SearchPlace): string {
  if (caught instanceof ApiError && [400, 404].includes(caught.status) && (caught.upstream || place.nodeId === null)) return t("이 컴퓨터의 WAM이 대화 검색을 지원하지 않습니다. 새 버전으로 업데이트해주세요.");
  if (place.nodeId !== null && !(caught instanceof ApiError && caught.upstream)) return t("연결되지 않아 찾지 못했습니다.");
  return caught instanceof Error ? caught.message : t("검색하지 못했습니다.");
}

// 지난 대화 내용에서 글을 찾고, 고르면 그 자리로 이동하는 창(#162). places를 주면 그 컴퓨터들에서 한꺼번에 찾는다.
export function ChatSearchDialog({ project, places, providerLabel, onClose, onOpen, onRestore }: {
  project: { id: number; name: string } | null;
  places?: SearchPlace[];
  providerLabel: (provider: string) => string;
  onClose: () => void;
  onOpen: (chatId: number, messageId: string | null, nodeId: string | null) => void;
  // 백업을 그 컴퓨터에 되돌린다. 여는 것은 onOpen이 한다.
  onRestore: (id: string, nodeId: string | null) => Promise<RestoredBackup>;
}): React.ReactElement {
  const api = useComputerApi();
  const [query, setQuery] = useState("");
  const [projectOnly, setProjectOnly] = useState(false);
  // 앞서 찾은 말의 결과는 새 결과가 하나라도 올 때까지 보여준다.
  const [found, setFound] = useState<{ search: string; answers: Record<string, PlaceAnswer> }>({ search: "", answers: {} });
  // 백업을 되돌리는 중이거나 되돌리지 못한 이유.
  const [restore, setRestore] = useState<{ id: string; error?: string } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dismiss = useDialogHistory(true, onClose, "chat-search");
  const text = query.trim();
  const longEnough = text.split(/\s+/).some((term) => Array.from(term).length >= 2);
  const everywhere = places ?? [{ nodeId: null, computer: "", projectId: project?.id ?? null }];
  const wanted = projectOnly ? everywhere.filter((place) => place.projectId !== null) : everywhere;
  const search = longEnough ? JSON.stringify([text, projectOnly, wanted.map((place) => [place.nodeId, place.projectId])]) : "";

  useEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => {
    const close = (event: KeyboardEvent): void => { if (event.key === "Escape" && !event.isComposing) dismiss(); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [dismiss]);
  // 입력을 잠깐 멈추면 컴퓨터마다 따로 찾아, 느리거나 꺼진 컴퓨터가 나머지를 막지 않는다.
  // 색인이 끝나지 않은 컴퓨터는 같은 검색을 다시 해 새로 들어온 결과를 보여준다.
  useEffect(() => {
    if (!search) { setFound({ search: "", answers: {} }); return; }
    let active = true;
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const run = async (place: SearchPlace): Promise<void> => {
      const path = `/chats/search?backups=1&q=${encodeURIComponent(text)}${projectOnly && place.projectId ? `&projectId=${place.projectId}` : ""}`;
      const answer = await (places ? apiOn(place.nodeId, path) : api(path)).then((data: SearchResponse): PlaceAnswer => ({ data }), (caught: unknown): PlaceAnswer => ({ error: searchError(caught, place) }));
      if (!active) return;
      setFound((current) => ({ search, answers: { ...(current.search === search ? current.answers : {}), [placeKey(place)]: answer } }));
      if (answer.data?.indexing) timers.set(placeKey(place), setTimeout(() => void run(place), INDEXING_RETRY_MS));
    };
    for (const place of wanted) timers.set(placeKey(place), setTimeout(() => void run(place), TYPING_DELAY_MS));
    return () => { active = false; for (const timer of timers.values()) clearTimeout(timer); };
  }, [search]);

  // 찾은 글이 있는 채팅을 연다. 백업만 남은 대화는 그 컴퓨터에 되돌린 뒤 연다(#405).
  async function openResult(result: PlacedResult, messageId: string | null): Promise<void> {
    const { nodeId } = result.place;
    const { chatId, backup } = result;
    // 앞 계정에서 나눈 글은 지금 대화에 없어 채팅만 연다.
    if (!backup) return chatId === null ? undefined : dismiss(() => onOpen(chatId, result.earlierAccount === undefined ? messageId : null, nodeId));
    if ((restore && !restore.error) || !confirmRestore()) return;
    const { id } = backup;
    setRestore({ id });
    try {
      const restored = await onRestore(id, nodeId);
      const warning = restoreWarning(restored);
      if (warning) window.alert(warning);
      dismiss(() => onOpen(restored.chatId, messageId, nodeId));
    } catch (caught) {
      setRestore({ id, error: caught instanceof Error ? caught.message : t("복원에 실패했습니다.") });
    }
  }
  const answers = Object.values(found.answers);
  const terms = answers.find((answer) => answer.data)?.data?.terms ?? [];
  const results = mergeResults(everywhere, found.answers);
  const waiting = found.search === search ? wanted.filter((place) => !found.answers[placeKey(place)]) : wanted;
  const missed = everywhere.flatMap((place) => found.answers[placeKey(place)]?.error ? [{ place, error: found.answers[placeKey(place)].error }] : []);
  const indexing = answers.some((answer) => answer.data?.indexing);
  const status = !text ? t("질문과 답변에서 찾습니다. 두 글자부터 찾을 수 있습니다.")
    : !longEnough ? t("두 글자 이상 입력하세요.")
    : waiting.length ? (results.length && everywhere.length > 1 ? t("{names}에서 더 찾는 중…", { names: waiting.map((place) => place.computer).join(", ") }) : t("찾는 중…"))
    : !results.length ? (indexing ? t("지난 대화를 읽는 중입니다. 찾으면 바로 보여드립니다.") : missed.length === wanted.length ? "" : t("찾은 대화가 없습니다."))
    : indexing ? t("지난 대화를 읽는 중이라 결과가 더 나올 수 있습니다.")
    : answers.some((answer) => answer.data?.truncated) ? t("결과가 많아 최근 것만 보여줍니다. 낱말을 더 넣어 좁혀보세요.") : "";
  return createPortal(<div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) dismiss(); }}>
    <section className="repository-project-dialog chat-search-dialog" role="dialog" aria-modal="true" aria-labelledby="chat-search-title">
      <header><h2 id="chat-search-title">{t("대화 검색")}</h2><button type="button" className="icon-button" aria-label={t("닫기")} onClick={() => dismiss()}><X size={18} aria-hidden="true" /></button></header>
      <div className="chat-search-form">
        <input ref={inputRef} type="search" enterKeyHint="search" aria-label={t("찾을 말")} placeholder={t("찾을 말")} maxLength={200} value={query} onChange={(event) => setQuery(event.target.value)} />
        {project && <label><input type="checkbox" checked={projectOnly} onChange={(event) => setProjectOnly(event.target.checked)} /><span>{t("{name}에서만 찾기", { name: project.name })}</span></label>}
      </div>
      {missed.length > 0 && <div className={results.length ? "chat-search-missed" : "error"} role="alert">{missed.map(({ place, error }) => <div key={placeKey(place)}>{everywhere.length > 1 ? `${place.computer}: ${error}` : error}</div>)}</div>}
      <p className="chat-search-status" role="status">{status}</p>
      <div className="chat-search-results">
        {results.map((result) => <article key={`${placeKey(result.place)}:${result.backup?.id ?? result.chatId}${result.earlierAccount === undefined ? "" : `:${result.hits[0]?.messageId}`}`}>
          <button type="button" className="chat-search-chat" onClick={() => void openResult(result, null)}>
            <strong><Marked text={result.title} terms={terms} /></strong>
            <span>{everywhere.length > 1 && <em>{result.place.computer}</em>}{result.backup && <em>{t("백업")}</em>}{result.earlierAccount !== undefined && <em>{t("앞 계정 {name}의 대화", { name: serverLabel(result.earlierAccount) })}</em>}{result.projectName} · {providerLabel(result.provider)} · {shortDate(result.hits[0]?.createdAt || result.updatedAt)}</span>
          </button>
          {result.hits.map((hit) => <button type="button" className="chat-search-hit" key={hit.messageId} onClick={() => void openResult(result, hit.messageId)}>
            <b>{hit.role === "user" ? t("나") : providerLabel(result.provider)}</b><span><Marked text={hit.snippet} terms={terms} /></span>
          </button>)}
          {result.backup && restore?.id === result.backup.id && <p className={restore.error ? "error" : "chat-search-restoring"} role="status">{restore.error ?? t("복원 중…")}</p>}
          {result.count > result.hits.length && <small>{t("이 채팅에 {count}곳 더 있음", { count: result.count - result.hits.length })}</small>}
        </article>)}
      </div>
    </section>
  </div>, document.body);
}
