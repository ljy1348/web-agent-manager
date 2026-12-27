import React, { useEffect, useState } from "react";
import { api, ApiError } from "../../api";
import { quickApi } from "../../lib/detail-views";
import { useRememberedState } from "../../lib/last-view";
import type { Json } from "../../types";

const REFRESH_MS = 30_000;
const ROUND_CHOICES = [3, 5, 10, 20];

// 지금 상태를 한 줄로 알려준다.
export function prWatchStatus(watch: Json): string {
  const pr = watch.prNumber ? `PR #${watch.prNumber}` : "PR";
  if (watch.state === "closed") return `${pr}이 ${watch.detail === "머지됨" ? "머지되어" : "닫혀서"} 껐습니다.`;
  if (watch.state === "error") return `GitHub를 확인하지 못했습니다. ${watch.detail}`;
  if (!watch.enabled) return "켜면 이 채팅의 PR에 달린 새 리뷰와 실패한 검사를 자동으로 넘겨 고치게 합니다.";
  if (watch.state === "limit") return `${watch.maxRounds}번 고쳐서 멈췄습니다. 의견이 더 남아 있습니다.`;
  if (watch.state === "waiting") return "이 브랜치에 열린 PR이 없습니다. PR을 올리면 확인하기 시작합니다.";
  return `${pr} 확인 중 · ${watch.maxRounds}번 중 ${watch.rounds}번 넘김${watch.detail ? ` · ${watch.detail}` : ""}`;
}

// 채팅의 PR에 온 리뷰와 검사 실패를 이 채팅으로 받을지 정한다(#163).
export function PrWatchToggle({ chatId }: { chatId: number }): React.ReactElement | null {
  const [watch, setWatch] = useRememberedState<Json | null>(`pr-watch:${chatId}`, null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [number, setNumber] = useState("");
  const [bots, setBots] = useState<string | null>(null);
  const enabled = Boolean(watch?.enabled);
  useEffect(() => {
    let active = true;
    const load = (): void => {
      if (document.visibilityState === "hidden") return;
      // 이 기능이 없는 이전 버전 컴퓨터에서는 칸을 숨긴다.
      void quickApi(`/chats/${chatId}/pr-watch`).then((data) => { if (active && data.watch) setWatch(data.watch); }).catch((caught) => { if (active && caught instanceof ApiError && caught.status === 404) setWatch(null); });
    };
    load();
    const timer = enabled ? window.setInterval(load, REFRESH_MS) : undefined;
    return () => { active = false; window.clearInterval(timer); };
  }, [chatId, enabled]);
  if (!watch) return null;

  async function save(next: Json): Promise<void> {
    setSaving(true); setError("");
    try {
      const data = await api(`/chats/${chatId}/pr-watch`, { method: "PUT", body: JSON.stringify({ enabled, maxRounds: watch!.maxRounds, prNumber: watch!.manual ? watch!.prNumber : null, ...next }) });
      setWatch(data.watch); setNumber(""); setBots(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "바꾸지 못했습니다.");
    } finally { setSaving(false); }
  }
  return <section><h3>PR 리뷰 받기</h3>
    <label className="chat-detail-switch"><input type="checkbox" role="switch" checked={enabled} disabled={saving} onChange={() => void save({ enabled: !enabled, ...(enabled ? {} : watch.state === "closed" ? { prNumber: null } : {}) })} />새 리뷰와 검사 실패를 이 채팅에 넘기기</label>
    <p role="status">{saving && !enabled ? "PR을 찾는 중…" : prWatchStatus(watch)}</p>
    {enabled && watch.url && <a className="chat-detail-more pr-watch-link" href={watch.url} target="_blank" rel="noreferrer">{watch.title || `PR #${watch.prNumber}`}</a>}
    {enabled && watch.state === "limit" && <button type="button" className="chat-detail-more" disabled={saving} onClick={() => void save({})}>{watch.maxRounds}번 더 하기</button>}
    {enabled && <div className="pr-watch-options">
      <label>최대 횟수<select value={watch.maxRounds} disabled={saving} onChange={(event) => void save({ maxRounds: Number(event.target.value) })}>{[...new Set([...ROUND_CHOICES, watch.maxRounds])].sort((left, right) => left - right).map((value) => <option key={value} value={value}>{value}번</option>)}</select></label>
      {(watch.state === "waiting" || watch.state === "error" || watch.manual) && <form onSubmit={(event) => { event.preventDefault(); void save({ prNumber: number ? Number(number) : null }); }}>
        <label>PR 번호<input inputMode="numeric" pattern="[0-9]*" maxLength={9} placeholder={watch.manual ? String(watch.prNumber) : "자동"} value={number} onChange={(event) => setNumber(event.target.value.replace(/\D/g, ""))} /></label>
        <button disabled={saving}>{number || !watch.manual ? "찾기" : "자동으로"}</button>
      </form>}
      {Array.isArray(watch.bots) && <form className="pr-watch-bots" onSubmit={(event) => { event.preventDefault(); void save({ bots: (bots ?? "").split(/[\s,]+/).filter(Boolean) }); }}>
        <label>의견을 받을 봇<input autoCapitalize="none" spellCheck={false} maxLength={600} value={bots ?? watch.bots.join(", ")} onChange={(event) => setBots(event.target.value)} /></label>
        {bots !== null && <button disabled={saving}>저장</button>}
      </form>}
    </div>}
    {error && <p className="chat-detail-error" role="alert">{error}</p>}
  </section>;
}
