import React, { useEffect, useState } from "react";
import { useComputerApi } from "../../computer-scope";
import { DIFFICULTIES, DOCKER_LABELS, ruleKey, WORK_KINDS, type MachineCapacity, type RoutingRule, type RoutingSettings } from "../../../shared/work-routing";
import type { Provider } from "../../../shared/types";

interface Preview {
  settings: RoutingSettings;
  automatic: Record<string, { providerLabel: string; modelLabel: string; effort: string | null } | null>;
  providers: Array<{ provider: Provider; label: string; models: Array<{ id: string; label: string }>; efforts: string[] }>;
  computers: Array<{ id: string | null; name: string; machine: MachineCapacity }>;
  unavailable: Array<{ id: string; name: string; reason: string }>;
  benchmarks: { fetchedAt: string | null; error: string | null; source: { name: string; url: string; license: string } };
}

export const EFFORT_LABELS: Record<string, string> = { low: "낮음", medium: "보통", high: "높음", xhigh: "아주 높음", "extra-high": "아주 높음", max: "최대" };
const OS_LABELS: Record<MachineCapacity["os"], string> = { macos: "macOS", windows: "Windows", linux: "Linux" };

// 컴퓨터 한 대의 사양과 지금 쓰는 정도를 한 줄로 줄인다.
export function machineSummary(machine: MachineCapacity): string {
  const gib = (bytes: number): string => `${Math.round(bytes / 1024 ** 3)}GB`;
  return [
    OS_LABELS[machine.os], `CPU ${Number(machine.cpuCores.toFixed(1))}코어${machine.cpuUsage === null ? "" : ` ${Math.round(machine.cpuUsage * 100)}% 사용`}`,
    `메모리 ${gib(machine.availableMemory)} 여유`, ...(machine.gpu ? [machine.gpu] : []), ...(machine.docker ? [DOCKER_LABELS[machine.docker]] : []), ...(machine.busyChats ? [`작업 ${machine.busyChats}개`] : []),
  ].join(" · ");
}

