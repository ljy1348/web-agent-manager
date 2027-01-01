import React, { useEffect, useState } from "react";
import type { OpenElsewhere } from "../../../shared/cross-session";
import { api } from "../../api";
import type { Json } from "../../types";
import { t } from "../../lib/i18n";

const CHECK_MS = 20_000;
const PLACE: Record<OpenElsewhere["where"], string> = { app: t("데스크톱 앱"), editor: t("편집기"), terminal: t("다른 터미널"), unknown: t("다른 앱") };

// 같은 대화가 다른 앱에도 열려 있으면 한쪽만 쓰라고 알린다. 다른 앱의 대화를 끄지는 않는다(#296).
export function OpenElsewhereNotice({ chat, providerLabel }: { chat: Json; providerLabel: string }): React.ReactElement | null {
  const [elsewhere, setElsewhere] = useState<OpenElsewhere | null>(null);
  useEffect(() => {
    let active = true;
    const check = (): void => {
      if (document.visibilityState !== "visible") return;
      // 이 기능이 없는 이전 버전 컴퓨터면 알리지 않는다.
      void api(`/chats/${chat.id}/open-elsewhere`).then((data) => { if (active) setElsewhere(data.elsewhere ?? null); }).catch(() => { if (active) setElsewhere(null); });
    };
    check();
    const timer = window.setInterval(check, CHECK_MS);
    return () => { active = false; window.clearInterval(timer); };
  }, [chat.id]);
  if (!elsewhere) return null;
  const place = `${providerLabel} ${PLACE[elsewhere.where]}`;
  return <div className="limit-handover-notice" role="status"><span>{elsewhere.blocked
    ? t("이 대화는 다른 앱에 열려 있어 여기서는 보기만 됩니다. {provider}가 한 곳에서만 쓰게 막기 때문입니다. 그쪽에서 닫은 뒤 이 채팅을 종료하고 다시 시작하세요.", { provider: providerLabel })
    : [t("이 대화가 {place}에도 열려 있습니다. 서로의 작업을 보지 못해 같은 파일을 동시에 고칠 수 있으니 한쪽만 쓰세요.", { place }), chat.provider === "claude" && t("그쪽이 받은 요청이 대기열에 섞여 보일 수도 있습니다.")].filter(Boolean).join(" ")}</span></div>;
}
