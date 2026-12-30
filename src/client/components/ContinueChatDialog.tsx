import React, { useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { ApiError } from "../api";
import { useDialogHistory } from "../lib/dialog-history";
import { t } from "../lib/i18n";

export interface ContinueTarget {
  key: string;
  provider: string;
  accountId: number | null;
  label: string;
}

// 지난 대화를 이어받을 계정·공급자와 이어서 할 일을 고르는 창(#127).
export function ContinueChatDialog({ targets, onClose, onContinue }: {
  targets: ContinueTarget[];
  onClose: () => void;
  onContinue: (target: ContinueTarget, instruction: string) => Promise<unknown>;
}): React.ReactElement {
  const [targetKey, setTargetKey] = useState(targets[0]?.key ?? "");
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dismiss = useDialogHistory(true, onClose, "chat-continue");

  // 새 채팅을 만든 뒤 창을 닫는다. 이전 버전 컴퓨터에는 이 기능이 없어 404가 온다.
  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    const target = targets.find((item) => item.key === targetKey);
    if (!target) return;
    setBusy(true);
    setError("");
    try {
      await onContinue(target, instruction);
      dismiss();
    } catch (caught) {
      setError(caught instanceof ApiError && caught.status === 404
        ? t("이 컴퓨터의 WAM이 이어하기를 지원하지 않습니다. 새 버전으로 업데이트해주세요.")
        : caught instanceof Error ? caught.message : t("이어받지 못했습니다."));
      setBusy(false);
    }
  }

  return createPortal(<div className="modal-backdrop" role="presentation">
    <section className="repository-project-dialog" role="dialog" aria-modal="true" aria-labelledby="continue-chat-title">
      <header><h2 id="continue-chat-title">{t("채팅 이어하기")}</h2><button type="button" className="icon-button" aria-label={t("닫기")} disabled={busy} onClick={() => dismiss()}><X size={18} aria-hidden="true" /></button></header>
      <form className="project-form" onSubmit={(event) => void submit(event)}>
        <label>{t("이어서 할 계정")}<select value={targetKey} onChange={(event) => setTargetKey(event.target.value)}>{targets.map((target) => <option key={target.key} value={target.key}>{target.label}</option>)}</select></label>
        <label>{t("이어서 할 일 (선택)")}<textarea rows={3} maxLength={20_000} value={instruction} onChange={(event) => setInstruction(event.target.value)} placeholder={t("비워 두면 어디까지 했는지 정리하고 기다립니다")} /></label>
        <p className="muted">{t("같은 폴더에 새 채팅을 열고 지난 질문과 답변을 넘깁니다. 이 채팅은 그대로 남습니다.")}</p>
        {error && <div className="error">{error}</div>}
        <div className="dialog-actions"><button type="button" onClick={() => dismiss()} disabled={busy}>{t("취소")}</button><button className="primary" disabled={busy || !targetKey}>{busy ? t("여는 중…") : t("이어하기")}</button></div>
      </form>
    </section>
  </div>, document.body);
}
