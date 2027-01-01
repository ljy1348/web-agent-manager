import React from "react";
import { createLogger } from "../lib/logger";
import { t } from "../lib/i18n";

const log = createLogger("screen-error");

// 화면 한 곳의 오류가 앱 전체를 흰 화면으로 만들지 않게 막고, 메뉴는 그대로 둔 채 다시 열 수 있게 한다(#239).
// resetKey가 바뀌면(다른 탭·채팅으로 이동) 스스로 다시 그린다.
export class ScreenErrorBoundary extends React.Component<{ resetKey: string; children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    log.error("화면을 그리지 못했습니다", `${error instanceof Error ? error.stack ?? error.message : String(error)}${info.componentStack ?? ""}`.slice(0, 2000));
  }

  componentDidUpdate(previous: { resetKey: string }): void {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }

  render(): React.ReactNode {
    if (!this.state.failed) return this.props.children;
    return <div className="screen-error" role="alert">
      <strong>{t("이 화면을 표시하지 못했습니다")}</strong>
      <p>{t("진행 중인 작업은 계속됩니다. 오류 내용은 로그에 남겼습니다.")}</p>
      <div><button type="button" className="primary" onClick={() => this.setState({ failed: false })}>{t("다시 열기")}</button> <button type="button" onClick={() => window.location.reload()}>{t("새로고침")}</button></div>
    </div>;
  }
}
