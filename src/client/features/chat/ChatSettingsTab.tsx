import React, { useEffect, useRef, useState } from "react";
import { api, ApiError } from "../../api";
import type { ContinueTarget } from "../../components/ContinueChatDialog";
import type { Json } from "../../types";
import { ChatReviewModels } from "../settings/ReviewModels";
import { useDetailNotice, useDetailVisible } from "./detail-tabs";
import { LimitHandoverToggle } from "./LimitHandover";
import { PrWatchToggle } from "./PrWatchToggle";
import { quickApi } from "../../lib/detail-views";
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
  // 바로 위 카드와 같은 제목이면 제목을 되풀이하지 않는다.
  follows?: boolean;
  onChanged: () => Promise<void> | void;
  children?: React.ReactNode;
}

// 채팅마다 켜고 끄는 설정 한 칸. 누르면 바로 저장하고 채팅 목록을 다시 읽는다.
function ChatSwitch({ follows, title, label, description, enabled, path, risk, onChanged, children }: ChatSwitchProps): React.ReactElement {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const section = useDetailNotice(title, enabled && risk ? "risk" : null, risk, path);
  async function toggle(): Promise<void> {
    setSaving(true); setError("");
    try { await api(path, { method: "PUT", body: JSON.stringify({ enabled: !enabled }) }); await onChanged(); } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("바꾸지 못했습니다."));
    } finally { setSaving(false); }
  }
  return <section ref={section}>{!follows && <h3>{title}</h3>}
    <label className="chat-detail-switch"><input type="checkbox" role="switch" checked={enabled} disabled={saving} onChange={() => void toggle()} />{label}</label>
    <p>{description}</p>
    {error && <p className="chat-detail-error" role="alert">{error}</p>}
    {children}
  </section>;
}

const GRANTS_POLL_MS = 10_000;
interface ChatGrant { kind: "computer" | "shell" | "site" | "attached-site" | "folder"; target: string; name: string; brief?: boolean }

