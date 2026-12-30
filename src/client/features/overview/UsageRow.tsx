import React from "react";
import { formatUsageResetAt, usageErrorLabel, usageWindows, usageWindowText } from "../../lib/format";
import type { Json } from "../../types";
import { t } from "../../lib/i18n";

// 이만큼 쓰면 곧 막힐 수 있어 색으로 알린다.
const NEAR_LIMIT_PERCENT = 80;

interface Props {
  item: Json;
  name: string;
  account?: React.ReactNode;
  accountTitle?: string;
  checkedText: string;
  windowLabel: (provider: string, window: Json) => string;
  // 이름 옆 오른쪽에 두는 ⋯ 메뉴.
  menu?: React.ReactNode;
  children?: React.ReactNode;
}

// 계정 하나의 사용 한도 한 줄. 이 컴퓨터와 연결된 컴퓨터가 같은 모양을 쓴다(#130).
export function UsageRow({ item, name, account, accountTitle, checkedText, windowLabel, menu, children }: Props): React.ReactElement {
  const windows = usageWindows(item);
  return <article className={`usage-card${item.data_status === "stale" ? " is-stale" : ""}`}>
    <div className="usage-who">
      <div><strong>{name}</strong>{account && <span className="usage-account-label" title={accountTitle}>{account}</span>}</div>
      <p>{checkedText}</p>
      {menu}
    </div>
    <div className="usage-windows">
      {windows.map((window) => {
        const percent = Number(window.usedPercent) || 0;
        return <div className={`usage-window${percent >= NEAR_LIMIT_PERCENT ? " near-limit" : ""}`} key={window.id}>
          <span title={window.label ? usageWindowText(window.label) : undefined}>{windowLabel(item.provider, window)}</span><b>{percent}%</b>
          <div className="meter"><i style={{ width: `${Math.min(100, percent)}%` }} /></div>
          {window.resetAt && <small>{t("초기화 {time}", { time: formatUsageResetAt(window.resetAt) })}</small>}
        </div>;
      })}
      {!windows.length && !item.error_code && <p className="muted">{t("조회 중")}</p>}
      {item.error_code && <p className="usage-note">{usageErrorLabel(item.error_code)}</p>}
    </div>
    {children}
  </article>;
}
