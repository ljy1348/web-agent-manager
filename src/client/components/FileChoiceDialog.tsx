import React from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useDialogHistory } from "../lib/dialog-history";

// 답변에 적힌 이름의 파일이 여러 개일 때 열 파일을 고르는 창(#131).
export function FileChoiceDialog({ files, onClose, onSelect }: { files: string[]; onClose: () => void; onSelect: (path: string) => void }): React.ReactElement {
  const dismiss = useDialogHistory(true, onClose, "file-choice");
  return createPortal(<div className="modal-backdrop" role="presentation">
    <section className="repository-project-dialog" role="dialog" aria-modal="true" aria-labelledby="file-choice-title">
      <header><h2 id="file-choice-title">어느 파일을 열까요?</h2><button type="button" className="icon-button" aria-label="닫기" onClick={() => dismiss()}><X size={18} aria-hidden="true" /></button></header>
      <div className="file-choice-list">{files.map((file) => <button key={file} type="button" onClick={() => dismiss(() => onSelect(file))}>{file}</button>)}</div>
    </section>
  </div>, document.body);
}
