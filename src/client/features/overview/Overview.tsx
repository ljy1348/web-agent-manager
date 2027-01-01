import React, { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { api } from "../../api";
import { bytes } from "../../lib/format";
import { TokenUsageSection } from "./TokenUsageSection";
import { ConnectedUsageCards } from "./ConnectedUsageCards";
import { CliVersions } from "./CliVersions";
import { formatTimestamp, UsageList, usageLabels } from "./UsageList";
import { ProcessTable } from "./ProcessTable";
import { WorkNow } from "./WorkNow";
import type { Json } from "../../types";
import { t } from "../../lib/i18n";

// 기다리는 요청·진행 중 작업·사용 한도·서버 상태를 한 화면에 모은다.
export function Overview({ user, temporary, deploymentSecurity, providers, usage, connectedComputers, system, runtime, requests, approvals, activeChats, otherComputerChats, projects, decide, openChat, openComputerChat, refresh }: Json): React.ReactElement {
  const [refreshKey, setRefreshKey] = useState(0);
  const latest = system?.latest;
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  // 웹소켓 실시간 갱신과 별개로 1분마다 자원·사용량을 안전하게 다시 불러온다.
  useEffect(() => {
    const timer = setInterval(() => { void Promise.resolve(refreshRef.current()).catch(() => undefined); }, 60_000);
    return () => clearInterval(timer);
  }, []);
  const providerList = Array.isArray(providers) ? providers : [];
  const { providerLabel, usageWindowLabel } = usageLabels(providerList);
  // 지금 보이는 보안 안내를 이 컴퓨터의 모든 기기에서 다시 나오지 않게 한다(#153).
  async function dismissSecurityWarning(): Promise<void> {
    try {
      await api("/security/deployment/dismiss", { method: "POST", body: JSON.stringify({ codes: deploymentSecurity.issues.map((issue: Json) => issue.code) }) });
      await refresh();
    } catch (error: any) {
      window.alert(error?.message || t("안내를 숨기지 못했습니다."));
    }
  }
  return <section className="content-grid dash">
    <div className="section-head"><h2>{t("대시보드")}</h2><button type="button" onClick={() => { setRefreshKey((current) => current + 1); void Promise.resolve(refresh()).catch(() => undefined); }}><RefreshCw size={15} aria-hidden="true" />{t("새로고침")}</button></div>
    {user.role === "admin" && deploymentSecurity?.issues?.length > 0 && <article className="deployment-security-warning" role="alert"><strong>{t("외부 접속 보안 설정을 확인하세요")}</strong>{deploymentSecurity.issues.map((issue: Json) => <span key={issue.code}><b>{issue.message}</b><small>{issue.remediation}</small></span>)}<button type="button" onClick={() => void dismissSecurityWarning()}>{t("다시 보지 않기")}</button></article>}
    <div className="dash-columns">
    <div className="dash-main">
      <WorkNow requests={requests} approvals={approvals} activeChats={activeChats} otherComputerChats={otherComputerChats} projects={projects} providerLabel={providerLabel} decide={decide} openChat={openChat} openComputerChat={openComputerChat} />
      <section className="dash-section dash-usage">
      <h3>{t("사용 한도")}</h3>
      <UsageList usage={usage} providers={providerList} admin={user?.role === "admin"} refresh={refresh} />
      {connectedComputers?.length > 0 && <ConnectedUsageCards computers={connectedComputers} mainUsage={usage} providerLabel={providerLabel} windowLabel={usageWindowLabel} formatTime={formatTimestamp} refreshKey={refreshKey} />}
      </section>
    </div>
    <div className="dash-side">
      <section className="dash-section"><h3>{t("서버")}</h3><dl className="dash-facts">
        <div><dt>CPU</dt><dd>{latest ? `${latest.cpuPercent.toFixed(1)}%` : "-"}</dd></div>
        <div><dt>{t("메모리")}</dt><dd>{latest ? `${((latest.memory.total - latest.memory.available) / latest.memory.total * 100).toFixed(1)}%` : "-"}</dd></div>
        {latest?.disks?.slice(0, 3).map((disk: Json) => <div key={disk.mount}><dt>{t("디스크")} {disk.mount}</dt><dd>{t("{percent}% · {used} 사용", { percent: disk.usePercent.toFixed(0), used: bytes(disk.used) })}</dd></div>)}
      </dl></section>
      <CliVersions runtime={runtime} providers={providerList} admin={user?.role === "admin"} refresh={refresh} />
  <ProcessTable processes={latest?.processes ?? []} admin={user?.role === "admin"} />
    </div>
    </div>
    {/* 손님은 채팅별 사용량을 볼 수 없다. */}
    {!temporary && user?.access_scope !== "test_only" && <TokenUsageSection />}
  </section>;
}
