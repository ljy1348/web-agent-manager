import React, { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { t } from "../../lib/i18n";

// 상세 정보 창의 탭. 새 항목은 보기만 하는 것은 상태, 시작하고 멈추는 일은 작업, 켜고 끄는 것은 설정에 넣는다(#360).
export type DetailTab = "status" | "work" | "settings";
export const DETAIL_TABS: ReadonlyArray<readonly [DetailTab, string]> = [["status", t("상태")], ["work", t("작업||상세 정보 탭")], ["settings", t("설정")]];

// need: 사용자의 답을 기다림, working: 진행 중, risk: 켜 두면 위험한 설정. 앞에 있을수록 먼저 알린다.
const NOTICE_LABELS = { need: t("확인 필요"), working: t("진행 중"), risk: t("주의할 설정이 켜짐") };
const NOTICE_KINDS = Object.keys(NOTICE_LABELS) as NoticeKind[];
export type NoticeKind = keyof typeof NOTICE_LABELS;
export interface DetailNotice { tab: DetailTab; kind: NoticeKind; title: string; text: string; section: React.RefObject<HTMLElement | null> }
type ReportNotice = (title: string, notice: DetailNotice | null) => void;

const TabScopeContext = createContext<{ tab: DetailTab; visible: boolean; report: ReportNotice } | null>(null);

// 지금 보이는 탭 안에 있는지. 가려진 동안 필요 없는 조회를 쉬는 데 쓴다. 상세 정보 창 밖에서는 늘 참이다.
export function useDetailVisible(): boolean {
  return useContext(TabScopeContext)?.visible ?? true;
}

// 항목에서 다른 탭에도 알릴 것을 올린다. kind가 null이면 알리지 않는다. 돌려준 ref를 항목에 달면 알림을 눌렀을 때 그 자리로 간다.
// 제목이 같은 항목이 있으면 key로 구분한다.
export function useDetailNotice(title: string, kind: NoticeKind | null, text = "", key = title): React.RefObject<HTMLElement | null> {
  const section = useRef<HTMLElement>(null);
  const scope = useContext(TabScopeContext);
  const tab = scope?.tab;
  const report = scope?.report;
  useLayoutEffect(() => {
    if (!tab || !report || !kind) return;
    report(key, { tab, kind, title, text, section });
    return () => report(key, null);
  }, [tab, report, kind, title, text, key]);
  return section;
}

// 급한 것부터 줄 세운다. 내용이 바뀌어도 순서가 흔들리지 않게 이름으로 한 번 더 정한다.
export function sortNotices(notices: DetailNotice[]): DetailNotice[] {
  return [...notices].sort((left, right) => NOTICE_KINDS.indexOf(left.kind) - NOTICE_KINDS.indexOf(right.kind) || (left.title < right.title ? -1 : 1));
}

// 고른 탭을 기억한다. 채팅을 바꾸거나 새로고침해도 유지하고, 앱을 새로 열면 상태부터 보여준다.
export function useDetailTab(): [DetailTab, (tab: DetailTab) => void] {
  const key = "web_agent_manager_detail_tab";
  const [tab, setTab] = useState<DetailTab>(() => DETAIL_TABS.find(([id]) => id === sessionStorage.getItem(key))?.[0] ?? "status");
  return [tab, (next) => { sessionStorage.setItem(key, next); setTab(next); }];
}

// 알릴 것이 있다는 작은 점. 색을 못 보는 사람을 위해 뜻을 글로도 남긴다.
export function NoticeMark({ kind }: { kind: NoticeKind }): React.ReactElement {
  return <><i className={`chat-detail-mark ${kind}`} aria-hidden="true" /><span className="sr-only"> {NOTICE_LABELS[kind]}</span></>;
}

// 화살표와 Home, End로 옮겨 다니는 탭 줄
export function DetailTabList({ tabs, active, notices, onSelect }: { tabs: typeof DETAIL_TABS; active: DetailTab; notices: DetailNotice[]; onSelect: (tab: DetailTab) => void }): React.ReactElement {
  const move = (event: React.KeyboardEvent<HTMLElement>): void => {
    const index = tabs.findIndex(([id]) => id === active);
    const next = { ArrowLeft: (index - 1 + tabs.length) % tabs.length, ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault(); onSelect(tabs[next][0]);
    event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[next].focus();
  };
  return <div className="git-tabs chat-detail-tabs" role="tablist" aria-label={t("상세 정보 탭")} onKeyDown={move}>{tabs.map(([id, label]) => {
    const kind = NOTICE_KINDS.find((item) => notices.some((notice) => notice.tab === id && notice.kind === item));
    return <button key={id} id={`chat-detail-tab-${id}`} type="button" role="tab" aria-selected={active === id} aria-controls={`chat-detail-${id}`} tabIndex={active === id ? 0 : -1} className={active === id ? "active" : ""} onClick={() => onSelect(id)}>{label}{kind && <NoticeMark kind={kind} />}</button>;
  })}</div>;
}

// 탭 하나의 내용. 입력하던 글이 남도록 가려도 지우지 않고, 보일 항목이 있는지 부모에게 알려 빈 탭을 숨기게 한다.
export function DetailTabPanel({ tab, active, labelled, report, onFilled, children }: { tab: DetailTab; active: boolean; labelled: boolean; report: ReportNotice; onFilled: (tab: DetailTab, filled: boolean) => void; children: React.ReactNode }): React.ReactElement {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // 항목은 서버의 답을 받은 뒤에 스스로 나타나거나 숨으므로, 그려진 결과를 지켜본다.
    const check = (): void => onFilled(tab, panel.current!.childElementCount > 0);
    const observer = new MutationObserver(check);
    check(); observer.observe(panel.current!, { childList: true });
    return () => observer.disconnect();
  }, [tab, onFilled]);
  const scope = useMemo(() => ({ tab, visible: active, report }), [tab, active, report]);
  return <div ref={panel} id={`chat-detail-${tab}`} className={`chat-detail-panel chat-detail-${tab}`} hidden={!active} {...(labelled ? { role: "tabpanel", "aria-labelledby": `chat-detail-tab-${tab}` } : {})}>
    <TabScopeContext value={scope}>{children}</TabScopeContext>
  </div>;
}
