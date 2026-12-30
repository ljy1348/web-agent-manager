import React, { useEffect, useState } from "react";
import { useComputerApi } from "../../computer-scope";
import { DIFFICULTIES, ruleKey, WORK_KINDS, type MachineCapacity, type RoutingRule, type RoutingSettings } from "../../../shared/work-routing";
import type { Provider } from "../../../shared/types";
import { formatDate, t, tLabel } from "../../lib/i18n";
import { withNodes } from "../../lib/text-nodes";

interface Preview {
  settings: RoutingSettings;
  automatic: Record<string, { providerLabel: string; modelLabel: string; effort: string | null } | null>;
  providers: Array<{ provider: Provider; label: string; models: Array<{ id: string; label: string }>; efforts: string[] }>;
  computers: Array<{ id: string | null; name: string; machine: MachineCapacity }>;
  unavailable: Array<{ id: string; name: string; reason: string }>;
  benchmarks: { fetchedAt: string | null; error: string | null; source: { name: string; url: string; license: string } };
}

// 추론 강도의 이름. 모르는 값은 그대로 보인다.
export function effortLabel(effort: string): string {
  const labels: Record<string, string> = { low: t("낮음"), medium: t("보통"), high: t("높음"), xhigh: t("아주 높음"), "extra-high": t("아주 높음"), max: t("최대") };
  return labels[effort] ?? effort;
}
// 작업 종류·난이도·도커 상태의 이름. 공용 목록의 한국어 이름은 에이전트에게 보내는 글에도 쓰므로 화면용은 여기서 정한다.
const kindLabel = (kind: typeof WORK_KINDS[number]["id"]): string => ({ implement: t("코드 구현"), debug: t("오류 수정"), ui: t("화면 개발"), review: t("코드 검토"), research: t("조사·분석"), docs: t("문서·글쓰기") })[kind];
const difficultyLabel = (difficulty: typeof DIFFICULTIES[number]["id"]): string => ({ easy: t("쉬움"), medium: t("보통"), hard: t("어려움") })[difficulty];
const dockerLabel = (state: NonNullable<MachineCapacity["docker"]>): string => ({ ready: t("도커 사용 가능"), stopped: t("도커 꺼져 있음"), missing: t("도커 없음") })[state];
const OS_LABELS: Record<MachineCapacity["os"], string> = { macos: "macOS", windows: "Windows", linux: "Linux" };

