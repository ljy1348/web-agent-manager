import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useDialogHistory } from "../../lib/dialog-history";
import { t } from "../../lib/i18n";

interface FileNameDialogProps {
  title: string;
  hint: string;
  action: string;
  initial: string;
  onSubmit: (value: string) => Promise<void>;
  onDone: (value: string) => void;
  onClose: () => void;
}

// 새 파일·새 폴더의 이름이나 옮길 경로를 받는 창(#301).
export function FileNameDialog({ title, hint, action, initial, onSubmit, onDone, onClose }: FileNameDialogProps): React.ReactElement {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const dismiss = useDialogHistory(true, onClose, "file-name");
  // 이름만 바로 고칠 수 있게 폴더와 확장자를 뺀 부분을 골라 둔다.
  useEffect(() => {
    const start = initial.lastIndexOf("/") + 1;
    const dot = initial.lastIndexOf(".");
    input.current?.focus();
    input.current?.setSelectionRange(start, dot > start ? dot : initial.length);
  }, []);

  // 서버가 받아들인 뒤에만 창을 닫는다. 실패하면 적은 이름을 그대로 두고 이유를 보여 준다.
  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    const next = value.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    if (!next || busy) return;
    if (next === initial) { dismiss(); return; }
    setBusy(true);
    setError("");
    try {
      await onSubmit(next);
      dismiss(() => onDone(next));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("처리하지 못했습니다."));
      setBusy(false);
    }
  }

  return createPortal(<div className="modal-backdrop" role="presentation">
    <section className="repository-project-dialog" role="dialog" aria-modal="true" aria-label={title} onKeyDown={(event) => { if (event.key === "Escape" && !event.nativeEvent.isComposing && !busy) dismiss(); }}>
      <header><h2>{title}</h2><button type="button" className="icon-button" aria-label={t("닫기")} disabled={busy} onClick={() => dismiss()}><X size={18} aria-hidden="true" /></button></header>
      <form className="project-form" onSubmit={(event) => void submit(event)}>
        <label>{hint}<input ref={input} value={value} onChange={(event) => setValue(event.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} /></label>
        {error && <div className="error" role="alert">{error}</div>}
        <div className="dialog-actions"><button type="button" disabled={busy} onClick={() => dismiss()}>{t("취소")}</button><button className="primary" disabled={busy || !value.trim()}>{busy ? t("처리 중…") : action}</button></div>
      </form>
    </section>
  </div>, document.body);
}
