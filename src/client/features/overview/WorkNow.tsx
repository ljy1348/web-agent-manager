import React from "react";
import { ApprovalCard } from "../../components/ApprovalCard";
import { chatActivity } from "../../lib/approvals";
import { elapsedLabel } from "../../lib/format";
import type { Json } from "../../types";
import type { OtherComputerChat } from "../../use-other-computer-chats";

interface Props {
  approvals: Json[];
  // 모든 프로젝트의 켜져 있는 채팅.
  activeChats: Json[];
  // 지금 보고 있지 않은 컴퓨터에서 열려 있는 채팅(#193).
  otherComputerChats: OtherComputerChat[];
  projects: Json[];
  providerLabel: (provider: string) => string;
  decide: (id: string, decision: string, answer?: string) => Promise<void>;
  openChat: (chatId: number) => void;
  openComputerChat: (nodeId: string | null, chatId: number) => void;
}

const ATTENTION_STATES = ["rate-limited", "error"];

// 답을 기다리는 요청을 맨 위에 두고, 그 아래에 지금 돌고 있는 채팅을 보여준다(#130).
export function WorkNow({ approvals, activeChats, otherComputerChats, projects, providerLabel, decide, openChat, openComputerChat }: Props): React.ReactElement {
  const pending = approvals.filter((item) => item.status === "pending");
  const projectName = (id: unknown): string => projects.find((item) => Number(item.id) === Number(id))?.name || "프로젝트";
  const rows = activeChats
    .map((chat) => ({ chat, activity: chatActivity(chat, pending) }))
    .filter(({ activity }) => ["working", "background"].includes(activity.className) || ATTENTION_STATES.includes(activity.className))
    .sort((left, right) => Number(ATTENTION_STATES.includes(right.activity.className)) - Number(ATTENTION_STATES.includes(left.activity.className)));
  const elsewhere = otherComputerChats.filter(({ activity }) => !["idle", "completed"].includes(activity.className));
  const idleCount = activeChats.filter((chat) => chatActivity(chat, pending).className === "idle").length + otherComputerChats.length - elsewhere.length;
  return <>
    {pending.length > 0 && <section className="dash-waiting" aria-label="답을 기다리는 요청">
      <h3>답을 기다리는 요청 <span>{pending.length}</span></h3>
      {pending.map((item) => <div className="dash-waiting-item" key={item.id}>
        <button type="button" className="dash-waiting-chat" title="채팅 열기" onClick={() => openChat(Number(item.chat_id))}>
          <strong>{item.chat_title || `채팅 #${item.chat_id}`}</strong>
          <small>{providerLabel(item.provider)} · {projectName(item.chat_project_id)}{elapsedLabel(item.created_at) && ` · ${elapsedLabel(item.created_at)} 기다림`}</small>
        </button>
        <ApprovalCard item={item} decide={decide} />
      </div>)}
    </section>}
    <section className="dash-section dash-now">
      <h3>지금 진행 중</h3>
      {rows.map(({ chat, activity }) => <button type="button" className="dash-now-row" key={chat.id} onClick={() => openChat(Number(chat.id))}>
        <span className={`active-chat-dot ${activity.className}`} aria-hidden="true" />
        <strong>{chat.title}</strong>
        <small>{providerLabel(chat.provider)} · {chat.project_name || projectName(chat.project_id)} · <span className={`activity-text ${activity.className}`}>{activity.label}</span></small>
      </button>)}
      {elsewhere.map(({ nodeId, computer, chat, activity }) => <button type="button" className="dash-now-row" key={`${nodeId ?? ""}:${chat.id}`} onClick={() => openComputerChat(nodeId, Number(chat.id))}>
        <span className={`active-chat-dot ${activity.className}`} aria-hidden="true" />
        <strong>{chat.title}</strong>
        <small>{providerLabel(chat.provider)} · {computer} · {chat.project_name || "프로젝트"} · <span className={`activity-text ${activity.className}`}>{activity.label}</span></small>
      </button>)}
      {!rows.length && !elsewhere.length && <p className="muted dash-empty">지금 돌고 있는 작업이 없습니다.</p>}
      {idleCount > 0 && <p className="muted dash-empty">쉬고 있는 채팅 {idleCount}개</p>}
    </section>
  </>;
}
