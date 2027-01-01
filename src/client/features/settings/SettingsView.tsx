import { APPROVAL_WAIT_CHOICES } from "../../../shared/approval-wait";
import { canManage } from "../../../shared/computer-status";
import { PROVIDER_OPTIONS } from "../../../shared/providers";
import type { TestAccessState } from "../../../shared/test-access";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Bell, Bug, ChevronLeft, ChevronRight, CircleArrowUp, DatabaseBackup, FastForward, Fingerprint, FlaskConical, FolderInput, FolderSync, Gauge, KeyRound, Languages, LockKeyhole, MessageSquare, Network, Power, Radar, Radio, ScanSearch, ScrollText, ShieldAlert, ShieldCheck, SlidersHorizontal, Smartphone, SquareTerminal, Ticket, Timer, Webhook, type LucideIcon, Route } from "lucide-react";
import { api, getActiveFederationNode, requestReauthentication } from "../../api";
import { copyAndReport } from "../../lib/clipboard";
import { biometricStatus, enrollBiometric, removeBiometric } from "../../lib/biometric";
import { useDialogHistory } from "../../lib/dialog-history";
import { formatDate, serverLabel, serverLabels, t, TRANSLATION_READY } from "../../lib/i18n";
import { withNodes } from "../../lib/text-nodes";
import { LanguageCard } from "./LanguageCard";
import { ReviewModelsCard } from "./ReviewModels";
import { WorkRoutingCard } from "./WorkRoutingCard";
import { MessengerSettingsCard } from "./MessengerSettingsCard";
import { FederationSettingsCard, type ConnectedComputer } from "../federation/FederationSettingsCard";
import { AppUpdateCard } from "../../components/AppUpdate";
import { ProblemReportCard } from "./ProblemReportCard";
import { SecurityCheckCard } from "./SecurityCheckCard";
import { ComputerStatusPanel } from "../federation/ComputerStatusPanel";
import { WatchPanel } from "../watch/WatchPanel";
import { ServerLogCard } from "./ServerLogCard";
import { ProviderSettingsCard } from "./ProviderSettingsCard";
import { ComputerScopePicker, useComputerApi, useComputerScope, useComputerUrl } from "../../computer-scope";
import { ProjectTransferCard } from "./ProjectTransferCard";
import { CredentialSyncCard } from "./CredentialSyncCard";
import "./settings-layout.css";
import type { Json } from "../../types";

interface SettingsViewProps {
  user: Json;
  slack: Json;
  ntfy: Json;
  notificationPermission: NotificationPermission;
  notificationsSupported: boolean;
  temporary: boolean;
  onEnableNotifications(): Promise<void>;
  onOpenCliAuth(): void;
  onSignedOut(): void;
  connectedComputers: ConnectedComputer[];
  onOpenChat: (nodeId: string | null, chatId: number) => void;
  focusedComputer: string | null;
  onComputerFocused: () => void;
  // 웹사이트·백업 알림을 눌러 들어왔을 때 보일 컴퓨터(#278).
  focusedWatch: { nodeId: string | null } | null;
  onWatchFocused: () => void;
  refreshConnectedComputers(): Promise<void>;
  // 공급자 사용 여부를 바꾼 뒤 상위 화면의 공급자·사용량 목록을 다시 읽는다(#194).
  onProvidersChanged(): Promise<void>;
  // 설치할 수 있는 새 버전이 있으면 목록에 표시한다(#118).
  updateAvailable: boolean;
  // 정식 업데이트 없이 시험용 프리뷰만 있을 때는 다른 말로 표시한다(#319).
  previewAvailable: boolean;
}

// 설정 1단계 목록의 항목. render가 있으면 2단계 상세로 열고, onOpen만 있으면 바로 실행한다.
interface SettingsItem {
  id: string;
  group: "account" | "alerts" | "operations" | "advanced";
  title: string;
  description: string;
  icon: LucideIcon;
  status?: { label: string; ready: boolean };
  render?: () => React.ReactElement;
  onOpen?: () => void;
}

const SETTINGS_GROUPS: SettingsItem["group"][] = ["account", "alerts", "operations", "advanced"];

// 설정 묶음의 이름.
function groupLabel(group: SettingsItem["group"]): string {
  return { account: t("계정·보안"), alerts: t("알림"), operations: t("운영"), advanced: t("고급") }[group];
}

