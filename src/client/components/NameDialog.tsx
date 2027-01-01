import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useDialogHistory } from "../lib/dialog-history";
import { t } from "../lib/i18n";

interface NameDialogProps {
  title: string;
  hint: string;
  action: string;
  initial: string;
  // 파일 경로를 받는 창. 빗금을 다듬고, 이름 부분만 골라 두고, 바꾸지 않았으면 그냥 닫는다.
  isPath?: boolean;
  onSubmit: (value: string) => Promise<void>;
  onDone?: (value: string) => void;
  onClose: () => void;
}

// 이름이나 경로를 받는 공용 창(#301, #459). Electron은 브라우저의 prompt 창을 지원하지 않아 이것을 쓴다.
export function NameDialog({ title, hint, action, initial, isPath = false, onSubmit, onDone, onClose }: NameDialogProps): React.ReactElement {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const dismiss = useDialogHistory(true, onClose, "name");
  // 경로는 이름만 바로 고칠 수 있게 폴더와 확장자를 뺀 부분을, 그 밖에는 전체를 골라 둔다. 닫히면 누르던 곳으로 돌아간다.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const start = isPath ? initial.lastIndexOf("/") + 1 : 0;
    const dot = isPath ? initial.lastIndexOf(".") : -1;
    input.current?.focus();
    input.current?.setSelectionRange(start, dot > start ? dot : initial.length);
    return () => { if (before?.isConnected) before.focus(); };
  }, []);

  // 서버가 받아들인 뒤에만 창을 닫는다. 실패하면 적은 이름을 그대로 두고 이유를 보여 준다.
  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    const next = isPath ? value.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "") : value.trim();
    if (!next || busy) return;
    if (isPath && next === initial) { dismiss(); return; }
    setBusy(true);
    setError("");
    try {
      await onSubmit(next);
      dismiss(() => onDone?.(next));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("처리하지 못했습니다."));
      setBusy(false);
      // 단추로 보냈으면 초점이 빠져 Esc가 듣지 않는다.
      input.current?.focus();
    }
  }

  return createPortal(<div className="modal-backdrop" role="presentation">
    <section className="repository-project-dialog" role="dialog" aria-modal="true" aria-label={title} onKeyDown={(event) => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
      // 뒤에 있는 창까지 Esc가 가지 않게 한다.
      event.preventDefault();
      event.stopPropagation();
      if (!busy) dismiss();
    }}>
      <header><h2>{title}</h2><button type="button" className="icon-button" aria-label={t("닫기")} disabled={busy} onClick={() => dismiss()}><X size={18} aria-hidden="true" /></button></header>
      <form className="project-form" onSubmit={(event) => void submit(event)}>
        <label>{hint}<input ref={input} value={value} onChange={(event) => setValue(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault(); }} autoComplete="off" autoCapitalize="off" spellCheck={false} /></label>
        {error && <div className="error" role="alert">{error}</div>}
        <div className="dialog-actions"><button type="button" disabled={busy} onClick={() => dismiss()}>{t("취소")}</button><button className="primary" disabled={busy || !value.trim()}>{busy ? t("처리 중…") : action}</button></div>
      </form>
    </section>
  </div>, document.body);
}
