import { useCallback, useEffect, useState } from "react";
import { useComputerApi } from "../../computer-scope";
import { t } from "../../lib/i18n";

// 화면을 보는 동안 정한 간격으로 다시 읽고, 실패하면 이유를 돌려준다.
export function useComputerData<T>(path: string, refreshMs: number | null): { data: T | null; error: string; reload(): void } {
  const api = useComputerApi();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    let loading = false;
    const load = (): void => {
      if (loading || document.visibilityState !== "visible") return;
      loading = true;
      void api(path).then((value) => { if (active) { setData(value); setError(""); } })
        .catch((caught: any) => { if (active) setError(caught?.message || t("불러오지 못했습니다.")); })
        .finally(() => { loading = false; });
    };
    load();
    const timer = refreshMs === null ? undefined : window.setInterval(load, refreshMs);
    // 뒤에서 열린 탭은 처음 읽기를 건너뛰므로 돌아왔을 때 읽는다.
    document.addEventListener("visibilitychange", load);
    return () => { active = false; window.clearInterval(timer); document.removeEventListener("visibilitychange", load); };
  }, [api, path, refreshMs, revision]);
  return { data, error, reload: useCallback(() => setRevision((current) => current + 1), []) };
}
