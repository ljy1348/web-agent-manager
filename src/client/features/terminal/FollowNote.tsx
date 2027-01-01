import React from "react";
import { t } from "../../lib/i18n";

// 다른 기기의 작은 크기를 따라 그려 비어 있는 아래쪽에 띄우는 안내. 누르면 이 화면의 크기로 되돌린다(#358).
export function FollowNote({ top, onUse }: { top: number; onUse: () => void }): React.ReactElement {
  return <button type="button" className="terminal-follow-note" style={{ top }} onPointerDown={(event) => { event.preventDefault(); onUse(); }} onClick={onUse}>{t("다른 기기 크기에 맞춰져 있습니다. 누르면 이 화면에 맞춥니다.")}</button>;
}