// 설정이 목록↔상세 전환 방식(모바일 폭)인지 화면 크기 변화에 맞춰 알려준다.
function useNarrowSettings(): boolean {
  const query = "(max-width: 700px)";
  const [narrow, setNarrow] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setNarrow(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return narrow;
}

interface WebSession {
  id: number;
  current: boolean;
  mobileTrusted: boolean;
  deviceLabel?: string | null;
  lastSeenAt: string;
  expiresAt: string;
}

export function sessionTime(value: string): string {
  const normalized = /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? value : `${value.replace(" ", "T")}Z`;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? formatDate(parsed, { dateStyle: "short", timeStyle: "short" }) : value;
}

// Android 앱에서 이 기기의 지문 본인 확인을 등록·해제한다. 브리지가 없는 브라우저에서는 그리지 않는다.
function BiometricSettings(): React.ReactElement | null {
  const [state, setState] = useState<{ deviceBound: boolean; enrolled: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => { void biometricStatus().then(setState); }, []);
  if (!state) return null;
  async function run(action: () => Promise<void>, done: string, enrolled: boolean): Promise<void> {
    setBusy(true); setMessage("");
    try { await action(); setState((current) => current && { ...current, enrolled }); setMessage(done); }
    catch (error: any) { setMessage(error?.message || t("지문 본인 확인 설정에 실패했습니다.")); }
    finally { setBusy(false); }
  }
  return <div className="slack-settings-form password-change-form">
    <strong><Fingerprint size={15} aria-hidden="true" /> {t("지문 본인 확인")}</strong>
    <span className="muted idle-note">{!state.deviceBound
      ? t("앱 기기 인증으로 연결된 세션에서만 등록할 수 있습니다. 설정 톱니의 이 기기 앱 인증을 먼저 해주세요.")
      : state.enrolled ? t("등록됨 · 중요 작업 본인 확인을 비밀번호 대신 지문으로 할 수 있습니다.") : t("등록하면 중요 작업 본인 확인을 지문으로 할 수 있습니다. 등록할 때 비밀번호로 한 번 확인합니다.")}</span>
    {state.deviceBound && <div className="slack-settings-actions">{state.enrolled
      ? <button type="button" disabled={busy} onClick={() => void run(removeBiometric, t("지문 본인 확인을 해제했습니다."), false)}>{busy ? t("해제 중…") : t("지문 해제")}</button>
      : <button type="button" className="primary" disabled={busy} onClick={() => void run(enrollBiometric, t("지문 본인 확인을 등록했습니다."), true)}>{busy ? t("등록 중…") : t("지문 등록")}</button>}</div>}
    {message && <span className="muted idle-note" role="status">{message}</span>}
  </div>;
}

// 비밀번호 없이 로그인할 수 있는 앱 기기를 보여주고 해제한다. 등록한 기기가 없으면 그리지 않는다.
function TrustedDevices({ revision }: { revision: number }): React.ReactElement | null {
  const [devices, setDevices] = useState<Array<{ id: string; label: string | null; createdAt: string; lastUsedAt: string | null }>>([]);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  useEffect(() => {
    let active = true;
    // 관리자가 아니면 기기를 등록할 수 없어 목록도 없다.
    void api("/mobile/trust/devices").then((data) => { if (active) setDevices(data.devices || []); }).catch(() => undefined);
    return () => { active = false; };
  }, [revision]);
  async function revoke(device: { id: string; label: string | null }): Promise<void> {
    if (!window.confirm(t("{device}의 앱 인증을 해제할까요?\n다시 쓰려면 내부망에서 앱 인증을 새로 해야 합니다.", { device: device.label || t("이름 없는 기기") }))) return;
    setBusy(device.id); setMessage("");
    try {
      await api("/mobile/trust", { method: "DELETE", body: JSON.stringify({ deviceId: device.id }) });
      setDevices((current) => current.filter((item) => item.id !== device.id));
      setMessage(t("앱 인증을 해제했습니다."));
    } catch (error: any) { setMessage(error?.message || t("앱 인증을 해제하지 못했습니다.")); }
    finally { setBusy(""); }
  }
  if (!devices.length && !message) return null;
  return <div className="session-security-list" aria-label={t("앱 인증 기기 목록")}>
    <strong>{t("앱 인증 기기")}</strong>
    {devices.map((device) => <div className="session-security-row" key={device.id}><span><strong>{device.label || t("이름 없는 기기")}</strong><small>{device.lastUsedAt ? t("최근 사용 {time}", { time: sessionTime(device.lastUsedAt) }) : t("등록 {time}", { time: sessionTime(device.createdAt) })}</small></span><button type="button" disabled={busy === device.id} onClick={() => void revoke(device)}>{busy === device.id ? t("해제 중…") : t("해제")}</button></div>)}
    {message && <span className="muted" role="status">{message}</span>}
  </div>;
}

// 현재 계정의 로그인 세션과 비밀번호를 운영 권한과 독립적으로 관리한다.
function SessionSecurityCard({ temporary, onSignedOut }: { temporary: boolean; onSignedOut(): void }): React.ReactElement {
  const [sessions, setSessions] = useState<WebSession[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [revoking, setRevoking] = useState(false);
  const [changing, setChanging] = useState(false);
  const [reauthenticating, setReauthenticating] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [reauthPassword, setReauthPassword] = useState("");
  const [reauthCode, setReauthCode] = useState("");
  const [status, setStatus] = useState("");
  const [deviceRevision, setDeviceRevision] = useState(0);
  useEffect(() => {
    let active = true;
    void api("/auth/sessions")
      .then((data) => { if (active) { setSessions(data.sessions || []); setHasMore(!!data.hasMore); } })
      .catch((error: any) => { if (active) setStatus(error?.message || t("세션을 불러오지 못했습니다.")); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  async function revokeOthers(): Promise<void> {
    setRevoking(true); setStatus(t("다른 세션을 로그아웃하는 중…"));
    try {
      const data = await api("/auth/sessions/revoke-others", { method: "POST" });
      setSessions((current) => current.filter((session) => session.current));
      setHasMore(false);
      setDeviceRevision((current) => current + 1);
      const count = Number(data.revokedCount) || 0;
      setStatus(data.revokedDevices ? t("다른 세션 {count}개를 로그아웃하고 앱 인증 기기 {devices}대를 해제했습니다.", { count, devices: data.revokedDevices }) : t("다른 세션 {count}개를 로그아웃했습니다.", { count }));
    } catch (error: any) { setStatus(error?.message || t("세션 로그아웃에 실패했습니다.")); }
    finally { setRevoking(false); }
  }
  async function changePassword(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (newPassword !== confirmPassword) { setStatus(t("새 비밀번호 확인이 일치하지 않습니다.")); return; }
    if (newPassword.length < 12 || newPassword.length > 256) { setStatus(t("새 비밀번호는 12~256자여야 합니다.")); return; }
    setChanging(true); setStatus(t("비밀번호를 변경하고 모든 세션을 로그아웃하는 중…"));
    try {
      await api("/auth/password", { method: "POST", body: JSON.stringify({ currentPassword, newPassword }) });
      setCurrentPassword(""); setNewPassword(""); setConfirmPassword("");
      onSignedOut();
    } catch (error: any) { setStatus(error?.message || t("비밀번호 변경에 실패했습니다.")); }
    finally { setChanging(false); }
  }
  async function reauthenticate(event: React.FormEvent): Promise<void> {
    event.preventDefault(); setReauthenticating(true); setStatus(t("본인 확인 중…"));
    try {
      const data = await api("/auth/reauth", { method: "POST", body: JSON.stringify({ currentPassword: reauthPassword, code: reauthCode }) });
      setReauthPassword(""); setReauthCode("");
      setStatus(t("본인 확인을 완료했습니다. {time}까지 중요 작업을 실행할 수 있습니다.", { time: sessionTime(data.validUntil) }));
    } catch (error: any) { setStatus(error?.message || t("본인 확인에 실패했습니다.")); }
    finally { setReauthenticating(false); }
  }
  const otherCount = sessions.filter((session) => !session.current).length;
  return <article className="card session-security-card"><div className="card-top"><span>{t("로그인 보안")}</span><span className="settings-status ready">{t("보호됨")}</span></div>
    <div className="settings-card-copy"><ShieldCheck size={22} aria-hidden="true" /><p>{t("현재 계정의 로그인 세션을 확인하고, 필요하면 다른 기기나 브라우저의 세션을 모두 끊습니다.")}</p></div>
    <div className="session-security-list" aria-label={t("로그인 세션 목록")}>
      {loading && <span className="muted">{t("세션을 확인하는 중…")}</span>}
      {!loading && sessions.map((session) => <div className="session-security-row" key={session.id}><span><strong>{session.current ? t("현재 세션") : session.deviceLabel || t("다른 브라우저")}</strong><small>{session.mobileTrusted ? `${t("신뢰 기기")} · ` : ""}{t("최근 활동 {time}", { time: sessionTime(session.lastSeenAt) })}</small></span>{session.current && <i>{t("현재")}</i>}</div>)}
      {!loading && sessions.length === 0 && <span className="muted">{t("활성 세션이 없습니다.")}</span>}
      {hasMore && <small className="muted">{t("최근 세션 100개만 표시합니다.")}</small>}
    </div>
    {!temporary && <><TrustedDevices revision={deviceRevision} />
      <div className="slack-settings-actions"><button type="button" disabled={revoking || otherCount === 0} onClick={() => void revokeOthers()}>{revoking ? t("로그아웃 중…") : `${t("다른 세션 로그아웃")}${otherCount ? ` (${otherCount})` : ""}`}</button></div>
      <BiometricSettings />
      <details className="settings-disclosure"><summary><span><strong>{t("중요 작업 본인 확인")}</strong><small>{t("삭제·CLI 업데이트·프로세스 종료 전에 미리 확인해 둡니다.")}</small></span></summary>
      <form className="slack-settings-form password-change-form" onSubmit={reauthenticate}>
        <span className="muted idle-note">{t("MFA를 사용 중이면 코드도 입력하세요.")}</span>
        <label>{t("재인증 비밀번호")}<input type="password" autoComplete="current-password" value={reauthPassword} onChange={(event) => setReauthPassword(event.target.value)} required /></label>
        <label>{t("재인증 MFA 코드 (사용 중인 경우)")}<input autoComplete="one-time-code" maxLength={64} value={reauthCode} onChange={(event) => setReauthCode(event.target.value.slice(0, 64))} /></label>
        <div className="slack-settings-actions"><button className="primary" disabled={reauthenticating}>{reauthenticating ? t("확인 중…") : t("중요 작업 본인 확인")}</button></div>
      </form></details>
      <details className="settings-disclosure"><summary><span><strong>{t("비밀번호 변경")}</strong><small>{t("변경하면 모든 기기에서 로그아웃되고 앱 인증도 해제됩니다.")}</small></span></summary>
      <form className="slack-settings-form password-change-form" onSubmit={changePassword}>
        <label>{t("현재 비밀번호")}<input type="password" autoComplete="current-password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} required /></label>
        <label>{t("새 비밀번호")}<input type="password" autoComplete="new-password" minLength={12} maxLength={256} value={newPassword} onChange={(event) => setNewPassword(event.target.value)} required /></label>
        <label>{t("새 비밀번호 확인")}<input type="password" autoComplete="new-password" minLength={12} maxLength={256} value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} required /></label>
        <div className="slack-settings-actions"><button className="primary" disabled={changing}>{changing ? t("변경 중…") : t("비밀번호 변경·전체 로그아웃")}</button></div>
      </form></details></>}
    {temporary && <p className="muted idle-note">{t("임시 로그인에서는 세션과 비밀번호를 변경할 수 없습니다.")}</p>}
    {status && <span className="attachment-status" aria-live="polite">{status}</span>}
  </article>;
}

// 표준 인증 앱과 호환되는 TOTP를 등록하고 일회용 복구 코드를 한 번만 표시한다.
function MfaSettingsCard({ onSignedOut }: { onSignedOut(): void }): React.ReactElement {
  const [info, setInfo] = useState<{ enabled: boolean; recoveryCodesRemaining: number } | null>(null);
  const [setup, setSetup] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [currentPassword, setCurrentPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => { void api("/auth/mfa").then((data) => setInfo(data)).catch((error: any) => setMessage(error?.message || t("MFA 상태를 불러오지 못했습니다."))); }, []);
  async function begin(event: React.FormEvent): Promise<void> {
    event.preventDefault(); setBusy(true); setMessage(t("등록 정보를 만드는 중…"));
    try { const data = await api("/auth/mfa/setup", { method: "POST", body: JSON.stringify({ currentPassword }) }); setSetup(data); setCurrentPassword(""); setMessage(t("인증 앱에 아래 키를 등록하고 생성된 6자리 코드를 확인하세요.")); }
    catch (error: any) { setMessage(error?.message || t("MFA 등록을 시작하지 못했습니다.")); } finally { setBusy(false); }
  }
  async function confirm(event: React.FormEvent): Promise<void> {
    event.preventDefault(); setBusy(true); setMessage(t("인증 코드를 확인하는 중…"));
    try { const data = await api("/auth/mfa/confirm", { method: "POST", body: JSON.stringify({ code }) }); setRecoveryCodes(data.recoveryCodes || []); setInfo({ enabled: true, recoveryCodesRemaining: (data.recoveryCodes || []).length }); setSetup(null); setCode(""); setMessage(t("MFA를 켰습니다. 복구 코드는 이 화면에서 한 번만 확인할 수 있습니다.")); }
    catch (error: any) { setMessage(error?.message || t("인증 코드 확인에 실패했습니다.")); } finally { setBusy(false); }
  }
  async function disable(event: React.FormEvent): Promise<void> {
    event.preventDefault(); setBusy(true); setMessage(t("MFA를 해제하고 모든 세션을 로그아웃하는 중…"));
    try { await api("/auth/mfa/disable", { method: "POST", body: JSON.stringify({ currentPassword, code }) }); onSignedOut(); }
    catch (error: any) { setMessage(error?.message || t("MFA 해제에 실패했습니다.")); } finally { setBusy(false); }
  }
  function copyRecoveryCodes(): void { void copyAndReport(recoveryCodes.join("\n"), t("복구 코드를 복사했습니다. 안전한 곳에 별도로 보관하세요."), setMessage); }
  return <article className="card mfa-settings-card"><div className="card-top"><span>{t("2단계 인증")}</span><span className={`settings-status ${info?.enabled ? "ready" : ""}`}>{info === null ? t("확인 중") : info.enabled ? t("사용 중") : t("꺼짐")}</span></div>
    <p className="muted one-time-login-description">{t("인증 앱의 30초 TOTP 코드로 비밀번호 로그인을 한 번 더 확인합니다.")}</p>
    {recoveryCodes.length > 0 && <div className="mfa-recovery-codes" aria-label={t("MFA 복구 코드")}><strong>{t("복구 코드")}</strong><code>{recoveryCodes.join("\n")}</code><button type="button" onClick={copyRecoveryCodes}>{t("모두 복사")}</button></div>}
    {!info?.enabled && !setup && <form className="slack-settings-form" onSubmit={begin}><label>{t("MFA 현재 비밀번호")}<input type="password" autoComplete="current-password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} required /></label><div className="slack-settings-actions"><button className="primary" disabled={busy || info === null}>{busy ? t("준비 중…") : t("TOTP 등록 시작")}</button></div></form>}
    {!info?.enabled && setup && <form className="slack-settings-form" onSubmit={confirm}><div className="mfa-secret"><small>{t("수동 등록 키")}</small><code>{setup.secret}</code><button type="button" onClick={() => void copyAndReport(setup.secret, t("등록 키를 복사했습니다."), setMessage)}>{t("복사")}</button></div><label>{t("MFA 6자리 확인 코드")}<input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} value={code} onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))} required /></label><div className="slack-settings-actions"><button className="primary" disabled={busy}>{busy ? t("확인 중…") : t("MFA 활성화")}</button></div></form>}
    {info?.enabled && recoveryCodes.length === 0 && <form className="slack-settings-form" onSubmit={disable}><span className="muted">{t("남은 복구 코드 {count}개", { count: info.recoveryCodesRemaining })}</span><label>{t("MFA 현재 비밀번호")}<input type="password" autoComplete="current-password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} required /></label><label>{t("MFA 코드 또는 복구 코드")}<input autoComplete="one-time-code" maxLength={64} value={code} onChange={(event) => setCode(event.target.value.slice(0, 64))} required /></label><div className="slack-settings-actions"><button disabled={busy}>{busy ? t("해제 중…") : t("MFA 해제·전체 로그아웃")}</button></div></form>}
    {message && <span className="attachment-status" aria-live="polite">{message}</span>}
  </article>;
}

// 관리자 전용 Slack bot token·channel id 설정 카드.
function SlackSettingsCard({ connected: linked }: { connected: boolean }): React.ReactElement {
  const api = useComputerApi();
  const [settings, setSettings] = useState<Json | null>(null);
  const scope = useComputerScope();
  const connected = scope === undefined ? linked : Boolean(settings?.botTokenConfigured && settings.channelId);
  const [botToken, setBotToken] = useState("");
  const [channelId, setChannelId] = useState("");
  const [status, setStatus] = useState("");
  useEffect(() => { void api("/admin/slack-settings").then((data) => { setSettings(data); setChannelId(data.channelId || ""); }).catch((error: any) => setStatus(error?.message || t("설정을 불러오지 못했습니다."))); }, []);
  async function save(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    setStatus(t("저장 중…"));
    try {
      const data = await api("/admin/slack-settings", { method: "PUT", body: JSON.stringify({ botToken, channelId }) });
      setSettings(data); setBotToken(""); setStatus(t("저장했습니다."));
    } catch (error: any) {
      setStatus(error?.message || t("저장에 실패했습니다."));
    }
  }
  async function test(): Promise<void> {
    setStatus(t("테스트 메시지 전송 중…"));
    try { await api("/slack/test", { method: "POST" }); setStatus(t("테스트 메시지를 보냈습니다.")); } catch (error: any) { setStatus(error?.message || t("전송에 실패했습니다.")); }
  }
  return <article className="card"><div className="card-top"><span>{t("Slack 알림")}</span><span className={`settings-status ${connected ? "ready" : ""}`}>{connected ? t("연결됨") : t("미설정")}</span></div>
    <form className="slack-settings-form" onSubmit={save}>
      <label>Bot Token<input type="password" value={botToken} onChange={(event) => setBotToken(event.target.value)} placeholder={settings?.botTokenConfigured ? t("설정됨 (바꾸려면 새로 입력)") : "xoxb-..."} /></label>
      <label>Channel ID<input value={channelId} onChange={(event) => setChannelId(event.target.value)} placeholder="C0123456789" /></label>
      <div className="slack-settings-actions"><button className="primary">{t("저장")}</button><button type="button" onClick={test}>{t("테스트 전송")}</button></div>
      {status && <span className="attachment-status">{status}</span>}
    </form>
  </article>;
}

// 관리자 전용 ntfy topic·서버 URL 설정 카드.
function NtfySettingsCard({ connected: linked }: { connected: boolean }): React.ReactElement {
  const api = useComputerApi();
  const [settings, setSettings] = useState<Json | null>(null);
  const scope = useComputerScope();
  const connected = scope === undefined ? linked : Boolean(settings?.topic);
  const [topic, setTopic] = useState("");
  const [serverUrl, setServerUrl] = useState("");
  const [status, setStatus] = useState("");
  useEffect(() => { void api("/admin/ntfy-settings").then((data) => { setSettings(data); setTopic(data.topic || ""); setServerUrl(data.serverUrl || ""); }).catch((error: any) => setStatus(error?.message || t("설정을 불러오지 못했습니다."))); }, []);
  async function save(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    setStatus(t("저장 중…"));
    try {
      const data = await api("/admin/ntfy-settings", { method: "PUT", body: JSON.stringify({ topic, serverUrl }) });
      setSettings(data); setStatus(t("저장했습니다."));
    } catch (error: any) {
      setStatus(error?.message || t("저장에 실패했습니다."));
    }
  }
  async function test(): Promise<void> {
    setStatus(t("테스트 알림 전송 중…"));
    try { await api("/ntfy/test", { method: "POST" }); setStatus(t("테스트 알림을 보냈습니다.")); } catch (error: any) { setStatus(error?.message || t("전송에 실패했습니다.")); }
  }
  return <article className="card"><div className="card-top"><span>{t("ntfy 알림")}</span><span className={`settings-status ${connected ? "ready" : ""}`}>{connected ? t("연결됨") : t("미설정")}</span></div>
    <form className="slack-settings-form" onSubmit={save}>
      <label>Topic<input value={topic} onChange={(event) => setTopic(event.target.value)} placeholder={settings?.topic || "wam-alerts-example"} /></label>
      <label>{t("서버 URL")}<input value={serverUrl} onChange={(event) => setServerUrl(event.target.value)} placeholder="https://ntfy.sh" /></label>
      <div className="slack-settings-actions"><button className="primary">{t("저장")}</button><button type="button" onClick={test}>{t("테스트 전송")}</button></div>
      {status && <span className="attachment-status">{status}</span>}
    </form>
  </article>;
}

// 범용 webhook URL은 path/query에 토큰이 있을 수 있으므로 기존 값은 host만 보여준다.
function WebhookSettingsCard(): React.ReactElement {
  const api = useComputerApi();
  const [settings, setSettings] = useState<Json | null>(null);
  const [endpointUrl, setEndpointUrl] = useState("");
  const [signingSecret, setSigningSecret] = useState("");
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [status, setStatus] = useState("");
  useEffect(() => {
    let active = true;
    void api("/admin/webhook-settings")
      .then((data) => { if (active) { setSettings(data); setEnabled(!!data.enabled); } })
      .catch((error: any) => { if (active) setStatus(error?.message || t("Webhook 설정을 불러오지 못했습니다.")); });
    return () => { active = false; };
  }, []);
  async function save(event: React.FormEvent): Promise<void> {
    event.preventDefault(); setBusy("save"); setStatus(t("Webhook 설정 저장 중…"));
    try {
      const data = await api("/admin/webhook-settings", { method: "PUT", body: JSON.stringify({ endpointUrl, signingSecret, enabled }) });
      setSettings(data); setEndpointUrl(""); setSigningSecret(""); setEnabled(!!data.enabled); setStatus(t("Webhook 설정을 저장했습니다."));
    } catch (error: any) { setStatus(error?.message || t("Webhook 설정 저장에 실패했습니다.")); }
    finally { setBusy(null); }
  }
  async function test(): Promise<void> {
    setBusy("test"); setStatus(t("서명된 테스트 webhook 전송 중…"));
    try { await api("/webhook/test", { method: "POST" }); setStatus(t("서명된 테스트 webhook을 보냈습니다.")); }
    catch (error: any) { setStatus(error?.message || t("Webhook 전송에 실패했습니다.")); }
    finally { setBusy(null); }
  }
  const connected = !!settings?.enabled;
  return <article className="card webhook-settings-card"><div className="card-top"><span>Signed outbound webhook</span><span className={`settings-status ${connected ? "ready" : ""}`}>{settings === null ? t("확인 중") : connected ? t("사용 중") : t("꺼짐")}</span></div>
    <p className="muted idle-note">{t("CI·incident 자동화용 고정 JSON을 HTTPS로 전송합니다. URL 경로와 HMAC secret은 다시 표시하지 않습니다.")}</p>
    {settings?.endpointHost && <small>{withNodes(t("등록 host: {host}"), { host: <code>{settings.endpointHost}</code> })}</small>}
    <form className="slack-settings-form" onSubmit={save}>
      <label>Webhook endpoint<input type="password" autoComplete="off" value={endpointUrl} onChange={(event) => setEndpointUrl(event.target.value)} placeholder={settings?.endpointConfigured ? t("설정됨 (바꾸려면 전체 HTTPS URL 입력)") : "https://hooks.example.com/wam"} /></label>
      <label>HMAC signing secret<input type="password" autoComplete="new-password" minLength={32} maxLength={1024} value={signingSecret} onChange={(event) => setSigningSecret(event.target.value)} placeholder={settings?.signingSecretConfigured ? t("설정됨 (바꾸려면 새 secret 입력)") : t("32 byte 이상")} /></label>
      <label className="checkbox-line"><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />{t("전송 활성화")}</label>
      <div className="slack-settings-actions"><button className="primary" disabled={busy !== null}>{busy === "save" ? t("저장 중…") : t("저장")}</button><button type="button" disabled={busy !== null || !settings?.enabled} onClick={() => void test()}>{busy === "test" ? t("전송 중…") : t("테스트 전송")}</button></div>
      {status && <span className="attachment-status" aria-live="polite">{status}</span>}
    </form>
  </article>;
}

// 브라우저별 알림 권한은 서버 설정과 달리 현재 기기에서 직접 허용해야 한다.
function BrowserNotificationCard({ permission, supported, onEnable }: { permission: NotificationPermission; supported: boolean; onEnable(): Promise<void> }): React.ReactElement {
  const label = !supported ? t("지원 안 함") : permission === "granted" ? t("허용됨") : permission === "denied" ? t("차단됨") : t("허용 필요");
  const description = permission === "granted"
    ? t("작업 완료와 사용량 초기화를 이 브라우저에서 알립니다.")
    : permission === "denied"
      ? t("브라우저 또는 운영체제 설정에서 이 사이트의 알림을 허용하세요.")
      : t("작업 완료와 사용량 초기화를 놓치지 않도록 이 기기에서 권한을 요청합니다.");
  return <article className="card notification-settings-card"><div className="card-top"><span>{t("브라우저 알림")}</span><span className={`settings-status ${permission === "granted" ? "ready" : ""}`}>{label}</span></div>
    <div className="settings-card-copy"><Bell size={22} aria-hidden="true" /><p>{description}</p></div>
    <div className="slack-settings-actions"><button type="button" className="primary" disabled={!supported || permission !== "default"} onClick={() => void onEnable()}>{permission === "granted" ? t("알림 사용 중") : permission === "denied" ? t("브라우저에서 변경") : t("알림 허용")}</button></div>
  </article>;
}

// 관리자 전용 유휴 채팅 자동 종료 정책 카드.
// 안 쓰는 공급자를 끄고 켠다. 끈 공급자는 인증 안내·사용량 조회·새 채팅 버튼에서 빠지고 기존 채팅은 그대로 볼 수 있다(#194).
function ProviderUsageSettingsCard({ onChanged }: { onChanged(): Promise<void> }): React.ReactElement {
  const api = useComputerApi();
  const [providers, setProviders] = useState<Json[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  useEffect(() => {
    void api("/providers")
      .then((data) => setProviders(data.providers || []))
      .catch((error: any) => { setProviders([]); setStatus(error?.message || t("공급자 목록을 불러오지 못했습니다.")); });
  }, []);
  async function toggle(provider: Json, enabled: boolean): Promise<void> {
    // 누른 즉시 체크 상태를 바꾸고, 서버가 거부하면 원래 값으로 되돌린다.
    const apply = (value: boolean) => setProviders((current) => (current || []).map((item) => item.id === provider.id ? { ...item, enabled: value } : item));
    setBusy(provider.id);
    setStatus("");
    apply(enabled);
    try {
      await api(`/providers/${provider.id}/enabled`, { method: "PUT", body: JSON.stringify({ enabled }) });
      setStatus(enabled ? t("{name}을(를) 다시 켰습니다.", { name: provider.label }) : t("{name}을(를) 껐습니다.", { name: provider.label }));
      await onChanged();
    } catch (error: any) {
      apply(!enabled);
      setStatus(error?.message || t("변경하지 못했습니다."));
    } finally {
      setBusy(null);
    }
  }
  const enabledCount = (providers || []).filter((item) => item.enabled !== false).length;
  return <article className="card"><div className="card-top">{t("공급자 사용")}</div>
    <div className="slack-settings-form">
      <p className="muted idle-note">{t("안 쓰는 공급자를 끄면 CLI 인증 창 자동 표시, 사용량 조회, 새 채팅 버튼, 사용량 카드에서 빠집니다. 기존 채팅 기록은 그대로 볼 수 있고, 언제든 다시 켤 수 있습니다.")}</p>
      {providers === null && <span className="muted">{t("불러오는 중…")}</span>}
      {(providers || []).map((provider) => {
        const enabled = provider.enabled !== false;
        const lastEnabled = enabled && enabledCount <= 1;
        return <label key={provider.id} className="idle-toggle"><input type="checkbox" checked={enabled} disabled={busy !== null || lastEnabled} onChange={(event) => void toggle(provider, event.target.checked)} />{lastEnabled ? t("{name} 사용 (마지막 공급자는 끌 수 없음)", { name: provider.label }) : t("{name} 사용", { name: provider.label })}</label>;
      })}
      {status && <span className="attachment-status" aria-live="polite">{status}</span>}
    </div>
  </article>;
}

function IdleChatSettingsCard(): React.ReactElement {
  const api = useComputerApi();
  const [enabled, setEnabled] = useState(true);
  const [timeoutHours, setTimeoutHours] = useState(24);
  const [status, setStatus] = useState("");
  useEffect(() => {
    void api("/admin/idle-chat-settings")
      .then((data) => { setEnabled(!!data.enabled); setTimeoutHours(Number(data.timeoutHours) || 24); })
      .catch((error: any) => setStatus(error?.message || t("설정을 불러오지 못했습니다.")));
  }, []);
  async function save(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    setStatus(t("저장 중…"));
    try {
      const data = await api("/admin/idle-chat-settings", { method: "PUT", body: JSON.stringify({ enabled, timeoutHours }) });
      setEnabled(!!data.enabled); setTimeoutHours(Number(data.timeoutHours)); setStatus(t("저장했습니다."));
    } catch (error: any) {
      setStatus(error?.message || t("저장에 실패했습니다."));
    }
  }
  return <article className="card"><div className="card-top">{t("유휴 채팅 자동 종료")}</div>
    <form className="slack-settings-form" onSubmit={save}>
      <label className="idle-toggle"><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />{t("설정한 시간 동안 아무 활동이 없는 터미널을 자동 종료")}</label>
      <label>{t("기준 시간(시간)")}<input type="number" min={1} max={720} value={timeoutHours} onChange={(event) => setTimeoutHours(Number(event.target.value))} /></label>
      <p className="muted idle-note">{t("작업 중이거나 리밋 재개를 기다리거나 승인 응답을 기다리는 채팅은 종료하지 않습니다. 10분마다 검사합니다.")}</p>
      <div className="slack-settings-actions"><button className="primary">{t("저장")}</button></div>
      {status && <span className="attachment-status">{status}</span>}
    </form>
  </article>;
}

// 모든 공급자의 권한 요청과 CLI 시작 화면에 각각 독립적인 자동 처리 정책을 설정한다.
function CliPromptSettingsCard(): React.ReactElement {
  const api = useComputerApi();
  const [autoUpdate, setAutoUpdate] = useState(false);
  const [autoTrust, setAutoTrust] = useState(false);
  const [autoApprove, setAutoApprove] = useState(false);
  const [askOutside, setAskOutside] = useState(true);
  const [browserAuto, setBrowserAuto] = useState(false);
  // 옛 버전의 컴퓨터는 이 값을 주지 않으므로 보이지 않는다.
  const [phoneAuto, setPhoneAuto] = useState<boolean | undefined>(undefined);
  const [browserSites, setBrowserSites] = useState(false);
  const [approvalWaitMinutes, setApprovalWaitMinutes] = useState<number | undefined>(undefined);
  // 사용자가 누른 항목. 저장에 성공할 때까지 남긴다.
  const touched = useRef(new Set<string>());
  const [loaded, setLoaded] = useState(false);
  const [status, setStatus] = useState("");
  useEffect(() => {
    void api("/admin/cli-prompt-settings")
      .then((data) => { show(data); setLoaded(true); })
      .catch((error: any) => setStatus(error?.message || t("설정을 불러오지 못했습니다.")));
  }, []);
  // 서버의 값을 화면에 보인다.
  function show(data: Json): void {
    const next = { autoUpdate: !!data.autoUpdate, autoTrust: !!data.autoTrust, autoApprove: !!data.autoApprove, askOutside: data.askOutside !== false, browserAuto: !!data.browserAuto, browserSites: !!data.browserSites };
    setPhoneAuto(data.phoneAuto); setApprovalWaitMinutes(data.approvalWaitMinutes); touched.current.clear();
    setAutoUpdate(next.autoUpdate); setAutoTrust(next.autoTrust); setAutoApprove(next.autoApprove); setAskOutside(next.askOutside); setBrowserAuto(next.browserAuto); setBrowserSites(next.browserSites);
  }
  // 누른 항목만 저장한다. 그러지 않으면 다른 기기에서 끈 자동 허용을 오래 열어 둔 화면이 다시 켠다. 값을 견주지 않는 것은, 저장의 답을 받지 못하면 화면이 아는 값이 틀리기 때문이다(#394).
  // 옛 버전 컴퓨터는 changed를 모르고 모든 값을 저장하므로, 지금 서버의 값에 얹어 함께 보낸다.
  async function save(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    setStatus(t("저장 중…"));
    try {
      const picked = Object.fromEntries(Object.entries({ autoUpdate, autoTrust, autoApprove, askOutside, browserAuto, browserSites, phoneAuto, approvalWaitMinutes }).filter(([key]) => touched.current.has(key)));
      show(await api("/admin/cli-prompt-settings", { method: "PUT", body: JSON.stringify({ ...await api("/admin/cli-prompt-settings"), ...picked, changed: Object.keys(picked) }) })); setStatus(t("저장했습니다."));
    } catch (error: any) {
      setStatus(error?.message || t("저장에 실패했습니다."));
    }
  }
  return <article className="card"><div className="card-top">{t("권한 요청 및 시작 화면")}</div>
    <form className="slack-settings-form" onSubmit={save}>
      <label className="idle-toggle"><input type="checkbox" disabled={!loaded} checked={autoApprove} onChange={(event) => { touched.current.add("autoApprove"); setAutoApprove(event.target.checked); }} />{t("권한 요청 자동 승인")}</label>
      <p className="muted idle-note">{t("모든 채팅에서 명령 실행, 파일 변경, MCP 호출을 확인 없이 허용합니다. 질문과 선택지는 직접 답합니다.")}</p>
      {approvalWaitMinutes !== undefined && <><label>{t("권한 요청의 답을 기다리는 시간")}<select disabled={!loaded} value={approvalWaitMinutes} onChange={(event) => { touched.current.add("approvalWaitMinutes"); setApprovalWaitMinutes(Number(event.target.value)); }}>
        {[...new Set([...APPROVAL_WAIT_CHOICES, approvalWaitMinutes])].sort((a, b) => a - b).map((minutes) => <option key={minutes} value={minutes}>{minutes % 60 ? t("{count}분", { count: minutes }) : t("{count}시간", { count: minutes / 60 })}</option>)}
      </select></label>
      <p className="muted idle-note">{t("이 시간이 지나면 실행하지 않고, AI에게 거부가 아니라 아직 답이 없다고 알립니다. 지나기 전에 한 번 더 알리고, 카드는 남아서 '다시 묻기'로 이어 갈 수 있습니다. 터미널 화면에 뜬 질문은 시간을 두지 않고 기다립니다.")}</p></>}
      <label className="idle-toggle"><input type="checkbox" disabled={!loaded} checked={!askOutside} onChange={(event) => { touched.current.add("askOutside"); setAskOutside(!event.target.checked); }} />{t("작업 폴더 밖의 파일도 항상 허용")}</label>
      <p className="muted idle-note">{t("모든 채팅이 다른 폴더의 파일을 묻지 않고 읽고 고칩니다. 자동 승인도 켜져 있으면 삭제 같은 명령도 묻지 않습니다. 끄면 자동 승인과 상관없이 묻고, 채팅마다 따로 허용할 수 있습니다. 명령은 적힌 경로로만 확인하므로 실행 중에 만들어지는 경로는 찾지 못할 수 있습니다.")}</p>
      <label className="idle-toggle"><input type="checkbox" disabled={!loaded} checked={browserSites} onChange={(event) => { touched.current.add("browserSites"); setBrowserSites(event.target.checked); }} />{t("AI 브라우저에서 사이트 조작 자동 허용")}</label>
      <p className="muted idle-note">{t("모든 채팅의 AI가 로그인한 사이트까지 묻지 않고 읽고 조작합니다. 글을 올리거나 지우는 것도 묻지 않습니다. 카드 정보 입력과 결제는 그대로 묻습니다.")}</p>
      <label className="idle-toggle"><input type="checkbox" disabled={!loaded} checked={browserAuto} onChange={(event) => { touched.current.add("browserAuto"); setBrowserAuto(event.target.checked); }} />{t("AI 브라우저에서 결제까지 자동 허용")}</label>
      <p className="muted idle-note">{t("모든 채팅의 AI가 사이트 접속, 카드 정보 입력, 결제를 묻지 않고 합니다. 실제로 돈이 나갈 수 있습니다. 끄면 처음 쓰는 사이트와 결제 단계에서만 묻고, 채팅마다 따로 허용할 수 있습니다.")}</p>
      {phoneAuto !== undefined && <><label className="idle-toggle"><input type="checkbox" disabled={!loaded} checked={phoneAuto} onChange={(event) => { touched.current.add("phoneAuto"); setPhoneAuto(event.target.checked); }} />{t("AI 휴대폰 조작에서 결제까지 자동 허용")}</label>
      <p className="muted idle-note">{t("모든 채팅의 AI가 연결된 휴대폰에서 카드 정보 입력과 결제를 묻지 않고 합니다. 실제로 돈이 나갈 수 있습니다. 끄면 결제 단계에서만 묻습니다.")}</p></>}
      <label className="idle-toggle"><input type="checkbox" checked={autoUpdate} onChange={(event) => { touched.current.add("autoUpdate"); setAutoUpdate(event.target.checked); }} />{t("CLI의 새 버전 안내가 뜨면 WAM이 백그라운드에서 업데이트")}</label>
      <label className="idle-toggle"><input type="checkbox" checked={autoTrust} onChange={(event) => { touched.current.add("autoTrust"); setAutoTrust(event.target.checked); }} />{t("작업 폴더 신뢰 확인에 자동으로 신뢰함 선택")}</label>
      <p className="muted idle-note">{t("업데이트 안내 화면은 끄거나 켜거나 자동으로 건너뜁니다. 업데이트는 실행 중인 채팅을 끊지 않고, 새로 시작하는 채팅부터 새 버전을 씁니다. 폴더 신뢰를 끄면 권한 요청 카드와 알림으로 묻습니다. 폴더 신뢰를 자동으로 켜면 처음 여는 폴더의 설정·훅도 확인 없이 실행될 수 있습니다.")}</p>
      <div className="slack-settings-actions"><button className="primary" disabled={!loaded || status === t("저장 중…")}>{t("저장")}</button></div>
      {status && <span className="attachment-status">{status}</span>}
    </form>
  </article>;
}

// AI가 연결된 컴퓨터에서 실제 접속 주소로 화면을 시험할 수 있게 하고, 하던 시험을 끊는다(#371).
function TestAccessCard(): React.ReactElement {
  const [state, setState] = useState<TestAccessState | null>(null);
  const [status, setStatus] = useState("");
  const asked = useRef(0); const changing = useRef(0);
  const run = async (path: string, method: string, body?: Record<string, unknown>): Promise<void> => {
    // 바꾸는 동안에는 조회하지 않고, 나중에 보낸 요청의 답만 쓴다.
    const change = method !== "GET"; if (!change && changing.current) return;
    const turn = ++asked.current; if (change) { changing.current += 1; setStatus(""); }
    try { const next = await api(path, { method, body: body && JSON.stringify(body) }); if (turn === asked.current) setState(next); } catch (error: any) { if (change) setStatus(error?.message || t("저장에 실패했습니다.")); }
    finally { if (change) changing.current -= 1; }
  };
  useEffect(() => {
    void run("/admin/test-access", "GET");
    // 시험은 몇 초 만에 시작하고 끝나므로, 보고 있는 동안에는 이어서 확인한다.
    const timer = window.setInterval(() => { if (!document.hidden) void run("/admin/test-access", "GET"); }, 5_000);
    return () => window.clearInterval(timer);
  }, []);
  return <article className="card"><div className="card-top"><span>{t("실기기 시험 접속")}</span>{state?.active && <span className="settings-status ready">{t("시험 중")}</span>}</div>
    <label className="idle-toggle"><input type="checkbox" disabled={!state} checked={Boolean(state?.enabled)} onChange={(event) => void run("/admin/test-access", "PUT", { enabled: event.target.checked })} />{t("AI가 한 번만 쓰는 시험 계정을 만들 수 있게 허용")}</label>
    <p className="muted idle-note">{t("맥이나 윈도우 같은 다른 기기에서 실제 접속 주소로 화면을 시험할 때 씁니다. 시험용 채팅과 브라우저만 쓸 수 있고, 만든 뒤 5초 안에만 들어올 수 있습니다. 시험이 끝나거나, 화면을 닫거나, 다른 곳에서 함께 쓰거나, 15분이 지나면 계정과 로그인을 바로 없앱니다.")}</p>
    {state?.last && <p className="muted idle-note">{t("마지막 시험: {time} · {reason}", { time: formatDate(state.last.at, { dateStyle: "short", timeStyle: "short" }), reason: serverLabel(state.last.reason) })}</p>}
    {state?.active && <div className="slack-settings-actions"><button type="button" onClick={() => void run("/admin/test-access/finish", "POST", { run: state.run })}>{t("지금 끊기")}</button></div>}
    {status && <span className="attachment-status">{status}</span>}
  </article>;
}

// 정식 관리자가 일반 사용자용 8자리 임시 로그인 코드를 발급한다.
function OneTimeLoginCard(): React.ReactElement {
  const [issued, setIssued] = useState<Json | null>(null);
  const [status, setStatus] = useState("");
  const [issuing, setIssuing] = useState(false);
  async function issue(): Promise<void> {
    setIssuing(true);
    setStatus(t("발급 중…"));
    try {
      const data = await api("/auth/one-time-codes", { method: "POST" });
      setIssued(data);
      setStatus(t("새 코드를 발급했습니다. 이 화면을 벗어나면 원문을 다시 확인할 수 없습니다."));
    } catch (error: any) {
      setStatus(error?.message || t("코드 발급에 실패했습니다."));
    } finally {
      setIssuing(false);
    }
  }
  function copy(): void {
    if (!issued?.oneTimeCode) return;
    void copyAndReport(String(issued.oneTimeCode), t("코드를 복사했습니다."), setStatus);
  }
  return <article className="card one-time-login-card"><div className="card-top">{t("일회용 임시 로그인")}</div>
    <p className="muted one-time-login-description">{t("8자리 숫자 코드는 10분 안에 한 번만 사용할 수 있습니다. 로그인 후 1시간 동안 일반 사용자 권한만 제공하며 내부망 권한은 부여하지 않습니다.")}</p>
    {issued?.oneTimeCode && <div className="issued-login-code" aria-live="polite"><code>{issued.oneTimeCode}</code><button type="button" onClick={copy}>{t("복사")}</button></div>}
    <div className="slack-settings-actions"><button type="button" className="primary" disabled={issuing} onClick={() => void issue()}>{issuing ? t("발급 중…") : issued ? t("새 코드 발급") : t("코드 발급")}</button></div>
    {status && <span className="attachment-status">{status}</span>}
  </article>;
}

interface FullBackupSummary {
  id: string;
  createdAt: string;
  sizeBytes: number;
  counts: Record<string, number>;
  externalRequirements: string[];
}

// 판정 이유 코드의 설명. 그릴 때마다 고른 언어로 만든다.
const shadowReasonLabels = (): Record<string, string> => ({ shadow_disabled: t("shadow가 꺼져 있음"), insufficient_days: t("상태 관찰 일수 7일 미만"), insufficient_observations: t("상태 관찰 100건 미만"), no_eligible_chats: t("관찰할 활성 Codex 채팅 없음"), insufficient_chat_coverage: t("활성 채팅 coverage 80% 미만"), busy_state_not_observed: t("busy 표본 없음"), idle_state_not_observed: t("idle 표본 없음"), mismatch_observed: t("상태 불일치 발견"), error_observed: t("상태 조회 오류 발견"), inconclusive_observed: t("상태 판정 불가 표본 발견"), observation_stale: t("최근 15분 상태 관찰 없음"), latency_over_timeout: t("상태 p95 지연이 timeout 초과"), turn_shadow_disabled: t("turn history shadow가 꺼져 있음"), turn_insufficient_days: t("turn 관찰 일수 7일 미만"), turn_insufficient_scans: t("turn scan 100건 미만"), turn_insufficient_terminal_turns: t("종료 turn 10건 미만"), turn_scan_error_observed: t("turn 조회 오류 발견"), turn_metadata_invalid: t("turn metadata 누락·역행 발견"), turn_terminal_pair_missing: t("시작 없는 종료 turn 발견"), turn_observation_stale: t("최근 15분 turn 관찰 없음"), turn_latency_over_timeout: t("turn p95 지연이 timeout 초과"), interactive_transport_candidate_flag_required: t("대화형 후보 flag 꺼짐"), interactive_transport_cohort_required: t("후보 cohort 미설정"), interactive_transport_quota_required: t("후보 신규 채팅 quota 미설정") });

function StructuredShadowReadinessCard(): React.ReactElement {
  const [data, setData] = useState<Json | null>(null); const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  async function load(): Promise<void> { setBusy(true); try { setData(await api("/admin/providers/codex/shadow")); setError(""); } catch (reason: any) { setError(reason?.message || t("shadow readiness를 불러오지 못했습니다.")); } finally { setBusy(false); } }
  useEffect(() => { void load(); }, []);
  const readiness = data?.readiness; const thread = readiness?.threadStatus || readiness; const metrics = thread?.metrics; const turn = readiness?.turnHistory; const turnMetrics = turn?.metrics; const reasons = Array.isArray(readiness?.reasons) ? readiness.reasons : [];
  const badge = readiness?.candidateEligible ? t("후보 gate 통과") : readiness?.status === "ready" ? t("shadow gate 통과") : t("관찰 필요");
  return <article className="card shadow-readiness-card"><div className="card-top"><span>Codex structured shadow gate</span><span className={`settings-status ${readiness?.status === "ready" ? "ready" : ""}`}>{badge}</span></div>
    <p className="muted one-time-login-description">{t("구조화 쓰기를 켜지 않고 thread status와 본문 없는 turn history를 함께 판정합니다. 상태는 7일·100건·80% coverage, turn은 7일·100 scan·종료 10건과 start/end 누락 0건을 요구합니다.")}</p>
    {metrics && <div className="shadow-metrics"><span>{t("상태 일수")} <b>{metrics.observedDays}/7</b></span><span>{t("상태 표본")} <b>{metrics.observations}/100</b></span><span>{t("채팅")} <b>{metrics.observedChats}/{metrics.eligibleChats}</b></span><span>busy/idle <b>{metrics.busySamples}/{metrics.idleSamples}</b></span><span>{t("상태 p95")} <b>{metrics.p95LatencyMs ?? "-"}ms</b></span></div>}
    {turnMetrics && <div className="shadow-metrics"><span>{t("turn 일수")} <b>{turnMetrics.observedDays}/7</b></span><span>scan <b>{turnMetrics.scans}/100</b></span><span>{t("종료 pair")} <b>{turnMetrics.pairedTurns}/{turnMetrics.terminalTurns}</b></span><span>{t("누락/무효")} <b>{turnMetrics.missingPairs}/{turnMetrics.invalidTurns}</b></span><span>turn p95 <b>{turnMetrics.p95LatencyMs ?? "-"}ms</b></span></div>}
    {readiness && <p className="muted idle-note">{t("대화형 후보 flag: {flag} · cohort: {cohort} · quota: {quota} · limited 연결: {limited}", { flag: readiness.interactiveCandidateEnabled ? t("켜짐") : t("꺼짐"), cohort: readiness.interactiveCandidateCohort || t("미설정"), quota: readiness.interactiveCandidateMaxNewChats || 0, limited: readiness.transitionEligible ? t("가능") : t("차단") })}</p>}
    {Array.isArray(readiness?.candidateBlockers) && readiness.candidateBlockers.length > 0 && <div className="profile-warnings">{readiness.candidateBlockers.map((reason: string) => <span key={`candidate:${reason}`}>{shadowReasonLabels()[reason] || reason}</span>)}</div>}
    {reasons.length > 0 && <div className="profile-warnings">{reasons.map((reason: string) => <span key={reason}>{shadowReasonLabels()[reason] || reason}</span>)}</div>}
    <div className="slack-settings-actions"><button type="button" disabled={busy} onClick={() => void load()}>{busy ? t("계산 중…") : t("Readiness 새로고침")}</button></div>{error && <span className="attachment-status">{error}</span>}
  </article>;
}

interface ProjectProfileVersion { id: string; version: number; configSnapshot: Json; note?: string | null; }
interface ProjectProfile { id: string; name: string; taskKind: string; status: string; activeVersion?: number | null; versions: ProjectProfileVersion[]; }
// 준비가 덜 된 이유의 설명. 그릴 때마다 고른 언어로 만든다.
const profileReadinessIssueLabels = (): Record<string, string> => ({
  active_profile_missing: t("활성 profile 없음"),
  verification_steps_missing: t("검증 단계 없음"),
  protected_actions_missing: t("보호 정책 없음"),
  project_analysis_failed: t("프로젝트 분석 실패"),
});

function ProjectProfileSettingsCard(): React.ReactElement {
  const [projects, setProjects] = useState<Json[]>([]); const [projectId, setProjectId] = useState(0);
  const [profiles, setProfiles] = useState<ProjectProfile[]>([]); const [provider, setProvider] = useState("codex"); const [taskKind, setTaskKind] = useState("implementation");
  const [name, setName] = useState(""); const [note, setNote] = useState(""); const [snapshot, setSnapshot] = useState(""); const [warnings, setWarnings] = useState<string[]>([]);
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null); const [busy, setBusy] = useState<string | null>(null); const [status, setStatus] = useState("");
  const [readiness, setReadiness] = useState<Json | null>(null);
  async function loadReadiness(): Promise<void> { try { setReadiness((await api("/admin/project-profiles/readiness")).readiness); } catch (error: any) { setStatus(error?.message || t("전체 profile 준비 상태를 불러오지 못했습니다.")); } }
  useEffect(() => { void Promise.all([api("/projects").then((data) => { const rows = data.projects || []; setProjects(rows); if (rows[0]) setProjectId(Number(rows[0].id)); }), loadReadiness()]).catch((error: any) => setStatus(error?.message || t("프로젝트를 불러오지 못했습니다."))); }, []);
  useEffect(() => { if (!projectId) return; setProfiles([]); void api(`/projects/${projectId}/profiles`).then((data) => setProfiles(data.profiles || [])).catch((error: any) => setStatus(error?.message || t("프로필을 불러오지 못했습니다."))); }, [projectId]);
  async function analyze(): Promise<void> { setBusy("analyze"); setStatus(t("프로젝트 지침과 검증 명령을 분석하는 중…")); try { const data = await api(`/projects/${projectId}/profile-draft`, { method: "POST", body: JSON.stringify({ provider, taskKind }) }); setName(data.draft.name); setSnapshot(JSON.stringify(data.draft.configSnapshot, null, 2)); setWarnings(serverLabels(data.draft.warnings || [])); setEditingProfileId(null); setStatus(t("초안을 만들었습니다. JSON과 경고를 검토한 뒤 draft로 저장하세요.")); } catch (error: any) { setStatus(error?.message || t("프로필 초안 분석에 실패했습니다.")); } finally { setBusy(null); } }
  async function save(event: React.FormEvent): Promise<void> { event.preventDefault(); let configSnapshot: unknown; try { configSnapshot = JSON.parse(snapshot); } catch { setStatus(t("프로필 JSON이 올바르지 않습니다.")); return; } setBusy("save"); setStatus(t("검토한 프로필 version을 저장하는 중…")); try { const target = editingProfileId ? `/projects/${projectId}/profiles/${encodeURIComponent(editingProfileId)}/versions` : `/projects/${projectId}/profiles`; const body = editingProfileId ? { configSnapshot, note } : { name, taskKind, configSnapshot, note }; await api(target, { method: "POST", body: JSON.stringify(body) }); const data = await api(`/projects/${projectId}/profiles`); setProfiles(data.profiles || []); await loadReadiness(); setEditingProfileId(null); setNote(""); setStatus(t("draft version을 저장했습니다. 활성화 전에는 새 채팅에 적용되지 않습니다.")); } catch (error: any) { setStatus(error?.message || t("프로필 저장에 실패했습니다.")); } finally { setBusy(null); } }
  function editVersion(profile: ProjectProfile, version: ProjectProfileVersion): void { setEditingProfileId(profile.id); setName(profile.name); setTaskKind(profile.taskKind); setSnapshot(JSON.stringify(version.configSnapshot, null, 2)); setNote(""); setWarnings(profileWarnings(version.configSnapshot)); setStatus(t("{name} v{version}을 바탕으로 새 불변 version을 검토합니다.", { name: profile.name, version: version.version })); }
  async function activate(profile: ProjectProfile, version: ProjectProfileVersion): Promise<void> { const warningText = profileWarnings(version.configSnapshot); if (!window.confirm(`${t("{name} v{version}을 {project}의 {kind} 기본값으로 활성화할까요?", { name: profile.name, version: version.version, project: projects.find((item) => Number(item.id) === projectId)?.name || t("프로젝트"), kind: profile.taskKind })}${warningText.length ? `\n${t("경고: {warnings}", { warnings: warningText.join(", ") })}` : ""}`)) return; setBusy(`activate:${version.id}`); setStatus(t("선택한 version을 활성화하는 중…")); try { await api(`/projects/${projectId}/profiles/${encodeURIComponent(profile.id)}/activate`, { method: "POST", body: JSON.stringify({ versionId: version.id }) }); const data = await api(`/projects/${projectId}/profiles`); setProfiles(data.profiles || []); await loadReadiness(); setStatus(t("{name} v{version}을 활성화했습니다. 새 채팅부터 적용됩니다.", { name: profile.name, version: version.version })); } catch (error: any) { setStatus(error?.message || t("프로필 활성화에 실패했습니다.")); } finally { setBusy(null); } }
  function profileWarnings(config: Json): string[] { const result: string[] = []; const files = config?.instructions?.files; const steps = config?.verification?.steps; const protectedActions = config?.protectedActions; if (!Array.isArray(files) || !files.includes("AGENTS.md")) result.push(t("AGENTS.md 없음")); if (!Array.isArray(steps) || !steps.length) result.push(t("검증 명령 없음")); if (!Array.isArray(protectedActions) || !protectedActions.length) result.push(t("보호 정책 없음")); return result; }
  return <article className="card project-profile-card"><div className="card-top"><span>{t("프로젝트 Agent profile")}</span><span className={`settings-status ${profiles.some((item) => item.status === "active") ? "ready" : ""}`}>{t("{count}개 활성", { count: profiles.filter((item) => item.status === "active").length })}</span></div>
    <p className="muted one-time-login-description">{t("프로젝트 파일을 읽어 제안만 만들고 자동 적용하지 않습니다. JSON을 검토해 draft로 저장한 뒤 특정 version을 별도로 활성화하세요.")}</p>
    {readiness && <div className="profile-readiness"><strong>{t("전체 준비 {ready}/{total}", { ready: readiness.readyProjects, total: readiness.totalProjects })}</strong>{(readiness.projects || []).map((item: Json) => <button type="button" className={item.ready ? "ready" : ""} key={item.projectId} onClick={() => setProjectId(Number(item.projectId))}><span>{item.projectName}</span><small>{item.ready ? t("준비됨") : [...(item.taskKinds || []).flatMap((kind: Json) => kind.issues || []), ...(item.detectedWarnings || [])].map((issue: string) => profileReadinessIssueLabels()[issue] || issue).join(" · ")}</small></button>)}</div>}
    <div className="profile-controls"><select aria-label={t("Profile 프로젝트")} value={projectId || ""} onChange={(event) => setProjectId(Number(event.target.value))}>{projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select><select aria-label="Profile provider" value={provider} onChange={(event) => setProvider(event.target.value)}>{PROVIDER_OPTIONS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select><select aria-label={t("Profile 작업 종류")} value={taskKind} onChange={(event) => setTaskKind(event.target.value)}><option value="analysis">{t("분석")}</option><option value="implementation">{t("일반 구현")}</option><option value="high_risk">{t("고위험 변경")}</option><option value="operations">{t("운영")}</option></select><button type="button" className="primary" disabled={!projectId || busy !== null} onClick={() => void analyze()}>{busy === "analyze" ? t("분석 중…") : t("초안 분석")}</button></div>
    {snapshot && <form className="profile-review-form" onSubmit={save}><label>{t("프로필 이름")}<input value={name} maxLength={200} disabled={!!editingProfileId} onChange={(event) => setName(event.target.value)} required /></label><label>{t("검토 메모")}<input value={note} maxLength={20000} onChange={(event) => setNote(event.target.value)} placeholder={t("검증 명령과 보호 정책 확인")} /></label>{warnings.length > 0 && <div className="profile-warnings" role="alert">{warnings.map((warning) => <span key={warning}>{warning}</span>)}</div>}<label>{t("불변 설정 JSON")}<textarea aria-label={t("Profile 설정 JSON")} value={snapshot} onChange={(event) => setSnapshot(event.target.value)} spellCheck={false} required /></label><div className="slack-settings-actions"><button className="primary" disabled={busy !== null}>{busy === "save" ? t("저장 중…") : editingProfileId ? t("새 version 저장") : t("Draft 저장")}</button>{editingProfileId && <button type="button" onClick={() => setEditingProfileId(null)}>{t("새 profile로 전환")}</button>}</div></form>}
    <div className="profile-list">{profiles.map((profile) => <section key={profile.id}><strong>{profile.name}</strong><small>{profile.taskKind} · {profile.status}{profile.activeVersion ? ` · ${t("활성 v{version}", { version: profile.activeVersion })}` : ""}</small>{profile.versions.map((version) => <div className="session-row" key={version.id}><span>v{version.version}{version.note ? ` · ${version.note}` : ""}</span><div className="slack-settings-actions"><button type="button" disabled={busy !== null} onClick={() => editVersion(profile, version)}>{t("새 version 검토")}</button><button type="button" className="primary" disabled={busy !== null || profile.activeVersion === version.version} onClick={() => void activate(profile, version)}>{busy === `activate:${version.id}` ? t("활성화 중…") : profile.activeVersion === version.version ? t("활성") : t("명시 활성화")}</button></div></div>)}</section>)}{!profiles.length && <span className="muted">{t("저장된 profile이 없습니다. 분석 초안부터 만드세요.")}</span>}</div>
    {status && <span className="attachment-status" aria-live="polite">{status}</span>}
  </article>;
}

// 전체 DB와 WAM 관리 key를 하나의 passphrase 암호화 package로 만들고 offline 복구용으로 내려받는다.
export function FullBackupCard(): React.ReactElement {
  const api = useComputerApi();
  const [backups, setBackups] = useState<FullBackupSummary[]>([]);
  const backupUrl = useComputerUrl();
  const [passphrase, setPassphrase] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  async function load(): Promise<void> {
    try { setBackups((await api("/admin/full-backups")).backups || []); }
    catch (error: any) { setStatus(error?.message || t("전체 백업 목록을 불러오지 못했습니다.")); }
  }
  useEffect(() => { void load(); }, []);
  async function create(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (passphrase.length < 16) { setStatus(t("백업 passphrase는 16자 이상이어야 합니다.")); return; }
    if (passphrase !== confirmation) { setStatus(t("백업 passphrase 확인이 일치하지 않습니다.")); return; }
    setBusy(true); setStatus(t("SQLite snapshot을 암호화하는 중…"));
    try {
      const result = await api("/admin/full-backups", { method: "POST", body: JSON.stringify({ passphrase }) });
      setPassphrase(""); setConfirmation("");
      setBackups((current) => [result.backup, ...current.filter((item) => item.id !== result.backup.id)]);
      setStatus(t("암호화 백업을 만들었습니다. passphrase는 서버에 저장되지 않으므로 안전한 곳에 별도로 보관하세요."));
    } catch (error: any) { setStatus(error?.message || t("전체 백업에 실패했습니다.")); }
    finally { setBusy(false); }
  }
  async function download(backup: FullBackupSummary, retried = false): Promise<void> {
    setStatus(t("백업 파일을 확인하는 중…"));
    try {
      const response = await fetch(backupUrl(`/admin/full-backups/${encodeURIComponent(backup.id)}/download`));
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        if (error.reauthRequired === true && !retried && await requestReauthentication(error.error)) return download(backup, true);
        throw new Error(error.error || `HTTP ${response.status}`);
      }
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a");
      anchor.href = url; anchor.download = `${backup.id}.wambackup`; anchor.click();
      URL.revokeObjectURL(url);
      setStatus(t("암호화 백업을 다운로드했습니다."));
    } catch (error: any) { setStatus(error?.message || t("백업 다운로드에 실패했습니다.")); }
  }
  async function remove(backup: FullBackupSummary): Promise<void> {
    if (!window.confirm(t("이 암호화 백업 파일을 삭제할까요? 다운로드 사본은 영향을 받지 않습니다."))) return;
    setBusy(true); setStatus(t("백업을 삭제하는 중…"));
    try {
      await api(`/admin/full-backups/${encodeURIComponent(backup.id)}`, { method: "DELETE" });
      setBackups((current) => current.filter((item) => item.id !== backup.id));
      setStatus(t("서버의 백업 파일을 삭제했습니다."));
    } catch (error: any) { setStatus(error?.message || t("백업 삭제에 실패했습니다.")); }
    finally { setBusy(false); }
  }
  return <article className="card"><div className="card-top">{t("전체 암호화 백업")}</div>
    <p className="muted one-time-login-description">{t("WAM의 프로젝트·프로필·일정·채팅 목록과 암호화 key를 묶습니다. AI와 나눈 대화 내용은 들어 있지 않으니 채팅의 ⋯ 메뉴에서 따로 백업하세요. 생성·다운로드·삭제 전에는 설정의 로그인 보안 카드에서 본인 확인이 필요합니다.")}</p>
    <form className="slack-settings-form" onSubmit={create}>
      <label>{t("백업 passphrase")}<input type="password" autoComplete="new-password" minLength={16} maxLength={1024} value={passphrase} onChange={(event) => setPassphrase(event.target.value)} required /></label>
      <label>{t("passphrase 확인")}<input type="password" autoComplete="new-password" minLength={16} maxLength={1024} value={confirmation} onChange={(event) => setConfirmation(event.target.value)} required /></label>
      <div className="slack-settings-actions"><button className="primary" disabled={busy}>{busy ? t("암호화 중…") : t("새 전체 백업")}</button></div>
    </form>
    <div className="session-list">
      {backups.map((backup) => <div className="session-security-row" key={backup.id}><span><strong>{sessionTime(backup.createdAt)}</strong><small>{(backup.sizeBytes / 1024 / 1024).toFixed(1)} MiB · {t("프로젝트 {projects} · 채팅 {chats}", { projects: backup.counts.projects ?? 0, chats: backup.counts.chats ?? 0 })}</small></span><div className="slack-settings-actions"><button type="button" disabled={busy} onClick={() => void download(backup)}>{t("다운로드")}</button><button type="button" disabled={busy} onClick={() => void remove(backup)}>{t("삭제")}</button></div></div>)}
      {!backups.length && <span className="muted">{t("저장된 전체 백업이 없습니다.")}</span>}
    </div>
    <p className="muted idle-note">{withNodes(t("복구: 서버를 중지한 빈 설치에서 {command}"), { command: <code>WEB_AGENT_MANAGER_BACKUP_PASSPHRASE=... npm run backup:restore -- --backup {t("파일||명령 예시")} --data-dir {t("빈경로")}</code> })}</p>
    {status && <span className="attachment-status" aria-live="polite">{status}</span>}
  </article>;
}

interface MobilePushStatus {
  enabled: boolean;
  projectConfigured: boolean;
  registeredDevices: number;
}

function MobilePushSettingsCard(): React.ReactElement {
  const [info, setInfo] = useState<MobilePushStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function refresh(): Promise<void> {
    try {
      const status = await api("/mobile/push") as Partial<MobilePushStatus> | null;
      // 구버전 WAM이나 테스트 응답의 누락 필드가 설정 화면 전체를 무너뜨리지 않게 한다.
      setInfo({
        enabled: status?.enabled === true,
        projectConfigured: status?.projectConfigured === true,
        registeredDevices: typeof status?.registeredDevices === "number" && Number.isSafeInteger(status.registeredDevices) && status.registeredDevices >= 0 ? status.registeredDevices : 0,
      });
    }
    catch (error: any) { setMessage(error?.message || t("푸시 상태를 읽지 못했습니다.")); }
  }
  useEffect(() => { void refresh(); }, []);
  async function testPush(): Promise<void> {
    setBusy(true); setMessage("");
    try { await api("/mobile/push/test", { method: "POST" }); setMessage(t("테스트 요청을 보냈습니다. 실제 휴대폰 수신을 확인하세요.")); await refresh(); }
    catch (error: any) { setMessage(error?.message || t("푸시 요청에 실패했습니다.")); }
    finally { setBusy(false); }
  }
  return <article className="card"><div className="card-top"><span>{t("Android 앱 푸시")}</span><span className={`settings-status ${info?.enabled ? "ready" : ""}`}>{info === null ? t("확인 중") : info.enabled ? t("활성") : t("꺼짐")}</span></div>
    <p className="muted idle-note">{t("본인 Firebase 프로젝트로 앱을 빌드하고 중앙 WAM에 같은 프로젝트의 서버 발송 자격증명을 설정합니다. 원격 컴퓨터 알림도 중앙에서 모아 보냅니다.")}</p>
    {info && <p>{t("프로젝트 ID {state} · 등록 기기 {count}대", { state: info.projectConfigured ? t("설정됨") : t("미설정"), count: info.registeredDevices })}</p>}
    <div className="slack-settings-actions">
      <button type="button" disabled={busy || !info?.enabled || info.registeredDevices === 0} onClick={() => void testPush()}>{t("테스트 알림")}</button>
    </div>
    {message && <span className="attachment-status" aria-live="polite">{message}</span>}
  </article>;
}

// 컴퓨터마다 따로 저장되는 설정. 설정 화면에서는 컴퓨터를 고르고, 컴퓨터 관리 화면에서는 그 컴퓨터의 것을 바로 연다(#299).
// 제목은 읽을 때마다 고른 언어로 만든다.
export const COMPUTER_SETTINGS: Array<{ id: string; readonly title: string; render(): React.ReactElement }> = [
  { id: "cli-prompts", get title() { return t("권한 요청 및 시작 화면"); }, render: () => <CliPromptSettingsCard /> },
  { id: "idle", get title() { return t("유휴 채팅 자동 종료"); }, render: () => <IdleChatSettingsCard /> },
  { id: "providers", get title() { return t("공급자 사용"); }, render: () => <ProviderUsageSettingsCard onChanged={async () => undefined} /> },
  { id: "work-routing", get title() { return t("작업 자동 배정"); }, render: () => <WorkRoutingCard /> },
  { id: "review-models", get title() { return t("코드 리뷰 모델"); }, render: () => <ReviewModelsCard /> },
  { id: "slack", get title() { return t("Slack 알림"); }, render: () => <SlackSettingsCard connected={false} /> },
  { id: "ntfy", get title() { return t("ntfy 알림"); }, render: () => <NtfySettingsCard connected={false} /> },
  { id: "webhook", title: "Webhook", render: () => <WebhookSettingsCard /> },
  { id: "messenger", get title() { return t("Slack·Discord에서 일 시키기"); }, render: () => <MessengerSettingsCard /> },
  { id: "app-update", get title() { return t("앱 업데이트"); }, render: () => <AppUpdateCard /> },
];
const COMPUTER_SETTING_IDS = new Set([...COMPUTER_SETTINGS.map((item) => item.id), "backup", "watch"]);

// 설정 화면: 1단계 그룹 목록과 2단계 선택 항목 상세. 데스크톱은 2단, 모바일은 목록↔상세 전환.
export function SettingsView({ user, slack, ntfy, notificationPermission, notificationsSupported, temporary, onEnableNotifications, onOpenCliAuth, onSignedOut, connectedComputers, refreshConnectedComputers, onProvidersChanged, updateAvailable, previewAvailable, onOpenChat, focusedComputer, onComputerFocused, focusedWatch, onWatchFocused }: SettingsViewProps): React.ReactElement {
  const admin = user.role === "admin";
  const managedComputers = connectedComputers.filter(canManage);
  const browserStatus = !notificationsSupported ? { label: t("미지원"), ready: false }
    : notificationPermission === "granted" ? { label: t("허용됨"), ready: true }
      : notificationPermission === "denied" ? { label: t("차단됨"), ready: false } : { label: t("허용 필요"), ready: false };
  const items: SettingsItem[] = [
    { id: "security", group: "account", title: t("로그인 보안"), description: t("로그인 세션, 지문·본인 확인, 비밀번호"), icon: ShieldCheck, render: () => <SessionSecurityCard temporary={temporary} onSignedOut={onSignedOut} /> },
    ...(!temporary ? [{ id: "mfa", group: "account", title: t("2단계 인증"), description: t("인증 앱 코드(TOTP)와 복구 코드"), icon: LockKeyhole, render: () => <MfaSettingsCard onSignedOut={onSignedOut} /> } as SettingsItem] : []),
    ...(admin ? [
      { id: "cli", group: "account", title: t("CLI 계정·인증"), description: t("Codex·Claude·Grok·Antigravity·GitHub 로그인과 계정 슬롯"), icon: SquareTerminal, onOpen: onOpenCliAuth },
      { id: "one-time", group: "account", title: t("일회용 임시 로그인"), description: t("다른 기기용 8자리 1회 코드 발급"), icon: Ticket, render: () => <OneTimeLoginCard /> },
      { id: "test-access", group: "account", title: t("실기기 시험 접속"), description: t("AI가 다른 기기에서 화면을 시험하는 한 번뿐인 계정"), icon: FlaskConical, render: () => <TestAccessCard /> },
    ] as SettingsItem[] : []),
    ...(TRANSLATION_READY ? [{ id: "language", group: "operations", title: t("언어"), description: t("이 기기의 화면 언어"), icon: Languages, render: () => <LanguageCard /> } as SettingsItem] : []),
    { id: "browser", group: "alerts", title: t("브라우저 알림"), description: t("이 기기에서 작업 완료 알림 받기"), icon: Bell, status: browserStatus, render: () => <BrowserNotificationCard permission={notificationPermission} supported={notificationsSupported} onEnable={onEnableNotifications} /> },
    ...(admin ? [
      { id: "push", group: "alerts", title: t("Android 앱 푸시"), description: t("FCM 등록 기기와 테스트 알림"), icon: Smartphone, render: () => <MobilePushSettingsCard /> },
      { id: "slack", group: "alerts", title: t("Slack 알림"), description: t("봇 토큰과 알림 채널"), icon: MessageSquare, status: { label: slack?.enabled ? t("연결됨") : t("미설정"), ready: !!slack?.enabled }, render: () => <SlackSettingsCard connected={!!slack?.enabled} /> },
      { id: "ntfy", group: "alerts", title: t("ntfy 알림"), description: t("ntfy 토픽 푸시"), icon: Radio, status: { label: ntfy?.enabled ? t("연결됨") : t("미설정"), ready: !!ntfy?.enabled }, render: () => <NtfySettingsCard connected={!!ntfy?.enabled} /> },
      { id: "webhook", group: "alerts", title: "Webhook", description: t("서명된 외부 webhook 전송"), icon: Webhook, render: () => <WebhookSettingsCard /> },
      { id: "providers", group: "operations", title: t("공급자 사용"), description: t("안 쓰는 공급자 끄기(인증 안내·사용량 조회 중지)"), icon: Power, render: () => <ProviderUsageSettingsCard onChanged={onProvidersChanged} /> },
      { id: "messenger", group: "operations", title: t("Slack·Discord에서 일 시키기"), description: t("메신저로 채팅 시작, 답과 권한 요청 받기"), icon: MessageSquare, render: () => <MessengerSettingsCard /> },
      { id: "work-routing", group: "operations", title: t("작업 자동 배정"), description: t("작업 종류·난이도별 모델, 계정·컴퓨터 고르는 기준"), icon: Route, render: () => <WorkRoutingCard /> },
      { id: "review-models", group: "operations", title: t("코드 리뷰 모델"), description: t("리뷰를 맡길 1순위 모델과 한도가 다 되면 쓸 2순위 모델"), icon: ScanSearch, render: () => <ReviewModelsCard /> },
      { id: "idle", group: "operations", title: t("유휴 채팅 자동 종료"), description: t("오래 쉬는 채팅의 터미널 정리"), icon: Timer, render: () => <IdleChatSettingsCard /> },
      { id: "cli-prompts", group: "operations", title: t("권한 요청 및 시작 화면"), description: t("자동 승인·업데이트·폴더 신뢰"), icon: FastForward, render: () => <CliPromptSettingsCard /> },
      { id: "app-update", group: "operations", title: t("앱 업데이트"), description: t("새 버전 확인·설치, 패치 자동 업데이트, 프리뷰 받기"), icon: CircleArrowUp, status: updateAvailable ? { label: t("새 버전"), ready: true } : previewAvailable ? { label: t("프리뷰"), ready: false } : undefined, render: () => <AppUpdateCard /> },
      { id: "backup", group: "operations", title: t("전체 암호화 백업"), description: t("데이터 전체 백업 생성·다운로드"), icon: DatabaseBackup, render: () => <FullBackupCard /> },
      ...(!temporary ? [
        { id: "computers", group: "operations", title: t("컴퓨터 연결"), description: t("다른 컴퓨터의 WAM 연결"), icon: Network, status: connectedComputers.length ? { label: t("{count}대", { count: connectedComputers.length }), ready: true } : undefined, render: () => <FederationSettingsCard nodes={connectedComputers} refresh={refreshConnectedComputers} /> },
        // 연결된 컴퓨터가 없으면 컴퓨터 탭이 없어 여기서 이 컴퓨터의 상태와 알림을 다룬다(#273).
        ...(connectedComputers.length ? [] : [{ id: "computer-status", group: "operations", title: t("컴퓨터 상태"), description: t("CPU·메모리·디스크, 이상 알림, AI에게 맡기기"), icon: Gauge, render: () => <ComputerStatusPanel focus={focusedComputer} onFocused={onComputerFocused} onOpenChat={onOpenChat} /> } as SettingsItem]),
        { id: "watch", group: "operations", title: t("웹사이트·백업 확인"), description: t("사이트 응답, 인증서, 백업 날짜, 다른 감시 도구의 알림"), icon: Radar, render: () => <WatchPanel onOpenChat={onOpenChat} /> },
        { id: "security-check", group: "account", title: t("보안 점검"), description: t("열린 포트, 내부망 접속, 방화벽, 업데이트 확인"), icon: ShieldAlert, render: () => <SecurityCheckCard nodes={managedComputers} /> },
        { id: "logs", group: "operations", title: t("서버 로그"), description: t("이 WAM·연결 컴퓨터 로그 조회"), icon: ScrollText, render: () => <ServerLogCard nodes={managedComputers} /> },
        { id: "problem-report", group: "operations", title: t("문제 신고"), description: t("최근 오류를 모아 GitHub에 신고"), icon: Bug, render: () => <ProblemReportCard nodes={managedComputers} /> },
        { id: "provider-settings", group: "operations", title: t("공급자 설정 백업·동기화"), description: t("전역 지침·스킬·훅 백업·복원, 연결 컴퓨터로 보내기"), icon: FolderSync, render: () => <ProviderSettingsCard nodes={managedComputers} refresh={refreshConnectedComputers} /> },
        ...(managedComputers.length ? [{ id: "project-transfer", group: "operations", title: t("프로젝트 이동"), description: t("프로젝트를 연결 컴퓨터로 복사하고 실행 환경 재설치"), icon: FolderInput, render: () => <ProjectTransferCard nodes={managedComputers} /> } as SettingsItem,
          { id: "credential-sync", group: "operations", title: t("인증 동기화"), description: t("연결 컴퓨터에 gh·Codex 로그인 복사, Claude 원격 로그인"), icon: KeyRound, render: () => <CredentialSyncCard nodes={managedComputers} /> } as SettingsItem] : []),
      ] as SettingsItem[] : []),
      { id: "profile", group: "advanced", title: t("프로젝트 Agent profile"), description: t("공급자·작업별 profile 버전 관리"), icon: SlidersHorizontal, render: () => <ProjectProfileSettingsCard /> },
      { id: "shadow", group: "advanced", title: "Codex structured shadow", description: t("구조화 전송 전환 준비 상태"), icon: FlaskConical, render: () => <StructuredShadowReadinessCard /> },
    ] as SettingsItem[] : []),
  ];
  const narrow = useNarrowSettings();
  const [selectedId, setSelectedId] = useState<string | null>(focusedComputer ? "computer-status" : null);
  useEffect(() => { if (focusedComputer) setSelectedId("computer-status"); }, [focusedComputer]);
  const [watchNode, setWatchNode] = useState<{ nodeId: string | null } | null>(focusedWatch);
  useEffect(() => { if (focusedWatch) { setWatchNode(focusedWatch); setSelectedId("watch"); onWatchFocused(); } }, [focusedWatch]);
  // 데스크톱은 항상 한 항목을 보여주고, 모바일은 목록에서 고를 때만 상세로 들어간다.
  const selected = items.find((item) => item.id === selectedId && item.render) ?? (narrow ? null : items.find((item) => item.render) ?? null);
  const detailOpenOnMobile = narrow && selected !== null;
  const dismiss = useDialogHistory(detailOpenOnMobile, () => setSelectedId(null), "settings-detail");
  const pageRef = useRef<HTMLElement>(null);
  // 항목을 바꾸면 화면 폭과 관계없이 바뀐 내용의 처음을 보여 준다(#287).
  useLayoutEffect(() => { if (narrow) pageRef.current?.scrollIntoView({ block: "start" }); else window.scrollTo(0, 0); }, [narrow, selectedId]);

  return <section className="content-grid settings-page" ref={pageRef}>
    {!detailOpenOnMobile && <div className="section-head"><div><h2>{t("설정")}</h2><p>{t("알림 채널, 계정 인증과 운영 정책을 한곳에서 관리합니다.")}</p></div></div>}
    <div className="settings-layout">
      {/* <nav>이면 헤더 탭용 전역 `nav button` 스타일(hover 흰 글자 등)이 새므로 역할만 부여한다. */}
      {!detailOpenOnMobile && <div className="settings-menu" role="navigation" aria-label={t("설정 항목")}>
        {SETTINGS_GROUPS.map((group) => {
          const groupItems = items.filter((item) => item.group === group);
          if (!groupItems.length) return null;
          return <div className="settings-menu-group" key={group}><h3>{groupLabel(group)}</h3><ul>
            {groupItems.map((item) => <li key={item.id}><button type="button" className="settings-menu-item" aria-current={selected?.id === item.id ? "true" : undefined} onClick={() => (item.render ? setSelectedId(item.id) : item.onOpen?.())}>
              <span className="settings-menu-icon">{React.createElement(item.icon, { size: 17, "aria-hidden": true })}</span>
              <span className="settings-menu-text"><b>{item.title}</b><small>{item.description}</small></span>
              {item.status ? <span className={`settings-status${item.status.ready ? " ready" : ""}`}>{item.status.label}</span> : <span />}
              <ChevronRight className="settings-menu-chevron" size={16} aria-hidden="true" />
            </button></li>)}
          </ul></div>;
        })}
      </div>}
      {selected?.render && <div className="settings-detail" aria-label={selected.title}>
        {narrow && <button type="button" className="settings-back" onClick={() => dismiss()}><ChevronLeft size={18} aria-hidden="true" />{t("설정")}</button>}
        <React.Fragment key={selected.id}>{COMPUTER_SETTING_IDS.has(selected.id) ? <ComputerScopePicker key={`${getActiveFederationNode() ?? ""}:${watchNode?.nodeId ?? ""}`} nodes={managedComputers} initial={selected.id === "watch" ? watchNode?.nodeId : undefined}>{selected.render()}</ComputerScopePicker> : selected.render()}</React.Fragment>
      </div>}
    </div>
  </section>;
}
