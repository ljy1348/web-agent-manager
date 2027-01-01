import React, { useEffect, useState } from "react";
import { api } from "../../api";
import { quickApi } from "../../lib/detail-views";
import { useRememberedState } from "../../lib/last-view";
import type { Json } from "../../types";
import type { ContinueTarget } from "../../components/ContinueChatDialog";
import { useDetailVisible } from "./detail-tabs";
import { serverLabel, t } from "../../lib/i18n";

const REFRESH_MS = 10_000;

// 채팅의 넘기기 설정과 상태를 읽는다. 한도에 걸려 기다리는 동안에는 되풀이해 읽는다. 이전 버전 컴퓨터에는 없어 null로 둔다.
function useLimitHandover(chat: Json): [Json | null, (value: Json) => void] {
  const [handover, setHandover] = useRememberedState<Json | null>(`limit-handover:${chat.id}`, null);
  // 가려진 설정 탭에서는 되풀이해 읽지 않는다. 기다리는 상황은 대화 아래 안내가 따로 보여준다.
  const visible = useDetailVisible();
  const waiting = visible && Boolean(chat.rate_limit_waiting);
  useEffect(() => {
    let active = true;
    const load = (): void => { void quickApi(`/chats/${chat.id}/limit-handover`).then((data) => { if (active) setHandover(data.handover ?? null); }).catch(() => undefined); };
    load();
    const timer = waiting ? window.setInterval(() => { if (document.visibilityState !== "hidden") load(); }, REFRESH_MS) : undefined;
    return () => { active = false; window.clearInterval(timer); };
  }, [chat.id, chat.status, waiting]);
  return [handover, setHandover];
}

// 한도에 걸렸을 때 다른 계정이나 AI로 이어갈지 채팅마다 정한다(#234).
export function LimitHandoverToggle({ chat, targets }: { chat: Json; targets: ContinueTarget[] }): React.ReactElement | null {
  const [handover, setHandover] = useLimitHandover(chat);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  if (!handover || !targets.length) return null;
  const enabled = Boolean(handover.enabled);
  const selected = targets.find((target) => target.provider === handover.provider && (target.accountId === null || target.accountId === handover.accountId));

  async function save(nextEnabled: boolean, target: ContinueTarget | undefined): Promise<void> {
    setSaving(true); setError("");
    try {
      const data = await api(`/chats/${chat.id}/limit-handover`, { method: "PUT", body: JSON.stringify({ enabled: nextEnabled, provider: target?.provider ?? null, accountId: target?.accountId ?? null }) });
      setHandover(data.handover);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("바꾸지 못했습니다."));
    } finally { setSaving(false); }
  }
  return <section><h3>{t("한도에 걸리면")}</h3>
    <label className="chat-detail-switch"><input type="checkbox" role="switch" checked={enabled} disabled={saving} onChange={() => void save(!enabled, selected)} />{t("다른 계정이나 AI로 이어가기")}</label>
    <label className="limit-handover-target">{t("이어갈 곳")}<select value={selected?.key ?? ""} disabled={saving} onChange={(event) => void save(enabled, targets.find((target) => target.key === event.target.value))}>
      <option value="">{t("알아서 고르기")}</option>
      {targets.map((target) => <option key={target.key} value={target.key}>{target.label}</option>)}
    </select></label>
    <p>{enabled ? t("새 채팅에서 이어가고 이 채팅은 멈춥니다. 대화는 그대로 남습니다.") : t("켜면 새 채팅을 열어 지난 대화와 남은 작업을 넘깁니다.")}</p>
    {enabled && handover.waiting && handover.detail && <p role="status">{serverLabel(handover.detail, handover.detailText)}</p>}
    {error && <p className="chat-detail-error" role="alert">{error}</p>}
  </section>;
}

// 한도로 멈춘 채팅에서 어디로 넘어갔는지, 왜 아직 기다리는지 알려준다.
export function LimitHandoverNotice({ chat, onOpenChat }: { chat: Json; onOpenChat: (chatId: number) => void }): React.ReactElement | null {
  const [handover] = useLimitHandover(chat);
  if (!handover) return null;
  if (chat.status === "stopped" && handover.next) return <div className="limit-handover-notice" role="status">
    <span>{t("한도에 걸려 {name} 채팅 #{id}에서 이어갑니다.", { name: handover.next.label, id: handover.next.chatId })}</span>
    <button type="button" onClick={() => onOpenChat(Number(handover.next.chatId))}>{t("열기")}</button>
  </div>;
  if (chat.rate_limit_waiting && handover.enabled) return <div className="limit-handover-notice" role="status"><span>{serverLabel(handover.detail, handover.detailText) || t("곧 다른 곳에서 이어갑니다.")}</span></div>;
  return null;
}
