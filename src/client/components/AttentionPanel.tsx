import React from "react";
import { X } from "lucide-react";
import { elapsedLabel } from "../lib/format";
import { t } from "../lib/i18n";
import type { ChatActivity, Json } from "../types";
import { ApprovalCard } from "./ApprovalCard";

// 어느 컴퓨터의 요청인지까지 담은 권한 요청. 컴퓨터가 하나뿐이면 computer는 비운다.
export interface AttentionRequest { nodeId: string | null; computer: string; project: string; provider: string; item: Json }
// 요청은 아니지만 사람이 봐야 하는 채팅(한도 대기, 오류).
export interface AttentionAlert { nodeId: string | null; computer: string; provider: string; chat: Json; activity: ChatActivity }
export type DecideOn = (nodeId: string | null, id: string, decision: string, answer?: string) => Promise<void>;
export type OpenChatOn = (nodeId: string | null, chatId: number) => void;

// 모든 컴퓨터의 권한 요청을 그 자리에서 답할 수 있게 보여준다(#297). 답은 요청이 온 컴퓨터로 보낸다.
export function AttentionRequests({ requests, decide, openChat }: { requests: AttentionRequest[]; decide: DecideOn; openChat: OpenChatOn }): React.ReactElement {
  return <>{requests.map(({ nodeId, computer, project, provider, item }) => {
    const waited = elapsedLabel(item.created_at);
    return <div className="dash-waiting-item" key={`${nodeId ?? ""}:${item.id}`}>
      <button type="button" className="dash-waiting-chat" title={t("채팅 열기")} onClick={() => openChat(nodeId, Number(item.chat_id))}>
        <strong>{item.chat_title || t("채팅 #{id}", { id: String(item.chat_id) })}</strong>
        <small>{[provider, computer, project, item.status === "expired" ? t("제때 답하지 못함") : waited && t("{time} 기다림", { time: waited })].filter(Boolean).join(" · ")}</small>
      </button>
      <ApprovalCard item={item} decide={(id, decision, answer) => decide(nodeId, id, decision, answer)} />
    </div>;
  })}</>;
}

// 위쪽 메뉴와 휴대폰 채팅 화면에서 여는 '답변 필요' 창(#297).
export function AttentionPanel({ requests, alerts, decide, openChat, onClose }: {
  requests: AttentionRequest[]; alerts: AttentionAlert[]; decide: DecideOn; openChat: OpenChatOn; onClose: () => void;
}): React.ReactElement {
  return <>
    <button type="button" className="attention-backdrop" aria-label={t("답변 필요 닫기")} onClick={onClose} />
    <section className="attention-panel" role="dialog" aria-modal="true" aria-label={t("답변 필요")} onKeyDown={(event) => { if (event.key === "Escape") onClose(); }}>
      <header><h2>{t("답변 필요")} <span>{requests.length + alerts.length}</span></h2>
        <button type="button" autoFocus aria-label={t("닫기")} onClick={onClose}><X size={20} aria-hidden="true" /></button></header>
      <div className="attention-body dash-waiting">
        <AttentionRequests requests={requests} decide={decide} openChat={openChat} />
        {alerts.map(({ nodeId, computer, provider, chat, activity }) => <div className="dash-waiting-item" key={`${nodeId ?? ""}:chat:${chat.id}`}>
          <button type="button" className="dash-waiting-chat" title={t("채팅 열기")} onClick={() => openChat(nodeId, Number(chat.id))}>
            <strong>{chat.title}</strong>
            <small>{[provider, computer, chat.project_name].filter(Boolean).join(" · ")} · <span className={`activity-text ${activity.className}`}>{activity.label}</span></small>
          </button>
        </div>)}
      </div>
    </section>
  </>;
}
