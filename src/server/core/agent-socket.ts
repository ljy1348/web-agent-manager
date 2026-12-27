import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";

const MAX_SOCKET_PATH = 100;

// 에이전트 브리지 소켓 주소. Linux·macOS는 데이터 폴더의 Unix 소켓, Windows는 파일 경로에 Unix 소켓을 만들 수
// 없어 데이터 폴더마다 고유한 이름 있는 파이프를 쓴다(#142). 서버·MCP 연동 설정·에이전트 스크립트가 함께 쓴다.
export function agentSocketPath(dataDir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") {
    const socket = path.join(dataDir, "web-agent-manager-agent.sock");
    // macOS는 소켓 경로가 103바이트를 넘으면 열지 못한다. 앱의 기본 데이터 폴더는 사용자 이름이 길면 넘으므로 홈 폴더에 짧게 둔다(#246).
    if (Buffer.byteLength(socket) <= MAX_SOCKET_PATH) return socket;
    return path.join(os.homedir(), `.wam-agent-${crypto.createHash("sha256").update(path.resolve(dataDir)).digest("hex").slice(0, 16)}.sock`);
  }
  const key = crypto.createHash("sha256").update(path.win32.resolve(dataDir).toLowerCase()).digest("hex").slice(0, 16);
  return `\\\\.\\pipe\\web-agent-manager-agent-${key}`;
}

export function isNamedPipe(socketPath: string): boolean {
  return socketPath.startsWith("\\\\.\\pipe\\") || socketPath.startsWith("\\\\?\\pipe\\");
}
