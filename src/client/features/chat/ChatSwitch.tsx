import React, { useState } from "react";
import { api } from "../../api";
import { t } from "../../lib/i18n";
import { useDetailNotice } from "./detail-tabs";

interface ChatSwitchProps {
  title: string;
  label: string;
  description: string;
  enabled: boolean;
  // 켜고 끈 값을 저장할 주소
  path: string;
  // 켜 두면 위험한 설정일 때, 상태 탭에 보일 짧은 말
  risk?: string;
  // 바로 위 카드와 같은 제목이면 제목을 되풀이하지 않는다.
  follows?: boolean;
  onChanged: () => Promise<void> | void;
  children?: React.ReactNode;
}

// 채팅마다 켜고 끄는 설정 한 칸. 누르면 바로 저장하고 채팅 목록을 다시 읽는다.
export function ChatSwitch({ follows, title, label, description, enabled, path, risk, onChanged, children }: ChatSwitchProps): React.ReactElement {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const section = useDetailNotice(title, enabled && risk ? "risk" : null, risk, path);
  async function toggle(): Promise<void> {
    setSaving(true); setError("");
    try { await api(path, { method: "PUT", body: JSON.stringify({ enabled: !enabled }) }); await onChanged(); } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("바꾸지 못했습니다."));
    } finally { setSaving(false); }
  }
  return <section ref={section}>{!follows && <h3>{title}</h3>}
    <label className="chat-detail-switch"><input type="checkbox" role="switch" checked={enabled} disabled={saving} onChange={() => void toggle()} />{label}</label>
    <p>{description}</p>
    {error && <p className="chat-detail-error" role="alert">{error}</p>}
    {children}
  </section>;
}