// 컴퓨터 한 대의 사양과 지금 쓰는 정도를 한 줄로 줄인다.
export function machineSummary(machine: MachineCapacity): string {
  const gib = (bytes: number): string => `${Math.round(bytes / 1024 ** 3)}GB`;
  const cores = Number(machine.cpuCores.toFixed(1));
  return [
    OS_LABELS[machine.os], machine.cpuUsage === null ? t("CPU {cores}코어", { cores }) : t("CPU {cores}코어 {percent}% 사용", { cores, percent: Math.round(machine.cpuUsage * 100) }),
    t("메모리 {free} 여유", { free: gib(machine.availableMemory) }), ...(machine.gpu ? [machine.gpu] : []), ...(machine.docker ? [dockerLabel(machine.docker)] : []), ...(machine.busyChats ? [t("작업 {count}개", { count: machine.busyChats })] : []),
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
      .catch((error: any) => { if (active) setStatus(error?.message || t("설정을 불러오지 못했습니다.")); });
    return () => { active = false; };
  }, []);

  async function save(event: React.FormEvent): Promise<void> {
    event.preventDefault(); setSaving(true); setStatus("");
    try {
      const data = await api("/admin/work-routing", { method: "PUT", body: JSON.stringify(settings) });
      setPreview(data); setSettings(data.settings); setStatus(t("저장했습니다."));
    } catch (error: any) { setStatus(error?.message || t("저장에 실패했습니다.")); }
    finally { setSaving(false); }
  }

  if (!preview || !settings) return <article className="card"><div className="card-top">{t("작업 자동 배정")}</div><p className="muted">{status || t("컴퓨터와 한도를 확인하는 중…")}</p></article>;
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
      <span className="work-routing-difficulty">{difficultyLabel(difficulty.id)}</span>
      <div className="work-routing-choice">
        <select aria-label={t("{kind} {difficulty} 모델", { kind: kindLabel(kind.id), difficulty: difficultyLabel(difficulty.id) })} value={rule ? `${rule.provider}|${rule.model}` : ""} onChange={(event) => {
          const [nextProvider, ...model] = event.target.value.split("|");
          setRule(key, nextProvider ? { provider: nextProvider as Provider, model: model.join("|"), effort: null } : null);
        }}>
          <option value="">{t("자동")}</option>
          {rule && !listed && <option value={`${rule.provider}|${rule.model}`}>{t("{model} (지금 목록에 없음)", { model: rule.model })}</option>}
          {preview!.providers.map((item) => <optgroup key={item.provider} label={item.label}>{item.models.map((model) => <option key={model.id} value={`${item.provider}|${model.id}`}>{model.label}</option>)}</optgroup>)}
        </select>
        {rule && !!provider?.efforts.length && <select aria-label={t("{kind} {difficulty} 추론 강도", { kind: kindLabel(kind.id), difficulty: difficultyLabel(difficulty.id) })} value={rule.effort ?? ""} onChange={(event) => setRule(key, { ...rule, effort: event.target.value || null })}>
          <option value="">{t("추론 강도 기본")}</option>
          {provider.efforts.map((effort) => <option key={effort} value={effort}>{effortLabel(effort)}</option>)}
        </select>}
        {!rule && <small>{automatic ? t("지금은 {model}", { model: `${automatic.modelLabel}${automatic.effort ? ` · ${effortLabel(automatic.effort)}` : ""}` }) : t("지금 쓸 수 있는 계정 없음")}</small>}
      </div>
    </div>;
  }

  const { benchmarks } = preview;
  return <article className="card work-routing-card"><div className="card-top">{t("작업 자동 배정")}</div>
    <p className="muted">{t("에이전트가 다른 에이전트에게 일을 맡길 때 쓸 모델입니다. 칸을 정하면 그 모델만 쓰고, 자동으로 두면 벤치마크 점수와 남은 한도로 고릅니다.")}</p>
    <form onSubmit={save}>
      <div className="work-routing-options">
        <label>{t("모델을 고르는 기준")}<select value={settings.preference} onChange={(event) => update({ preference: event.target.value as RoutingSettings["preference"] })}>
          <option value="quality">{t("성능 우선")}</option><option value="balanced">{t("균형")}</option><option value="saver">{t("사용량 절약")}</option>
        </select></label>
        <label>{t("컴퓨터를 고르는 기준")}<select value={settings.computer} onChange={(event) => update({ computer: event.target.value as RoutingSettings["computer"] })}>
          <option value="auto">{t("무거운 작업만 사양으로")}</option><option value="power">{t("항상 사양이 좋은 곳")}</option><option value="quota">{t("항상 한도가 넉넉한 곳")}</option>
        </select></label>
        <label>{t("계정마다 남겨 둘 한도(%)")}<input type="number" min={0} max={90} value={settings.reservePercent} onChange={(event) => update({ reservePercent: Number(event.target.value) })} /></label>
      </div>
      <div className="work-routing-table">
        {WORK_KINDS.map((kind) => <section key={kind.id}><h4>{kindLabel(kind.id)}</h4>{DIFFICULTIES.map((difficulty) => renderCell(kind, difficulty))}</section>)}
      </div>
      <div className="slack-settings-actions"><button className="primary" disabled={saving}>{saving ? t("저장 중…") : t("저장")}</button>{status && <span className="attachment-status" role="status">{status}</span>}</div>
    </form>
    <h4>{t("맡길 수 있는 컴퓨터")}</h4>
    <ul className="work-routing-computers">
      {preview.computers.map((item) => <li key={item.id ?? "local"}><strong>{tLabel(item.name)}</strong><span>{machineSummary(item.machine)}</span></li>)}
      {preview.unavailable.map((item) => <li key={item.id}><strong>{item.name}</strong><span>{tLabel(item.reason)}</span></li>)}
    </ul>
    <p className="muted work-routing-source">{withNodes(t("모델 점수: {source}"), { source: <a href={benchmarks.source.url} target="_blank" rel="noreferrer">{benchmarks.source.name}</a> })} ({benchmarks.source.license}){benchmarks.fetchedAt ? ` · ${t("{date}에 받음", { date: formatDate(new Date(benchmarks.fetchedAt), { dateStyle: "medium" }) })}` : ""}{benchmarks.error ? ` · ${benchmarks.fetchedAt ? t("새 점수를 받지 못했습니다. 마지막 점수를 씁니다") : t("새 점수를 받지 못했습니다. 지금은 각 공급자의 기본 모델을 씁니다")}` : ""}</p>
  </article>;
}
