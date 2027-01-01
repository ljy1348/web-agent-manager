import React, { useState } from "react";
import { FileText, LoaderCircle, X } from "lucide-react";
import { attachmentUrl, isImagePath } from "../lib/attachments";
import { attachmentName } from "../lib/draft-attachments";
import { openImageLightbox } from "./ImageLightbox";
import { t } from "../lib/i18n";

export interface PendingUpload { id: string; name: string; progress: number }

// 확장자를 짧은 종류 표시로 바꾼다. 확장자가 없으면 "파일"이다.
function fileKind(name: string): string {
  const extension = /\.([^.]{1,8})$/.exec(name)?.[1];
  return extension ? extension.toUpperCase() : t("파일||하나");
}

// 올린 파일 하나를 사진 미리보기나 이름 카드로 보여준다. 사진을 읽지 못하면 이름 카드로 바꾼다.
function AttachmentCard({ projectId, path, onRemove }: { projectId: number; path: string; onRemove: () => void }): React.ReactElement {
  const [failed, setFailed] = useState(false);
  const name = attachmentName(path);
  const image = isImagePath(path) && !failed;
  const src = attachmentUrl(projectId, path);
  return <li className={`attachment-card${image ? " image" : ""}`} title={name}>
    {image
      ? <button type="button" className="attachment-card-image" aria-label={t("{name} 크게 보기", { name })} onClick={() => openImageLightbox({ src, alt: name })}><img src={src} alt="" onError={() => setFailed(true)} /></button>
      : <><span className="attachment-card-icon"><FileText size={18} aria-hidden="true" /></span><span className="attachment-card-text"><strong>{name}</strong><small>{fileKind(name)}</small></span></>}
    <button type="button" className="attachment-card-remove" aria-label={t("{name} 첨부 제거", { name })} onClick={onRemove}><X size={13} aria-hidden="true" /></button>
  </li>;
}

// 보내기 전 첨부를 입력창 위에 카드로 늘어놓는다. 올리는 중인 파일은 진행률을 보여준다(#233).
export function AttachmentCards({ projectId, paths, pending = [], onRemove }: { projectId: number; paths: string[]; pending?: PendingUpload[]; onRemove: (path: string) => void }): React.ReactElement | null {
  if (!paths.length && !pending.length) return null;
  return <ul className="attachment-cards" aria-label={t("첨부 파일")}>
    {paths.map((path) => <AttachmentCard key={path} projectId={projectId} path={path} onRemove={() => onRemove(path)} />)}
    {pending.map((item) => <li className="attachment-card pending" key={item.id} title={item.name}>
      <span className="attachment-card-icon"><LoaderCircle className="spin" size={18} aria-hidden="true" /></span>
      <span className="attachment-card-text"><strong>{item.name}</strong><small>{t("올리는 중 {percent}%", { percent: Math.round(item.progress * 100) })}</small></span>
    </li>)}
  </ul>;
}
