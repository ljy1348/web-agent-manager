import React, { useState } from "react";
import { api } from "../../api";
import type { ContinueTarget } from "../../components/ContinueChatDialog";
import type { Json } from "../../types";
import { ChatReviewModels } from "../settings/ReviewModels";
import { useDetailNotice } from "./detail-tabs";
import { LimitHandoverToggle } from "./LimitHandover";
import { PrWatchToggle } from "./PrWatchToggle";
import { t } from "../../lib/i18n";

interface ChatSwitchProps {
  title: string;
  label: string;
  description: string;
  enabled: boolean;
  // 켜고 끈 값을 저장할 주소
  path: string;
  // 켜 두면 위험한 설정일 때, 상태 탭에 보일 짧은 말
  risk?: string;
  onChanged: () => Promise<void> | void;
  children?: React.ReactNode;
}

// 채팅마다 켜고 끄는 설정 한 칸. 누르면 바로 저장하고 채팅 목록을 다시 읽는다.
function ChatSwitch({ title, label, description, enabled, path, risk, onChanged, children }: ChatSwitchProps): React.ReactElement {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const section = useDetailNotice(title, enabled && risk ? "risk" : null, risk);
  async function toggle(): Promise<void> {
    setSaving(true); setError("");
    try { await api(path, { method: "PUT", body: JSON.stringify({ enabled: !enabled }) }); await onChanged(); } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("바꾸지 못했습니다."));
    } finally { setSaving(false); }
  }
  return <section ref={section}><h3>{title}</h3>
    <label className="chat-detail-switch"><input type="checkbox" role="switch" checked={enabled} disabled={saving} onChange={() => void toggle()} />{label}</label>
    <p>{description}</p>
    {error && <p className="chat-detail-error" role="alert">{error}</p>}
    {children}
  </section>;
}

interface ChatSettingsTabProps {
  project: Json;
  chat: Json;
  handoverTargets: ContinueTarget[];
  onChanged: () => Promise<void> | void;
  onOpenSubagents?: () => void;
}

// 설정 탭: 이 채팅에만 적용되는 것을 켜고 끈다.
export function ChatSettingsTab({ project, chat, handoverTargets, onChanged, onOpenSubagents }: ChatSettingsTabProps): React.ReactElement {
  const chatId = Number(chat.id);
  const delegated = chat.origin === "delegation";
  const orchestrating = Boolean(chat.orchestration_enabled);
  // 채팅을 바꾸면 저장 중 표시와 오류가 따라가지 않게 모두 새로 만든다.
  return <React.Fragment key={chatId}>
    {!delegated && <LimitHandoverToggle chat={chat} targets={handoverTargets} />}
    {/* 작업 폴더 밖의 파일을 묻지 않고 쓰게 한다(#293). */}
    <ChatSwitch title={t("작업 폴더 밖 접근")} label={t("이 채팅은 모든 폴더 항상 허용")} enabled={Boolean(chat.allow_outside)} path={`/chats/${chatId}/outside-access`} risk={t("모든 폴더 허용")} onChanged={onChanged}
      description={chat.allow_outside ? t("다른 폴더의 파일도 묻지 않고 읽고 고칩니다.") : t("새 폴더에 접근할 때마다 묻습니다. 모든 채팅에 허용하려면 앱 설정에서 켜세요.")} />
    {/* AI가 브라우저에서 결제까지 묻지 않고 하게 한다(#346). */}
    <ChatSwitch title={t("AI 브라우저")} label={t("이 채팅은 결제까지 자동 허용")} enabled={Boolean(chat.browser_auto)} path={`/chats/${chatId}/browser-auto`} risk={t("결제까지 자동 허용")} onChanged={onChanged}
      description={chat.browser_auto ? t("사이트 접속, 카드 정보 입력, 결제를 묻지 않고 합니다. 실제로 돈이 나갈 수 있습니다.") : t("처음 쓰는 사이트와 결제 단계에서만 묻습니다. 앱 설정에서 모든 채팅에 허용했으면 이 채팅도 묻지 않습니다.")} />
    {/* 큰 작업을 여러 에이전트에게 나눠 맡긴다(#170). */}
    <ChatSwitch title={t("오케스트레이션")} label={t("큰 작업을 여러 에이전트에게 나눠 맡기기")} enabled={orchestrating} path={`/chats/${chatId}/orchestration`} onChanged={onChanged}
      description={orchestrating ? t("여러 계정의 한도를 함께 씁니다. 꺼도 하던 작업은 끝까지 합니다.") : t("켜면 에이전트가 큰 작업을 나눠 동시에 진행합니다.")}>
      {orchestrating && onOpenSubagents && <button type="button" className="chat-detail-more" onClick={onOpenSubagents}>{t("진행 상황 보기")}</button>}
    </ChatSwitch>
    {!delegated && <ChatReviewModels chatId={chatId} />}
    {!project.projectless && <PrWatchToggle chatId={chatId} />}
  </React.Fragment>;
}
