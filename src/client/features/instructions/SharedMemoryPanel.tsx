import React, { useEffect, useState } from "react";
import { api, ApiError } from "../../api";
import type { Json } from "../../types";
import { t } from "../../lib/i18n";

const EMPTY = { id: 0, text: "", scope: "project" };

// 네 공급자의 채팅이 함께 따르는 규칙을 보고 고친다(#165). 에이전트가 저장한 것은 표시하고, 확인이 필요한 것은 따로 알린다.
export function SharedMemoryPanel({ project, canManage }: { project: Json | null; canManage: boolean }): React.ReactElement | null {
  const [data, setData] = useState<Json | null>(null);
  const [form, setForm] = useState<typeof EMPTY | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const projectId = project ? Number(project.id) : null;
  const query = projectId ? `?projectId=${projectId}` : "";
  useEffect(() => {
    let active = true;
    // 이 기능이 없는 이전 버전 컴퓨터에서는 칸을 숨긴다.
    void api(`/instructions/memories${query}`).then((result) => { if (active) setData(result.memories ? result : null); })
      .catch((caught) => { if (active && !(caught instanceof ApiError && caught.status === 404)) setError(t("공용 기억을 불러오지 못했습니다.")); });
    return () => { active = false; };
  }, [query]);
  if (!data) return error ? <p role="alert">{error}</p> : null;

  async function change(path: string, method: string, body?: Json): Promise<void> {
    setSaving(true); setError("");
    try {
      await api(`/instructions/memories${path}`, { method, ...(body ? { body: JSON.stringify({ ...body, projectId }) } : {}) });
      setData(await api(`/instructions/memories${query}`)); setForm(null);
    } catch (caught) { setError(caught instanceof Error ? caught.message : t("저장하지 못했습니다.")); } finally { setSaving(false); }
  }
  const editor = form && <form className="memory-form" onSubmit={(event) => { event.preventDefault(); void change(form.id ? `/${form.id}` : "", form.id ? "PATCH" : "POST", { text: form.text, scope: form.scope }); }}>
    <textarea autoFocus required rows={3} maxLength={1_000} aria-label={t("규칙")} placeholder={t("예: 커밋 메시지는 한국어로 쓴다")} value={form.text} onChange={(event) => setForm({ ...form, text: event.target.value })} />
    <div className="memory-actions"><select aria-label={t("적용 범위")} value={form.scope} onChange={(event) => setForm({ ...form, scope: event.target.value })}>{project && <option value="project">{t("이 프로젝트")}</option>}<option value="all">{t("모든 프로젝트")}</option></select>
      <button type="button" disabled={saving} onClick={() => { setForm(null); setError(""); }}>{t("취소")}</button><button className="primary" disabled={saving}>{t("저장")}</button></div>
  </form>;
  const memories: Json[] = data.memories;
  return <section className="panel memory-panel" aria-label={t("공용 기억")}>
    <div className="section-head"><div><h2>{t("공용 기억")}</h2><p>{t("한 번 저장하면 Claude, Codex, Grok, Antigravity 채팅이 모두 따릅니다.")}</p></div>
      {canManage && !form && <button type="button" className="primary" onClick={() => { setError(""); setForm({ ...EMPTY, scope: project ? "project" : "all" }); }}>{t("규칙 추가")}</button>}</div>
    {form && !form.id && editor}
    {memories.length > 0 && <ul>{memories.map((memory) => <li key={memory.id} className={memory.active ? "" : "pending"}>
      {form?.id === memory.id ? editor : <>
        <p>{memory.text}</p>
        <div className="memory-actions"><small>{memory.scope === "all" ? t("모든 프로젝트") : t("이 프로젝트")}{memory.source === "agent" ? ` · ${t("에이전트가 저장")}${memory.chatId ? ` (#${memory.chatId})` : ""}` : ""}{memory.active ? "" : ` · ${t("확인 전이라 아직 쓰지 않음")}`}</small>
          {canManage && <>{!memory.active && <button type="button" className="primary" disabled={saving} onClick={() => void change(`/${memory.id}`, "PATCH", { active: true })}>{t("사용하기")}</button>}
            <button type="button" disabled={saving} onClick={() => { setError(""); setForm({ id: memory.id, text: memory.text, scope: memory.scope }); }}>{t("고치기")}</button>
            <button type="button" disabled={saving} onClick={() => { if (window.confirm(t("이 규칙을 지울까요?"))) void change(`/${memory.id}`, "DELETE"); }}>{t("지우기")}</button></>}</div></>}
    </li>)}</ul>}
    {!memories.length && !form && <p className="memory-note">{t("저장된 규칙이 없습니다. 채팅에서 \"앞으로 이렇게 해, 기억해\"라고 해도 저장됩니다.")}</p>}
    {error && <p className="chat-detail-error" role="alert">{error}</p>}
    <p className="memory-note">{t("채팅을 새로 시작하거나 다시 켤 때 적용됩니다. Grok은 새 대화부터 적용됩니다. {percent}% 사용 중", { percent: Math.min(100, Math.round(data.usedBytes / data.maxBytes * 100)) })}</p>
  </section>;
}
