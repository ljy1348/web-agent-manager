import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { ContinueTarget } from "../../components/ContinueChatDialog";
import type { Json } from "../../types";
import { AssignmentPanel } from "./AssignmentPanel";
import { ChatSettingsTab } from "./ChatSettingsTab";
import { ChatStatusTab, type ChatStatusProps } from "./ChatStatusTab";
import { DETAIL_TABS, DetailTabList, DetailTabPanel, sortNotices, type DetailNotice, type DetailTab } from "./detail-tabs";
import { DeviceTestPanel } from "./DeviceTestPanel";
import { GoalPanel } from "./GoalPanel";
import { SecurityScanPanel } from "./SecurityScanPanel";
import { t } from "../../lib/i18n";

// 넓은 화면에서 상세 정보 칸을 채팅 옆에 늘 펼쳐 두는 최소 폭.
export const DETAIL_PANEL_DOCKED_QUERY = "(min-width: 1280px)";

// 미디어 조건이 지금 맞는지 알려 주고 창 크기가 바뀌면 다시 그린다.
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = (): void => setMatches(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return matches;
}

interface ChatDetailPanelProps extends ChatStatusProps {
  tab: DetailTab;
  onTab: (tab: DetailTab) => void;
  docked: boolean;
  onClose: () => void;
  // 관리자가 채팅의 설정을 바꾸면 목록을 다시 읽는다. 없으면 작업과 설정 탭을 숨긴다.
  onSettingsChanged?: () => Promise<void> | void;
  // 목표 평가를 맡길 수 있는 공급자 목록.
  providers: Json[];
  // 한도에 걸렸을 때 이어받을 수 있는 다른 계정과 AI.
  handoverTargets: ContinueTarget[];
}

// 작업 탭: 이 채팅에 일을 맡기고 진행을 본다.
function ChatWorkTab({ project, chat, providers, onOpenChat }: Pick<ChatDetailPanelProps, "project" | "chat" | "providers" | "onOpenChat">): React.ReactElement {
  const chatId = Number(chat.id);
  const running = chat.status === "running";
  return <React.Fragment key={chatId}>
    <AssignmentPanel chatId={chatId} projectId={Number(project.id)} running={running} providers={providers} onOpenChat={onOpenChat} />
    <SecurityScanPanel chatId={chatId} running={running} providers={providers} onOpenChat={onOpenChat} />
    {!project.projectless && <DeviceTestPanel chatId={chatId} />}
    {!project.projectless && <GoalPanel chatId={chatId} provider={chat.provider} running={running} providers={providers} onOpenChat={onOpenChat} />}
  </React.Fragment>;
}

// 채팅 옆(휴대폰은 아래에서 올라오는 창)에 상태, 맡긴 작업, 이 채팅의 설정을 탭으로 나눠 보여준다(#360).
export function ChatDetailPanel({ tab, onTab, docked, onClose, onSettingsChanged, providers, handoverTargets, ...status }: ChatDetailPanelProps): React.ReactElement {
  const { project, chat } = status;
  const [filled, setFilled] = useState<Record<DetailTab, boolean>>({ status: true, work: false, settings: false });
  const [reported, setReported] = useState<Record<string, DetailNotice>>({});
  const onFilled = useCallback((id: DetailTab, value: boolean) => setFilled((current) => current[id] === value ? current : { ...current, [id]: value }), []);
  const report = useCallback((title: string, notice: DetailNotice | null) => setReported((current) => {
    const { [title]: _previous, ...others } = current;
    return notice ? { ...others, [title]: notice } : others;
  }), []);
  const tabs = DETAIL_TABS.filter(([id]) => filled[id]);
  // 고른 탭에 보일 것이 없는 채팅에서는 상태를 보여주고, 다른 채팅으로 가면 고른 탭으로 돌아온다.
  const active = filled[tab] ? tab : "status";
  const notices = sortNotices(Object.values(reported));
  const panel = useRef<HTMLElement>(null);
  const target = useRef<DetailNotice | null>(null);
  // 탭을 옮기면 맨 위부터 보여주고, 알림을 눌러 왔으면 그 항목으로 간다.
  useLayoutEffect(() => {
    const section = target.current?.section.current;
    target.current = null;
    if (!panel.current) return;
    panel.current.scrollTop = section ? section.offsetTop - (panel.current.firstElementChild as HTMLElement).offsetHeight : 0;
    if (section) { section.tabIndex = -1; section.focus({ preventScroll: true }); }
  }, [active]);
  useEffect(() => {
    if (docked) return;
    const close = (event: KeyboardEvent): void => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [docked, onClose]);
  const contents: Record<DetailTab, React.ReactNode> = {
    status: <ChatStatusTab {...status} titled={tabs.length === 1} notices={notices.filter((notice) => notice.tab !== "status")} onOpenNotice={(notice) => { target.current = notice; onTab(notice.tab); }} />,
    work: onSettingsChanged && <ChatWorkTab project={project} chat={chat} providers={providers} onOpenChat={status.onOpenChat} />,
    settings: onSettingsChanged && <ChatSettingsTab project={project} chat={chat} handoverTargets={handoverTargets} onChanged={onSettingsChanged} onOpenSubagents={status.onOpenSubagents} />,
  };
  return <>
    {!docked && <button type="button" className="chat-detail-backdrop" aria-label={t("상세 정보 닫기")} onClick={onClose} />}
    <aside ref={panel} className={`chat-detail${docked ? "" : " floating"}`} aria-label={t("상세 정보")} {...(docked ? {} : { role: "dialog", "aria-modal": true })}>
      <div className={`chat-detail-head${tabs.length === 1 ? " plain" : ""}`}>
        {tabs.length > 1 && <DetailTabList tabs={tabs} active={active} notices={notices} onSelect={onTab} />}
        <button type="button" className="chat-detail-close" aria-label={docked ? t("상세 정보 접기") : t("닫기")} title={docked ? t("상세 정보 접기") : t("닫기")} onClick={onClose}><X size={18} aria-hidden="true" /></button>
      </div>
      {DETAIL_TABS.map(([id]) => <DetailTabPanel key={id} tab={id} active={active === id} labelled={tabs.length > 1} report={report} onFilled={onFilled}>{contents[id]}</DetailTabPanel>)}
    </aside>
  </>;
}
