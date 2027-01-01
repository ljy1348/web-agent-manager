import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CheckCircle2, KeyRound, LoaderCircle, Plus, Square, Trash2, X } from "lucide-react";
import { api } from "../api";
import type { Json } from "../types";
import { NameDialog } from "./NameDialog";
import { AuthTerminal } from "../features/terminal/AuthTerminal";
import { PROVIDER_EXCEPTIONS, PROVIDER_IDS, PROVIDER_LABELS } from "../../shared/providers";
import { useDialogHistory } from "../lib/dialog-history";
import { serverLabel, t } from "../lib/i18n";

export const CLI_AUTH_LABELS: Record<string, string> = { ...PROVIDER_LABELS, github: "GitHub" };
// 계정 슬롯이 있는 CLI만 그룹으로 그린다. GitHub는 슬롯이 없어 아래 별도 버튼이다.
export const CLI_ACCOUNT_PROVIDERS = PROVIDER_IDS;
// 기본 계정만 쓰는 공급자. TODO(#195): agy는 데이터 폴더 전용 환경변수가 없어 서버가 추가 계정을 거부한다. 추가 계정을 지원하면 여기서 뺀다.
const SINGLE_ACCOUNT_PROVIDERS = new Set<string>(Object.keys(PROVIDER_EXCEPTIONS.extraAccounts));
const LABELS = CLI_AUTH_LABELS;

