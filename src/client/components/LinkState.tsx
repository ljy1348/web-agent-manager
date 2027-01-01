import React from "react";
import { useScreenLink } from "../lib/direct-socket";
import { t } from "../lib/i18n";
import "./link-state.css";

// 터미널과 브라우저의 장면이 지금 어느 길로 오가는지 보인다(#367). 도구 줄에서는 작은 글자, 단추 안에서는 점 하나다.
export function LinkState({ socket }: { socket: WebSocket | null }): React.ReactElement | null {
  const link = useScreenLink(socket);
  if (!link) return null;
  return <span className={`link-state${link.direct ? " direct" : ""}`} title={link.direct ? t("이 화면과 서버가 바로 주고받습니다") : t("화면과 입력이 메인 주소를 거쳐 갑니다")}>{link.direct ? t("직접 연결") : t("메인 경유")}</span>;
}
