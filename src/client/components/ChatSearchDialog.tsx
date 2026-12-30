import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { ApiError } from "../api";
import { useComputerApi } from "../computer-scope";
import { useDialogHistory } from "../lib/dialog-history";
import { formatDate, t } from "../lib/i18n";

interface SearchHit { messageId: string; role: "user" | "assistant"; createdAt: string; snippet: string }
interface SearchResult { chatId: number; title: string; provider: string; projectId: number; projectName: string; updatedAt: string; titleMatch: boolean; count: number; hits: SearchHit[] }
interface SearchResponse { terms: string[]; results: SearchResult[]; truncated: boolean; indexing: boolean; indexedAt: string | null }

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

// 지난 대화 내용에서 글을 찾고, 고르면 그 자리로 이동하는 창(#162).
export function ChatSearchDialog({ project, providerLabel, onClose, onOpen }: {
  project: { id: number; name: string } | null;
  providerLabel: (provider: string) => string;
  onClose: () => void;
  onOpen: (chatId: number, messageId: string | null) => void;
}): React.ReactElement {
  const api = useComputerApi();
  const [query, setQuery] = useState("");
  const [projectOnly, setProjectOnly] = useState(false);
  const [data, setData] = useState<SearchResponse | null>(null);
  const [error, setError] = useState("");
  const [searching, setSearching] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const dismiss = useDialogHistory(true, onClose, "chat-search");
  const text = query.trim();
  const longEnough = text.split(/\s+/).some((term) => Array.from(term).length >= 2);
  const projectId = projectOnly ? project?.id ?? null : null;

  useEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => {
    const close = (event: KeyboardEvent): void => { if (event.key === "Escape" && !event.isComposing) dismiss(); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [dismiss]);
  // 입력을 잠깐 멈추면 찾는다. 색인이 끝나지 않았으면 같은 검색을 다시 해 새로 들어온 결과를 보여준다.
  useEffect(() => {
    if (!longEnough) { setData(null); setError(""); setSearching(false); return; }
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const run = async (): Promise<void> => {
      try {
        const next: SearchResponse = await api(`/chats/search?q=${encodeURIComponent(text)}${projectId ? `&projectId=${projectId}` : ""}`);
        if (!active) return;
        setData(next);
        setError("");
        if (next.indexing) timer = setTimeout(() => void run(), INDEXING_RETRY_MS);
      } catch (caught) {
        if (!active) return;
        setData(null);
        // 이전 버전 컴퓨터는 이 주소를 채팅 번호로 알아듣고 400이나 404로 답한다.
        setError(caught instanceof ApiError && [400, 404].includes(caught.status)
          ? t("이 컴퓨터의 WAM이 대화 검색을 지원하지 않습니다. 새 버전으로 업데이트해주세요.")
          : caught instanceof Error ? caught.message : t("검색하지 못했습니다."));
      } finally {
        if (active) setSearching(false);
      }
    };
    setSearching(true);
    timer = setTimeout(() => void run(), TYPING_DELAY_MS);
    return () => { active = false; clearTimeout(timer); };
  }, [text, longEnough, projectId]);

  const terms = data?.terms ?? [];
  const status = error ? "" : !text ? t("질문과 답변에서 찾습니다. 두 글자부터 찾을 수 있습니다.")
    : !longEnough ? t("두 글자 이상 입력하세요.")
    : searching && !data ? t("찾는 중…")
    : data && !data.results.length ? (data.indexing ? t("지난 대화를 읽는 중입니다. 찾으면 바로 보여드립니다.") : t("찾은 대화가 없습니다."))
    : data?.indexing ? t("지난 대화를 읽는 중이라 결과가 더 나올 수 있습니다.")
    : data?.truncated ? t("결과가 많아 최근 것만 보여줍니다. 낱말을 더 넣어 좁혀보세요.") : "";
  return createPortal(<div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) dismiss(); }}>
    <section className="repository-project-dialog chat-search-dialog" role="dialog" aria-modal="true" aria-labelledby="chat-search-title">
      <header><h2 id="chat-search-title">{t("대화 검색")}</h2><button type="button" className="icon-button" aria-label={t("닫기")} onClick={() => dismiss()}><X size={18} aria-hidden="true" /></button></header>
      <div className="chat-search-form">
        <input ref={inputRef} type="search" enterKeyHint="search" aria-label={t("찾을 말")} placeholder={t("찾을 말")} maxLength={200} value={query} onChange={(event) => setQuery(event.target.value)} />
        {project && <label><input type="checkbox" checked={projectOnly} onChange={(event) => setProjectOnly(event.target.checked)} /><span>{t("{name}에서만 찾기", { name: project.name })}</span></label>}
      </div>
      {error && <div className="error" role="alert">{error}</div>}
      <p className="chat-search-status" role="status">{status}</p>
      <div className="chat-search-results">
        {(data?.results ?? []).map((result) => <article key={result.chatId}>
          <button type="button" className="chat-search-chat" onClick={() => dismiss(() => onOpen(result.chatId, null))}>
            <strong><Marked text={result.title} terms={terms} /></strong>
            <span>{result.projectName} · {providerLabel(result.provider)} · {shortDate(result.hits[0]?.createdAt || result.updatedAt)}</span>
          </button>
          {result.hits.map((hit) => <button type="button" className="chat-search-hit" key={hit.messageId} onClick={() => dismiss(() => onOpen(result.chatId, hit.messageId))}>
            <b>{hit.role === "user" ? t("나") : providerLabel(result.provider)}</b><span><Marked text={hit.snippet} terms={terms} /></span>
          </button>)}
          {result.count > result.hits.length && <small>{t("이 채팅에 {count}곳 더 있음", { count: result.count - result.hits.length })}</small>}
        </article>)}
      </div>
    </section>
  </div>, document.body);
}