// 이 채팅에 계속 허용한 것을 보여 주고 하나씩 거둔다(#387). 없으면 보이지 않는다.
function ChatGrantList({ chatId }: { chatId: number }): React.ReactElement | null {
  const [grants, setGrants] = useState<ChatGrant[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const path = `/chats/${chatId}/grants`;
  const visible = useDetailVisible();
  // 먼저 보낸 조회가 늦게 와서, 방금 거둔 것을 다시 보이지 않게 센다.
  const turn = useRef(0);
  // 승인 카드에서 허용한 것도 보이게, 이 탭을 열 때와 보는 동안 다시 읽는다.
  useEffect(() => {
    if (!visible) return;
    let open = true; let timer = 0;
    // 앞 조회가 끝난 뒤에 다음을 예약한다. 느린 연결에서 겹치면 늦게 온 답과 오류를 모두 버리게 된다(#387).
    const load = async (): Promise<void> => {
      if (!document.hidden) {
        const mine = ++turn.current;
        const show = (next: ChatGrant[]): void => { if (mine === turn.current) { setGrants(next); setError(""); } };
        // 옛 버전의 컴퓨터에는 이 목록이 없다.
        await quickApi(path).then((data) => show(data.grants ?? []), (caught) => { if (caught instanceof ApiError && caught.status === 404) show([]); else if (mine === turn.current) setError(t("허용한 것을 읽지 못했습니다.")); });
      }
      if (open) timer = window.setTimeout(() => void load(), GRANTS_POLL_MS);
    };
    void load();
    return () => { open = false; turn.current += 1; window.clearTimeout(timer); };
  }, [path, visible]);
  const label = ({ kind, name, brief }: ChatGrant): string => kind === "computer" ? t("{name}에서 명령 실행", { name }) : kind === "shell" ? t("터미널 {number}에 입력", { number: name })
    : kind === "folder" ? t("폴더 {path}", { path: name }) : kind === "site" ? brief ? t("사이트 {site} (브라우저를 끌 때까지)", { site: name }) : t("사이트 {site}", { site: name }) : t("쓰던 브라우저의 사이트 {site} (연결을 끊을 때까지)", { site: name });
  async function revoke(grant: ChatGrant): Promise<void> {
    setBusy(true); setError("");
    try {
      const { grants: left } = await api(`${path}/revoke`, { method: "POST", body: JSON.stringify({ kind: grant.kind, target: grant.target }) });
      turn.current += 1; setGrants(left);
    } catch (caught) { setError(caught instanceof Error ? caught.message : t("바꾸지 못했습니다.")); } finally { setBusy(false); }
  }
  if (!grants.length && !error) return null;
  return <section><h3>{t("계속 허용한 것")}</h3>
    <ul className="chat-detail-grants">{grants.map((grant) => <li key={`${grant.kind} ${grant.target}`}><span>{label(grant)}</span>
      <button type="button" disabled={busy} aria-label={t("{name} 거두기", { name: label(grant) })} onClick={() => void revoke(grant)}>{t("거두기")}</button></li>)}</ul>
    {grants.length > 0 && <p>{t("거두면 다음부터 다시 묻습니다.")}</p>}
    {error && <p className="chat-detail-error" role="alert">{error}</p>}
  </section>;
}

interface OrchestrationPlace { id: string; name: string; problem: string | null; addable: boolean }

// 일을 나눠 받을 다른 컴퓨터와 빠진 이유를 보이고, 저장소가 없으면 바로 받아 등록한다(#417).
function OrchestrationPlaces({ chatId }: { chatId: number }): React.ReactElement | null {
  const [places, setPlaces] = useState<OrchestrationPlace[] | null>(null);
  const [adding, setAdding] = useState("");
  const [error, setError] = useState("");
  const path = `/chats/${chatId}/orchestration/computers`;
  const visible = useDetailVisible();
  const load = (open: () => boolean = () => true): Promise<void> => api(path).then((data) => { if (open()) setPlaces(data.computers ?? []); }, (caught) => {
    // 다른 컴퓨터의 채팅이면 그쪽이 옛 버전이라 이 목록이 없을 수 있다.
    if (open() && !(caught instanceof ApiError && caught.status === 404)) setError(t("다른 컴퓨터의 상태를 읽지 못했습니다."));
  });
  useEffect(() => {
    if (!visible) return;
    let open = true;
    void load(() => open);
    return () => { open = false; };
  }, [path, visible]);
  async function add(place: OrchestrationPlace): Promise<void> {
    setAdding(place.id); setError("");
    try { await api(`${path}/${encodeURIComponent(place.id)}`, { method: "POST" }); await load(); } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("바꾸지 못했습니다."));
    } finally { setAdding(""); }
  }
  if (!places?.length && !error) return null;
  return <>
    {places && places.length > 0 && <ul className="orchestration-places" aria-label={t("일을 나눠 받을 다른 컴퓨터")}>{places.map((place) => <li key={place.id}>
      <span>{place.name}<small>{place.problem ?? t("일을 나눠 받습니다.")}</small></span>
      {place.addable && <button type="button" disabled={Boolean(adding)} aria-label={t("{name}에 저장소 받기", { name: place.name })} onClick={() => void add(place)}>{adding === place.id ? t("받는 중…") : t("저장소 받기")}</button>}
    </li>)}</ul>}
    {error && <p className="chat-detail-error" role="alert">{error}</p>}
  </>;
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
    {/* AI가 브라우저에서 사이트를 묻지 않고 쓰게 한다. 결제는 묻는다(#394). */}
    <ChatSwitch title={t("AI 브라우저")} label={t("이 채팅은 사이트 조작 자동 허용")} enabled={Boolean(chat.browser_sites)} path={`/chats/${chatId}/browser-sites`} risk={t("사이트 자동 허용")} onChanged={onChanged}
      description={chat.browser_sites ? t("로그인한 사이트까지 묻지 않고 읽고 조작합니다. 글을 올리거나 지우는 것도 묻지 않습니다. 카드 정보 입력과 결제는 묻습니다.") : t("처음 쓰는 사이트마다 묻습니다. 모든 채팅에 허용하려면 앱 설정에서 켜세요.")} />
    {/* AI가 브라우저에서 결제까지 묻지 않고 하게 한다(#346). */}
    <ChatSwitch follows title={t("AI 브라우저")} label={t("이 채팅은 결제까지 자동 허용")} enabled={Boolean(chat.browser_auto)} path={`/chats/${chatId}/browser-auto`} risk={t("결제까지 자동 허용")} onChanged={onChanged}
      description={chat.browser_auto ? t("사이트 접속, 카드 정보 입력, 결제를 묻지 않고 합니다. 실제로 돈이 나갈 수 있습니다.") : t("처음 쓰는 사이트와 결제 단계에서만 묻습니다. 앱 설정에서 모든 채팅에 허용했으면 이 채팅도 묻지 않습니다.")} />
    <ChatGrantList chatId={chatId} />
    {/* 큰 작업을 여러 에이전트에게 나눠 맡긴다(#170). */}
    <ChatSwitch title={t("오케스트레이션")} label={t("큰 작업을 여러 에이전트에게 나눠 맡기기")} enabled={orchestrating} path={`/chats/${chatId}/orchestration`} onChanged={onChanged}
      description={orchestrating ? t("여러 계정의 한도를 함께 씁니다. 꺼도 하던 작업은 끝까지 합니다.") : t("켜면 에이전트가 큰 작업을 나눠 동시에 진행합니다.")}>
      {orchestrating && <OrchestrationPlaces chatId={chatId} />}
      {orchestrating && onOpenSubagents && <button type="button" className="chat-detail-more" onClick={onOpenSubagents}>{t("진행 상황 보기")}</button>}
    </ChatSwitch>
    {!delegated && <ChatReviewModels chatId={chatId} />}
    {!project.projectless && <PrWatchToggle chatId={chatId} />}
  </React.Fragment>;
}
