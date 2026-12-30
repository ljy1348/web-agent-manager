import React, { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { PREVIEW_WARNING } from "../../components/AppUpdate";
import { phrase } from "../../../shared/i18n";
import { t, tLabel } from "../../lib/i18n";
import type { Json } from "../../types";
import type { ConnectedComputer } from "./FederationSettingsCard";

// 업데이트하는 동안 컴퓨터가 꺼졌다 켜지므로 이 시간까지는 응답이 없어도 기다린다.
const RESTART_LIMIT_MS = 15 * 60_000;
const RESTARTING = phrase("v{version} 다시 시작하는 중…");
const STEPS: Record<string, string> = { download: phrase("v{version} 내려받는 중…"), install: phrase("v{version} 설치하는 중…"), wait: phrase("v{version} 작업이 끝나길 기다리는 중…"), restart: RESTARTING };

// 연결된 컴퓨터의 버전을 보여주고 메인에서 새 버전을 설치한다(#182).
export function RemoteUpdate({ node, pollMs = 3_000 }: { node: ConnectedComputer; pollMs?: number }): React.ReactElement {
  const path = `/federation/nodes/${encodeURIComponent(node.id)}/api/admin/updates`;
  const [status, setStatus] = useState<Json | null>(null);
  const [message, setMessage] = useState(t("버전 확인 중…"));
  const [busy, setBusy] = useState(false);
  const [installing, setInstalling] = useState<{ from: string; to: string; until: number } | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  async function load(check: boolean): Promise<void> {
    setBusy(true); if (check) setMessage(t("새 버전 확인 중…"));
    try {
      const next = await api(check ? `${path}/check` : path, check ? { method: "POST" } : undefined);
      if (!alive.current) return;
      setStatus(next); setMessage(next.checkError ? tLabel(next.checkError) : check && !next.choices?.length && !next.localBuilds?.version ? t("최신 버전입니다.") : "");
    } catch (error: any) {
      if (alive.current) setMessage(error?.status === 403 || error?.status === 401 ? t("이전 버전이라 여기서 업데이트할 수 없습니다. 그 컴퓨터에서 한 번 업데이트해 주세요.") : t("지금 연결되지 않아 버전을 확인하지 못했습니다."));
    } finally { if (alive.current) setBusy(false); }
  }
  useEffect(() => { void load(false); }, [node.id]);

  // 설치를 시작한 뒤 새 버전으로 바뀌거나 실패할 때까지 확인한다. 재시작 중의 연결 실패는 정상이다.
  useEffect(() => {
    if (!installing) return;
    const timer = window.setInterval(() => {
      if (Date.now() > installing.until) { setInstalling(null); setMessage(t("업데이트 결과를 확인하지 못했습니다. 그 컴퓨터를 확인해 주세요.")); return; }
      api(path).then((next) => {
        if (!alive.current) return;
        setStatus(next);
        const failed = next.installError || (!next.progress && next.lastResult?.to === installing.to && next.lastResult.ok === false && next.lastResult.error);
        if (next.current === installing.to) { setInstalling(null); setMessage(t("v{version}(으)로 업데이트했습니다.", { version: next.current })); }
        else if (failed) { setInstalling(null); setMessage(t("업데이트하지 못했습니다: {error}", { error: tLabel(failed) })); }
        else setMessage(tLabel({ text: STEPS[next.progress?.step] ?? RESTARTING, values: { version: installing.to } }));
      }).catch(() => { if (alive.current) setMessage(tLabel({ text: RESTARTING, values: { version: installing.to } })); });
    }, pollMs);
    return () => window.clearInterval(timer);
  }, [installing, path, pollMs]);

  async function install(version: string): Promise<void> {
    const warning = status?.restartStopsChats ? t("실행 중인 채팅이 꺼지며, 다시 열어 이어갈 수 있습니다.") : t("실행 중인 채팅은 유지됩니다.");
    const notice = status?.preview?.version === version ? `${PREVIEW_WARNING}\n` : status?.localBuilds?.version === version ? `${t("공개한 버전이 아니라 그 컴퓨터에서 직접 만든 앱입니다.")}\n` : "";
    if (!window.confirm(`${t("{name}을(를) v{version}(으)로 업데이트할까요?", { name: node.name, version })}\n${notice}${status?.busy ? `${t("지금 작업 중인 채팅이 있습니다.")} ` : ""}${warning}`)) return;
    setBusy(true);
    try {
      const next = await api(`${path}/install`, { method: "POST", body: JSON.stringify({ version }) });
      setStatus(next); setMessage(t("v{version} 내려받는 중…", { version })); setInstalling({ from: next.current, to: version, until: Date.now() + RESTART_LIMIT_MS });
    } catch (error: any) { setMessage(error?.message || t("업데이트를 시작하지 못했습니다.")); }
    finally { setBusy(false); }
  }

  const choices: Json[] = status?.choices ?? [];
  return <div className="remote-update">
    <small>{status ? `WAM v${status.current}` : ""}{status && message ? " · " : ""}<span role="status">{message}</span></small>
    {!installing && status && (choices.length
      ? status.canInstall
        ? choices.map((choice) => <button key={choice.version} type="button" disabled={busy} onClick={() => void install(choice.version)}>{t("v{version}로 업데이트", { version: choice.version })}</button>)
        : <small>{t("v{version}이 나왔습니다. 이 컴퓨터는 직접 업데이트해야 합니다.", { version: choices[0].version })}</small>
      : <button type="button" disabled={busy} onClick={() => void load(true)}>{t("새 버전 확인")}</button>)}
    {!installing && status?.preview && status.canInstall && <button type="button" disabled={busy} onClick={() => void install(status.preview.version)}>{t("프리뷰 v{version} 받기", { version: status.preview.version })}</button>}
    {!installing && status?.localBuilds?.version && status.canInstall && <button type="button" disabled={busy} onClick={() => void install(status.localBuilds.version)}>{t("직접 만든 앱으로 업데이트")}</button>}
  </div>;
}
