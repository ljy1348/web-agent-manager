import React, { useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { connectedUsageCards } from "../../lib/connected-usage";
import { UsageRow } from "./UsageRow";
import type { Json } from "../../types";
import { t } from "../../lib/i18n";

const REFRESH_INTERVAL_MS = 120_000;

interface Props {
  computers: Json[];
  mainUsage: Json[];
  providerLabel: (provider: string) => string;
  windowLabel: (provider: string, window: Json) => string;
  formatTime: (value: string | null | undefined) => string;
  // 값이 바뀌면 바로 다시 조회한다(대시보드 새로고침 버튼).
  refreshKey: number;
}

// 연결된 컴퓨터의 공급자 사용량(#121). 컴퓨터마다 따로 조회해 먼저 온 것부터 보여준다.
export function ConnectedUsageCards({ computers, mainUsage, providerLabel, windowLabel, formatTime, refreshKey }: Props): React.ReactElement {
  const [usageByComputer, setUsageByComputer] = useState<Record<string, Json[] | "failed">>({});
  const computerIds = computers.map((computer) => computer.id).join(",");
  useEffect(() => {
    let active = true;
    const load = (): void => {
      for (const computer of computers) {
        void api(`/federation/nodes/${encodeURIComponent(computer.id)}/api/usage`)
          .then((data) => data.usage || [], () => "failed" as const)
          .then((usage) => { if (active) setUsageByComputer((current) => ({ ...current, [computer.id]: usage })); });
      }
    };
    load();
    const timer = setInterval(() => { if (document.visibilityState === "visible") load(); }, REFRESH_INTERVAL_MS);
    return () => { active = false; clearInterval(timer); };
  }, [computerIds, refreshKey]);
  const cards = useMemo(() => connectedUsageCards(mainUsage, computers.flatMap((computer) => {
    const usage = usageByComputer[computer.id];
    return Array.isArray(usage) ? [{ name: computer.name, usage }] : [];
  })), [mainUsage, computers, usageByComputer]);
  const failed = computers.filter((computer) => usageByComputer[computer.id] === "failed").map((computer) => computer.name);
  return <>
    {cards.map(({ key, computers: names, item }) => <UsageRow key={`connected:${key}`} item={item} windowLabel={windowLabel} name={providerLabel(item.provider)}
      account={names.length > 1 ? t("{name} 외 {count}대", { name: names[0], count: names.length - 1 }) : names[0]} accountTitle={names.join(", ")}
      checkedText={`${names.length > 1 ? t("연결된 컴퓨터 {names}", { names: names.join(", ") }) : t("연결된 컴퓨터")} · ${t("마지막 확인 {time}", { time: formatTime(item.last_success_at || item.last_checked_at) })}`} />)}
    {failed.length > 0 && <p className="muted connected-usage-failed">{t("사용량을 불러오지 못한 컴퓨터: {names}", { names: failed.join(", ") })}</p>}
  </>;
}
