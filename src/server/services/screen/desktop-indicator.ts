// 데스크톱 앱이 서버의 표준 출력에서 찾는 줄 머리말. electron/screen-banner.cjs와 같아야 한다.
const MARK = "@@wam-screen-control ";

// 화면을 조작하는 동안 데스크톱 앱이 그 컴퓨터에 표시를 띄우게 하고, 표시의 멈추기를 받는다(#216).
// Volta 같은 대리 실행 파일을 거쳐도 이어지는 표준 입출력을 쓴다. 앱이 띄운 서버가 아니면 아무 일도 하지 않는다.
export function connectDesktopIndicator(stop: () => void, environment = process.env): (active: boolean) => void {
  if (environment.WEB_AGENT_MANAGER_DESKTOP_CONTROL !== "1") return () => undefined;
  let buffer = "";
  process.stdin.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) { if (buffer.slice(0, end).trim() === "screen-stop") stop(); buffer = buffer.slice(end + 1); }
    buffer = buffer.slice(-100);
  }).on("error", () => undefined);
  // 표준 입력을 기다리느라 서버가 꺼지지 않는 일이 없게 한다.
  (process.stdin as unknown as { unref?: () => void }).unref?.();
  return (active) => { process.stdout.write(`${MARK}${active ? "on" : "off"}\n`); };
}