// 작업 종류·난이도마다 쓸 모델과, 비워 둔 칸을 자동으로 고르는 기준을 정한다(#169).
export function WorkRoutingCard(): React.ReactElement {
  const api = useComputerApi();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [settings, setSettings] = useState<RoutingSettings | null>(null);
  const [status, setStatus] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let active = true;
    void api("/admin/work-routing").then((data) => { if (active) { setPreview(data); setSettings(data.settings); } })
      .catch((error: any) => { if (active) setStatus(error?.message || "설정을 불러오지 못했습니다."); });
    return () => { active = false; };
  }, []);

  async function save(event: React.FormEvent): Promise<void> {
    event.preventDefault(); setSaving(true); setStatus("");
    try {
      const data = await api("/admin/work-routing", { method: "PUT", body: JSON.stringify(settings) });
      setPreview(data); setSettings(data.settings); setStatus("저장했습니다.");
    } catch (error: any) { setStatus(error?.message || "저장에 실패했습니다."); }
    finally { setSaving(false); }
  }

  if (!preview || !settings) return <article className="card"><div className="card-top">작업 자동 배정</div><p className="muted">{status || "컴퓨터와 한도를 확인하는 중…"}</p></article>;
  const update = (patch: Partial<RoutingSettings>): void => { setSettings({ ...settings, ...patch }); setStatus(""); };
  const setRule = (key: string, rule: RoutingRule | null): void => {
    const rules = { ...settings.rules };
    if (rule) rules[key] = rule; else delete rules[key];
    update({ rules });
  };

  // 표의 한 칸. 비워 두면 지금 자동으로 뽑힐 모델을 함께 보여 준다.
  function renderCell(kind: typeof WORK_KINDS[number], difficulty: typeof DIFFICULTIES[number]): React.ReactElement {
    const key = ruleKey(kind.id, difficulty.id);
    const rule = settings!.rules[key];
    const automatic = preview!.automatic[key];
    const provider = rule && preview!.providers.find((item) => item.provider === rule.provider);
    const listed = provider?.models.some((model) => model.id === rule!.model);
    return <div className="work-routing-cell" key={key}>
      <span className="work-routing-difficulty">{difficulty.label}</span>
      <div className="work-routing-choice">
        <select aria-label={`${kind.label} ${difficulty.label} 모델`} value={rule ? `${rule.provider}|${rule.model}` : ""} onChange={(event) => {
          const [nextProvider, ...model] = event.target.value.split("|");
          setRule(key, nextProvider ? { provider: nextProvider as Provider, model: model.join("|"), effort: null } : null);
        }}>
          <option value="">자동</option>
          {rule && !listed && <option value={`${rule.provider}|${rule.model}`}>{rule.model} (지금 목록에 없음)</option>}
          {preview!.providers.map((item) => <optgroup key={item.provider} label={item.label}>{item.models.map((model) => <option key={model.id} value={`${item.provider}|${model.id}`}>{model.label}</option>)}</optgroup>)}
        </select>
        {rule && !!provider?.efforts.length && <select aria-label={`${kind.label} ${difficulty.label} 추론 강도`} value={rule.effort ?? ""} onChange={(event) => setRule(key, { ...rule, effort: event.target.value || null })}>
          <option value="">추론 강도 기본</option>
          {provider.efforts.map((effort) => <option key={effort} value={effort}>{EFFORT_LABELS[effort] ?? effort}</option>)}
        </select>}
        {!rule && <small>{automatic ? `지금은 ${automatic.modelLabel}${automatic.effort ? ` · ${EFFORT_LABELS[automatic.effort] ?? automatic.effort}` : ""}` : "지금 쓸 수 있는 계정 없음"}</small>}
      </div>
    </div>;
  }

  const { benchmarks } = preview;
  return <article className="card work-routing-card"><div className="card-top">작업 자동 배정</div>
    <p className="muted">에이전트가 다른 에이전트에게 일을 맡길 때 쓸 모델입니다. 칸을 정하면 그 모델만 쓰고, 자동으로 두면 벤치마크 점수와 남은 한도로 고릅니다.</p>
    <form onSubmit={save}>
      <div className="work-routing-options">
        <label>모델을 고르는 기준<select value={settings.preference} onChange={(event) => update({ preference: event.target.value as RoutingSettings["preference"] })}>
          <option value="quality">성능 우선</option><option value="balanced">균형</option><option value="saver">사용량 절약</option>
        </select></label>
        <label>컴퓨터를 고르는 기준<select value={settings.computer} onChange={(event) => update({ computer: event.target.value as RoutingSettings["computer"] })}>
          <option value="auto">무거운 작업만 사양으로</option><option value="power">항상 사양이 좋은 곳</option><option value="quota">항상 한도가 넉넉한 곳</option>
        </select></label>
        <label>계정마다 남겨 둘 한도(%)<input type="number" min={0} max={90} value={settings.reservePercent} onChange={(event) => update({ reservePercent: Number(event.target.value) })} /></label>
      </div>
      <div className="work-routing-table">
        {WORK_KINDS.map((kind) => <section key={kind.id}><h4>{kind.label}</h4>{DIFFICULTIES.map((difficulty) => renderCell(kind, difficulty))}</section>)}
      </div>
      <div className="slack-settings-actions"><button className="primary" disabled={saving}>{saving ? "저장 중…" : "저장"}</button>{status && <span className="attachment-status" role="status">{status}</span>}</div>
    </form>
    <h4>맡길 수 있는 컴퓨터</h4>
    <ul className="work-routing-computers">
      {preview.computers.map((item) => <li key={item.id ?? "local"}><strong>{item.name}</strong><span>{machineSummary(item.machine)}</span></li>)}
      {preview.unavailable.map((item) => <li key={item.id}><strong>{item.name}</strong><span>{item.reason}</span></li>)}
    </ul>
    <p className="muted work-routing-source">모델 점수: <a href={benchmarks.source.url} target="_blank" rel="noreferrer">{benchmarks.source.name}</a> ({benchmarks.source.license}){benchmarks.fetchedAt ? ` · ${new Date(benchmarks.fetchedAt).toLocaleDateString("ko-KR")}에 받음` : ""}{benchmarks.error ? ` · 새 점수를 받지 못했습니다${benchmarks.fetchedAt ? ". 마지막 점수를 씁니다" : ". 지금은 각 공급자의 기본 모델을 씁니다"}` : ""}</p>
  </article>;
}
