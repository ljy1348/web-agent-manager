import React, { useEffect, useRef, useState } from "react";
import { ArrowUp, ListPlus, Pencil, Trash2 } from "lucide-react";
import { api } from "../../api";
import type { Json } from "../../types";

interface QuickPromptMenuProps {
  draft: string;
  onInsert: (text: string) => void;
  onSend: (text: string) => void;
}

// 자주 쓰는 문구를 골라 입력창에 넣거나 바로 보낸다. 지금 쓴 글을 문구로 저장할 수도 있다(#160).
export function QuickPromptMenu({ draft, onInsert, onSend }: QuickPromptMenuProps): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [prompts, setPrompts] = useState<Json[] | null>(null);
  const [editing, setEditing] = useState<{ id: number | null; text: string } | null>(null);
  const [managing, setManaging] = useState(false);
  const [error, setError] = useState("");

  // 목록을 다시 읽는다. 다른 기기에서 바꾼 문구도 열 때마다 반영된다.
  async function load(): Promise<void> {
    try { setPrompts((await api("/quick-prompts")).prompts); setError(""); } catch (cause: any) { setError(cause?.message || "문구를 불러오지 못했습니다."); }
  }

  // 저장·수정·삭제를 실행하고 목록을 다시 읽는다. 실패하면 쓰던 내용을 그대로 둔다.
  async function change(path: string, options: RequestInit): Promise<void> {
    try { await api(path, options); setEditing(null); await load(); } catch (cause: any) { setError(cause?.message || "문구를 저장하지 못했습니다."); }
  }

  function close(): void { setOpen(false); setEditing(null); setManaging(false); setError(""); }

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => { if (!root.current?.contains(event.target as Node)) close(); };
    const onKeyDown = (event: KeyboardEvent): void => { if (event.key === "Escape") close(); };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => { document.removeEventListener("pointerdown", onPointerDown); document.removeEventListener("keydown", onKeyDown); };
  }, [open]);

  return <div className="quick-prompts" ref={root}>
    <button type="button" className="attach-button" aria-label="자주 쓰는 문구" title="자주 쓰는 문구" aria-expanded={open} onClick={() => { if (open) close(); else { setOpen(true); void load(); } }}><ListPlus size={20} aria-hidden="true" /></button>
    {open && <div className="quick-prompt-panel" role="dialog" aria-label="자주 쓰는 문구">
      <div className="quick-prompt-head"><strong>자주 쓰는 문구</strong>{!!prompts?.length && <button type="button" onClick={() => setManaging(!managing)}>{managing ? "완료" : "편집"}</button>}</div>
      {error && <p className="quick-prompt-error" role="alert">{error}</p>}
      {editing
        ? <div className="quick-prompt-edit" onMouseDown={(event) => event.stopPropagation()}>
          <textarea autoFocus aria-label="문구 내용" rows={3} maxLength={4000} value={editing.text} onChange={(event) => setEditing({ ...editing, text: event.target.value })} />
          <div><button type="button" onClick={() => setEditing(null)}>취소</button>
            <button type="button" className="primary" disabled={!editing.text.trim()} onClick={() => void change(editing.id ? `/quick-prompts/${editing.id}` : "/quick-prompts", { method: editing.id ? "PUT" : "POST", body: JSON.stringify({ text: editing.text }) })}>저장</button></div>
        </div>
        : <>
          <div className="quick-prompt-list">
            {!prompts && !error && <p>불러오는 중…</p>}
            {prompts && !prompts.length && <p>자주 보내는 말을 저장해 두고 한 번에 보낼 수 있습니다.</p>}
            {prompts?.map((prompt) => <div className="quick-prompt-row" key={prompt.id}>
              <button type="button" className="quick-prompt-text" title={prompt.text} onClick={() => { onInsert(prompt.text); close(); }}>{prompt.text}</button>
              {managing
                ? <><button type="button" aria-label={`수정: ${prompt.text}`} onClick={() => setEditing({ id: prompt.id, text: prompt.text })}><Pencil size={16} aria-hidden="true" /></button>
                  <button type="button" aria-label={`삭제: ${prompt.text}`} onClick={() => void change(`/quick-prompts/${prompt.id}`, { method: "DELETE" })}><Trash2 size={16} aria-hidden="true" /></button></>
                : <button type="button" aria-label={`바로 보내기: ${prompt.text}`} title="바로 보내기" onClick={() => { onSend(prompt.text); close(); }}><ArrowUp size={16} aria-hidden="true" /></button>}
            </div>)}
          </div>
          <button type="button" className="quick-prompt-add" onClick={() => setEditing({ id: null, text: draft.trim() })}>{draft.trim() ? "지금 쓴 글 저장" : "문구 추가"}</button>
        </>}
    </div>}
  </div>;
}
