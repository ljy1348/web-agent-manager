import React, { useEffect, useState } from "react";
import { CircleAlert, Keyboard, MousePointerClick } from "lucide-react";
import { withoutQuery, type BrowserDevice, type BrowserPick, type BrowserProblem } from "../../../shared/browser";
import { apiOn } from "../../api";
import { t } from "../../lib/i18n";

// 채팅 입력창에 넣을 글과 캡처. 보내는 것은 사용자가 확인한 뒤에 한다.
export type AskInChat = (text: string, image?: File) => void;

function problemLine({ kind, text, url, count }: BrowserProblem): string {
  return `${kind === "request" ? `${text} ${url}` : url ? `${text} (${url})` : text}${count > 1 ? ` ×${count}` : ""}`;
}

// 메뉴 안에서 페이지를 볼 크기를 고른다(#292). AI가 잠깐 바꾼 크기는 고른 것으로 보이지 않게 해, 무엇을 골라도 내 크기로 돌아오게 한다.
export function BrowserSizeSelect({ mine, byAgent, device, onDevice }: { mine: "phone" | "tablet" | null; byAgent: boolean; device: BrowserDevice; onDevice: (device: BrowserDevice) => void }): React.ReactElement {
  return <label className="browser-size"><span>{t("화면 크기")}</span><select value={byAgent ? "" : device} onChange={(event) => onDevice(event.target.value as BrowserDevice)}>
    {byAgent && <option value="" disabled>{t("AI가 보는 크기")}</option>}
    <option value="fit">{t("칸에 맞춤")}</option><option value="phone">{mine === "phone" ? t("휴대폰 (내 화면)") : `${t("휴대폰")} 390`}</option><option value="tablet">{mine === "tablet" ? t("태블릿 (내 화면)") : `${t("태블릿")} 820`}</option><option value="desktop">PC 1440</option>
  </select></label>;
}

// 탭 줄 오른쪽의 오류·요소 고르기·글자 입력 단추(#292, #364). 할 수 없는 것은 넘기지 않는다.
export function BrowserTools({ problems, showProblems, onProblems, picking, onPick, typing, onType }: { problems: number; showProblems: boolean; onProblems: () => void; picking: boolean; onPick?: () => void; typing: boolean; onType?: () => void }): React.ReactElement {
  return <div className="browser-tools">
    {problems > 0 && <button type="button" className="browser-problem-count" aria-label={t("오류 {count}", { count: problems })} title={t("오류 {count}", { count: problems })} aria-pressed={showProblems} onClick={onProblems}><CircleAlert size={16} aria-hidden="true" />{problems}</button>}
    {onPick && <button type="button" className="icon-button" aria-label={t("요소 고르기")} title={t("요소 고르기")} aria-pressed={picking} onClick={onPick}><MousePointerClick size={17} aria-hidden="true" /></button>}
    {onType && <button type="button" className="icon-button" aria-label={t("글자 입력")} title={t("글자 입력")} aria-pressed={typing} onClick={onType}><Keyboard size={18} aria-hidden="true" /></button>}
  </div>;
}

// 지금 화면에서 난 오류를 보여주고 채팅으로 보낸다.
export function BrowserProblemList({ nodeId, chatId, url, count, onAsk }: { nodeId: string | null; chatId: number; url: string; count: number; onAsk: AskInChat }): React.ReactElement {
  const [problems, setProblems] = useState<BrowserProblem[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void apiOn(nodeId, `/chats/${chatId}/browser/problems`).then((data) => { if (active) { setProblems(data.problems); setError(""); } }).catch((caught: unknown) => { if (active) setError(caught instanceof Error ? caught.message : t("요청을 처리하지 못했습니다.")); });
    return () => { active = false; };
  }, [chatId, url, count]);
  return <section className="browser-problems" aria-label={t("화면 오류")}>
    <ul>{problems.map((problem, index) => <li key={index}><b>{problem.kind === "request" ? t("요청 실패") : t("코드 오류")}</b><span>{problemLine(problem)}</span></li>)}</ul>
    {error && <p className="browser-error">{error}</p>}
    <button type="button" className="primary" disabled={!problems.length} onClick={() => onAsk([t("브라우저 화면에서 난 오류를 확인하고 고쳐 줘."), t("주소: {url}", { url: withoutQuery(url) }), ...problems.map((problem) => `- ${problemLine(problem)}`)].join("\n"))}>{t("채팅에 넣기")}</button>
  </section>;
}

// base64 캡처를 첨부할 파일로 바꾼다.
function captureFile(image: string): File {
  return new File([Uint8Array.from(atob(image), (letter) => letter.charCodeAt(0))], "browser-element.jpg", { type: "image/jpeg" });
}

// 고른 요소에 무엇을 바랄지 적어 채팅으로 보낸다.
export function BrowserPickForm({ pick, onAsk, onCancel }: { pick: BrowserPick; onAsk: AskInChat; onCancel: () => void }): React.ReactElement {
  const [wish, setWish] = useState("");
  const { rect } = pick;
  const submit = (event: React.FormEvent): void => {
    event.preventDefault();
    onAsk([
      wish.trim(), "", t("브라우저에서 고른 요소"), `- ${t("주소: {url}", { url: pick.url })}`, `- ${t("위치: {selector}", { selector: `\`${pick.selector}\`` })}`,
      ...(pick.text ? [`- ${t("글: {text}", { text: pick.text })}`] : []), `- HTML: \`${pick.html.replaceAll("`", "'")}\``,
      `- ${t("크기: {size}", { size: `${Math.round(rect.width)}×${Math.round(rect.height)} (x ${Math.round(rect.x)}, y ${Math.round(rect.y)})` })}`,
    ].join("\n"), captureFile(pick.image));
  };
  return <form className="browser-pick" aria-label={t("고른 요소 수정 요청")} onSubmit={submit}>
    <p><b>{pick.text || pick.selector}</b>{pick.text && <small>{pick.selector}</small>}</p>
    <textarea aria-label={t("바꾸고 싶은 내용")} placeholder={t("바꾸고 싶은 내용")} rows={2} value={wish} autoFocus onChange={(event) => setWish(event.target.value)} />
    <div><button type="button" onClick={onCancel}>{t("취소")}</button><button type="submit" className="primary" disabled={!wish.trim()}>{t("채팅에 넣기")}</button></div>
  </form>;
}
