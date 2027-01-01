import React, { useEffect, useRef, useState } from "react";
import { Download } from "lucide-react";
import type { BrowserApp } from "../../../shared/browser";
import { apiOn } from "../../api";
import { serverText, t } from "../../lib/i18n";

// 상태를 알 때까지 주소 열기를 미루는 시간. 공식 목록을 확인하느라 답이 늦을 수 있다.
const WAIT_MS = 5_000;
const megabytes = (bytes: number): number => Math.ceil(bytes / 1e6);

// 전용 브라우저가 없고 받을 수 있어, 켜기 전에 사용자가 골라야 하는지. 목록을 확인하지 못했어도 다른 브라우저가 없으면 받아야 한다(#355).
export const needsBrowserApp = (app: BrowserApp | null): boolean => Boolean(app?.supported && !app.version && !app.useInstalled && (app.available || app.job || !app.hasInstalled));

// 채팅이 도는 컴퓨터의 전용 브라우저 상태를 읽고 바꾼다. 받는 동안에는 1초마다 다시 읽는다. 옛 버전의 컴퓨터에는 없어 null로 남는다.
export function useBrowserApp(nodeId: string | null, chatId: number): { app: BrowserApp | null; known: () => Promise<BrowserApp | null>; change: (body: { download?: true; useInstalled?: boolean }) => Promise<void> } {
  const [app, setApp] = useState<BrowserApp | null>(null);
  const first = useRef<Promise<BrowserApp | null>>(Promise.resolve(null));
  const downloading = Boolean(app?.job);
  useEffect(() => {
    let active = true;
    const load = (): Promise<BrowserApp | null> => apiOn(nodeId, `/chats/${chatId}/browser/app`).then((data) => { if (active && data?.app) setApp(data.app); return data?.app ?? null; }).catch(() => null);
    if (!downloading) first.current = load();
    const timer = downloading ? window.setInterval(() => void load(), 1_000) : 0;
    return () => { active = false; window.clearInterval(timer); };
  }, [chatId, downloading]);
  const change = async (body: { download?: true; useInstalled?: boolean }): Promise<void> => { setApp((await apiOn(nodeId, `/chats/${chatId}/browser/app`, { method: "POST", body: JSON.stringify(body) })).app); };
  const known = async (): Promise<BrowserApp | null> => app ?? Promise.race([first.current, new Promise<null>((resolve) => { window.setTimeout(() => resolve(null), WAIT_MS); })]);
  return { app, known, change };
}

// 받은 양과 전체 크기
function Progress({ app }: { app: BrowserApp }): React.ReactElement {
  const total = app.available?.bytes;
  return <><span>{app.job!.checking ? t("받은 전용 브라우저를 풀고 확인하는 중…") : t("전용 브라우저를 받는 중… {done}/{total}MB", { done: megabytes(app.job!.received), total: total ? megabytes(total) : "?" })}</span>
    <progress aria-label={t("받은 정도")} max={total ?? 1} value={app.job!.checking ? undefined : app.job!.received} /></>;
}

// 처음 켜기 전에 크기를 보여 주고 받을지 묻는다. 받는 동안에도 설치된 브라우저를 쓸 수 있다.
export function BrowserAppCard({ app, onDownload, onSkip }: { app: BrowserApp; onDownload: () => void; onSkip: () => void }): React.ReactElement {
  return <div className="browser-empty browser-app"><Download size={28} aria-hidden="true" />
    <b>{t("전용 브라우저가 필요합니다")}</b>
    <p>{t("쓰던 크롬과 섞이지 않게 WAM만 쓰는 브라우저(Brave)를 따로 받습니다. 브라우저가 켜지는 컴퓨터에 한 번만 받으면 됩니다. 보호된 영상을 보는 데 필요한 구글 부품(Widevine)도 함께 받습니다.")}</p>
    {app.job ? <Progress app={app} /> : <button type="button" className="primary" onClick={onDownload}>{app.available ? t("받기 ({size}MB)", { size: megabytes(app.available.bytes) }) : t("받기")}</button>}
    {app.hasInstalled && <button type="button" onClick={onSkip}>{t("이번에는 설치된 크롬으로 열기")}</button>}
  </div>;
}

// 브라우저를 쓰는 동안 보이는 진행 상황, 실패한 이유, 새 버전 안내
export function BrowserAppStatus({ app, running, choosing, switched, onDownload }: { app: BrowserApp; running: boolean; choosing: boolean; switched: boolean; onDownload: () => void }): React.ReactElement {
  const update = app.version && app.available && !app.useInstalled && !app.job;
  return <>
    {app.error && !app.job && !app.useInstalled && <p className="browser-error" role="alert">{serverText({ errorText: app.error })}</p>}
    {app.job && !choosing && <p className="browser-status browser-app"><Progress app={app} /></p>}
    {update && <p className="browser-status browser-app"><span>{t("전용 브라우저의 새 버전이 있습니다.")}</span><button type="button" onClick={onDownload}>{t("업데이트 ({size}MB)", { size: megabytes(app.available!.bytes) })}</button></p>}
    {switched && <p className="browser-status" role="status">{app.useInstalled ? t("이 컴퓨터에서는 설치된 크롬으로 엽니다. 맥에서는 쓰던 크롬과 Dock에서 겹칠 수 있습니다.") : t("이 컴퓨터에서는 전용 브라우저로 엽니다.")}{running && ` ${t("브라우저를 껐다 켜면 바뀝니다.")}`}</p>}
  </>;
}
