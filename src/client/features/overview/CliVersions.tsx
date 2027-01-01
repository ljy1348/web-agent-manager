import React, { useState } from "react";
import { useComputerApi } from "../../computer-scope";
import type { Json } from "../../types";
import { usageLabels } from "./UsageList";
import { serverLabels, t } from "../../lib/i18n";

// 설치된 CLI 버전과 업데이트. 대시보드와 컴퓨터 관리 화면이 함께 쓴다(#311).
export function CliVersions({ runtime, providers, admin, refresh }: { runtime: Json | null; providers: Json[]; admin: boolean; refresh(): unknown }): React.ReactElement {
  const api = useComputerApi();
  const { providerLabel } = usageLabels(providers);
  const [updatingProvider, setUpdatingProvider] = useState<string | null>(null);
  // 확인창 뒤 공급자 공식 업데이트를 바로 실행한다(#199). 실행 중인 채팅은 끊지 않고 새로 시작하는 채팅부터 새 버전을 쓴다.
  async function updateProviderCli(provider: string): Promise<void> {
    const label = providerLabel(provider);
    if (!window.confirm(t("{name} CLI를 최신 버전으로 업데이트할까요?\n\n실행 중인 채팅은 끊지 않습니다. 새로 시작하거나 다시 시작하는 채팅부터 새 버전을 씁니다.", { name: label }))) return;
    setUpdatingProvider(provider);
    try {
      const result = await api(`/providers/${provider}/update`, { method: "POST" });
      await refresh();
      const versions = `${result.previousVersion || t("이전 버전 미상")} → ${result.currentVersion || t("확인 필요")}`;
      const warnings = (result.warnings || []).length ? `\n\n${t("확인할 항목:")}\n${serverLabels(result.warnings).join("\n")}` : "";
      window.alert(`${t("{name} CLI 업데이트를 마쳤습니다.", { name: label })}\n${versions}${warnings}`);
    } catch (error: any) {
      window.alert(error?.message || t("{name} CLI 업데이트에 실패했습니다.", { name: label }));
    } finally {
      setUpdatingProvider(null);
    }
  }
  return <section className="dash-section"><h3>{t("CLI 버전")}</h3><dl className="dash-facts">
        {Object.entries(runtime || {}).map(([name, value]) => {
          const provider = providers.find((item: Json) => item.id === name);
          return <div key={name}><dt>{provider?.label || name}</dt><dd>{String(value || t("없음"))}{admin && provider?.supportsCliUpdate &&
            <button type="button" disabled={updatingProvider !== null} title={t("공식 업데이트 명령을 실행합니다. 실행 중인 채팅은 끊지 않습니다.")} onClick={() => void updateProviderCli(name)}>{updatingProvider === name ? t("업데이트 중…") : t("업데이트")}</button>}</dd></div>;
        })}
      </dl></section>;
}