// 공급자 CLI의 인증 상태와 공식 로그인 터미널을 한 화면에서 관리한다.
// Codex·Claude·Grok은 계정 슬롯마다 설정 디렉터리가 따로라 계정별로 각각 로그인하고, Antigravity는 기본 계정만 쓴다.
export function CliAuthPanel({ open, user, socket, onClose, onRequireOpen, onPendingChange }: { open: boolean; user: Json; socket: WebSocket | null; onClose: () => void; onRequireOpen: () => void; onPendingChange: (pending: boolean) => void }): React.ReactElement | null {
  const [providers, setProviders] = useState<Json[]>([]);
  const [accounts, setAccounts] = useState<Json[]>([]);
  const [usageScope, setUsageScope] = useState("default");
  const [selected, setSelected] = useState("codex");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const prompted = useRef(false);
  // 계정 이름을 묻는 중인 공급자.
  const [adding, setAdding] = useState<string | null>(null);
  useEffect(() => { if (!open) setAdding(null); }, [open]);

  // 서버가 확인해 둔 CLI 인증 상태와 계정 슬롯 목록을 함께 읽는다.
  async function refresh(): Promise<void> {
    if (user.role !== "admin") return;
    try {
      const [authData, accountData] = await Promise.all([api("/cli-auth"), api("/agent-accounts")]);
      const nextProviders = authData.providers || [];
      setProviders(nextProviders);
      setAccounts(accountData.accounts || []);
      setUsageScope(accountData.usageScope || "default");
      // 기본 계정이 아직 인증되지 않았을 때만 처음 한 번 안내를 띄운다. 추가로 만든 계정은
      // 사용자가 의도적으로 나중에 인증할 수 있어 자동으로 화면을 열지 않는다.
      const pending = nextProviders.find((provider: Json) => provider.installed && !provider.authenticated
        && (provider.accountId == null || (accountData.accounts || []).some((account: Json) => account.id === provider.accountId && account.is_default)));
      onPendingChange(!!pending);
      if (pending && !prompted.current) {
        prompted.current = true;
        setSelected(pending.key);
        onRequireOpen();
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("인증 상태를 확인하지 못했습니다."));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, [user.role]);

  useEffect(() => {
    if (!socket) return;
    const receive = (event: MessageEvent): void => {
      const message = JSON.parse(event.data);
      if (message.type === "cli_auth_changed") void refresh();
    };
    socket.addEventListener("message", receive);
    return () => socket.removeEventListener("message", receive);
  }, [socket]);

  // 선택한 계정의 공식 CLI 로그인 PTY를 시작한다.
  async function start(target: Json): Promise<void> {
    setError("");
    try {
      await api(`/cli-auth/${target.provider}/start`, { method: "POST", body: JSON.stringify({ accountId: target.accountId }) });
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("로그인을 시작하지 못했습니다."));
    }
  }

  // 현재 인증 PTY를 명시적으로 중단한다.
  async function stop(target: Json): Promise<void> {
    await api(`/cli-auth/${target.provider}/stop`, { method: "POST", body: JSON.stringify({ accountId: target.accountId }) });
    await refresh();
  }

  // 새 계정 슬롯을 만들고 고른다. 폴더만 준비되고 로그인은 이어서 사용자가 진행한다.
  async function addAccount(provider: string, label: string): Promise<void> {
    setError("");
    try {
      const created = await api("/agent-accounts", { method: "POST", body: JSON.stringify({ provider, label }) });
      await refresh();
      setSelected(`${provider}:${created.account.id}`);
    } catch (caught) {
      // 이름 창에도 보이고, 뒤로 가기로 창을 닫았어도 이 패널에 남는다.
      setError(caught instanceof Error ? caught.message : t("계정을 추가하지 못했습니다."));
      throw caught;
    }
  }

  // 기본값은 기본 계정만 조회하므로, 추가한 계정이 대시보드에 안 나오는 이유를 알 수 있게 여기서 묻는다(#119).
  async function askUsageScope(): Promise<void> {
    if (usageScope === "default" && window.confirm(t("추가한 계정의 사용량도 대시보드에 표시할까요?\n\n나중에 이 창의 '사용량 조회'에서 바꿀 수 있습니다."))) await changeUsageScope("all");
  }

  // 계정 슬롯을 지운다. 인증이 든 폴더까지 지울지는 따로 확인받는다(되돌릴 수 없음).
  async function removeAccount(account: Json): Promise<void> {
    // 다른 계정으로 옮긴 채팅이 이 계정에 남겨 둔 대화가 있으면 어떻게 되는지 함께 알린다(#435).
    const saved = account.savedConversations ? `\n\n${t("이 계정에서 나누던 앞 대화 {count}개는 백업한 뒤 제거합니다. 백업에서 복원하면 기본 계정의 채팅이 됩니다.", { count: account.savedConversations })}` : "";
    if (!window.confirm(t("'{name}' 계정을 목록에서 제거할까요?", { name: serverLabel(account.label) }) + saved)) return;
    const removeFiles = window.confirm(t("이 계정 폴더에 저장된 인증 정보와 대화 기록도 함께 삭제할까요?\n\n확인을 누르면 폴더가 완전히 삭제되어 되돌릴 수 없습니다. 취소를 누르면 목록에서만 제거하고 폴더는 남겨둡니다."));
    setError("");
    try {
      await api(`/agent-accounts/${account.id}${removeFiles ? "?removeFiles=1" : ""}`, { method: "DELETE" });
      setSelected(account.provider);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("계정을 삭제하지 못했습니다."));
    }
  }

  // 사용량 조회를 기본 계정 하나만 볼지, 등록된 전 계정을 볼지 바꾼다.
  async function changeUsageScope(scope: string): Promise<void> {
    setUsageScope(scope);
    try {
      await api("/agent-accounts/usage-scope", { method: "PUT", body: JSON.stringify({ scope }) });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("사용량 조회 범위를 바꾸지 못했습니다."));
      await refresh();
    }
  }

  const dismiss = useDialogHistory(open, onClose, "cli-auth");
  if (!open || user.role !== "admin") return null;
  const current = providers.find((provider) => provider.key === selected) ?? providers.find((provider) => provider.provider === selected);
  const currentAccount = accounts.find((account) => account.id === current?.accountId);
  const headLabel = current?.accountLabel ? `${LABELS[current.provider]} · ${serverLabel(current.accountLabel)}` : LABELS[current?.provider ?? selected];
  return createPortal(<div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) dismiss(); }}>
    <section className="cli-auth-dialog" role="dialog" aria-modal="true" aria-label={t("CLI 인증 관리")}>
      <header><div><span className="eyebrow">{t("초기 연결")}</span><h2>{t("CLI 인증 · 계정")}</h2></div><button type="button" className="icon-button" title={t("닫기")} aria-label={t("닫기")} onClick={() => dismiss()}><X size={18} /></button></header>
      <div className="cli-auth-layout">
        <aside className="cli-auth-providers">
          {loading && <span><LoaderCircle className="spin" size={15} />{t("확인 중")}</span>}
          {/* 관리자가 끈 공급자는 서버 상태 응답에서 빠지므로 그룹 제목·계정 추가 버튼도 그리지 않는다(#194). */}
          {CLI_ACCOUNT_PROVIDERS.filter((provider) => providers.some((entry) => entry.provider === provider)).map((provider) => <React.Fragment key={provider}>
            <div className="cli-auth-group">
              <span>{LABELS[provider]}</span>
              {!SINGLE_ACCOUNT_PROVIDERS.has(provider) && <button type="button" className="icon-button" title={t("{provider} 계정 추가", { provider: LABELS[provider] })} aria-label={t("{provider} 계정 추가", { provider: LABELS[provider] })} onClick={() => setAdding(provider)}><Plus size={14} /></button>}
            </div>
            {providers.filter((entry) => entry.provider === provider).map((entry) => <button type="button" key={entry.key} className={selected === entry.key ? "active" : ""} onClick={() => setSelected(entry.key)}>
              <span>{serverLabel(entry.accountLabel) || LABELS[provider]}</span>
              <small>{!entry.installed ? t("설치되지 않음") : entry.authenticated ? t("인증됨") : entry.running ? t("인증 진행 중") : t("인증 필요")}</small>
              {entry.authenticated && <CheckCircle2 size={16} />}
            </button>)}
          </React.Fragment>)}
          {providers.filter((entry) => entry.provider === "github").map((entry) => <button type="button" key={entry.key} className={selected === entry.key ? "active" : ""} onClick={() => setSelected(entry.key)}>
            <span>{LABELS.github}</span>
            <small>{!entry.installed ? t("설치되지 않음") : entry.authenticated ? t("인증됨") : entry.running ? t("인증 진행 중") : t("인증 필요")}</small>
            {entry.authenticated && <CheckCircle2 size={16} />}
          </button>)}
          <div className="cli-auth-scope">
            <label htmlFor="usage-scope">{t("사용량 조회")}</label>
            <select id="usage-scope" value={usageScope} onChange={(event) => void changeUsageScope(event.target.value)}>
              <option value="default">{t("기본 계정만")}</option>
              <option value="all">{t("모든 계정")}</option>
            </select>
            <small>{t("추가한 계정의 사용량도 대시보드에서 보려면 모든 계정을 고르세요.")}</small>
          </div>
        </aside>
        <main className="cli-auth-main">
          <div className="cli-auth-head"><div><strong>{headLabel}</strong><span>{current?.authenticated ? t("계정 인증이 완료되었습니다.") : t("아래 공식 CLI 흐름에서 브라우저 인증을 완료하세요.")}</span></div><div>
            {currentAccount && !currentAccount.is_default && <button type="button" title={t("계정 삭제")} onClick={() => void removeAccount(currentAccount)}><Trash2 size={14} />{t("계정 삭제")}</button>}
            {current?.running
              ? <button type="button" onClick={() => void stop(current)}><Square size={14} />{t("중단")}</button>
              : <button type="button" className="primary" disabled={!current?.installed} onClick={() => current && void start(current)}><KeyRound size={15} />{current?.authenticated ? t("다시 인증") : t("인증 시작")}</button>}
          </div></div>
          {currentAccount && !currentAccount.is_default && <p className="cli-auth-note">{t("이 계정으로 만든 채팅 {count}개. 새 채팅을 만들 때 계정을 고를 수 있습니다.", { count: currentAccount.chatCount })}</p>}
          {error && <div className="error">{error}</div>}
          <AuthTerminal provider={current?.key ?? selected} socket={socket} />
        </main>
      </div>
    </section>
    {adding && <NameDialog
      title={t("{provider} 계정 추가", { provider: LABELS[adding] })}
      hint={t("추가할 {provider} 계정의 이름을 입력하세요 (예: 회사 계정)", { provider: LABELS[adding] })}
      action={t("추가")}
      initial=""
      onSubmit={(label) => addAccount(adding, label)}
      onDone={() => void askUsageScope()}
      onClose={() => setAdding(null)}
    />}
  </div>, document.body);
}
