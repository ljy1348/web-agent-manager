import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentSocketPath, isNamedPipe } from "../src/server/core/agent-socket";

describe("agent bridge socket path (#142)", () => {
  it("keeps the Unix socket in the data folder on Linux and macOS", () => {
    expect(agentSocketPath("/srv/wam/data", "linux")).toBe(path.join("/srv/wam/data", "web-agent-manager-agent.sock"));
    expect(agentSocketPath("/srv/wam/data", "darwin")).toBe(path.join("/srv/wam/data", "web-agent-manager-agent.sock"));
  });

  it("uses a stable per-data-folder named pipe on Windows", () => {
    const pipe = agentSocketPath("C:\\Users\\me\\wam\\data", "win32");
    expect(pipe).toMatch(/^\\\\\.\\pipe\\web-agent-manager-agent-[0-9a-f]{16}$/);
    expect(isNamedPipe(pipe)).toBe(true);
    expect(agentSocketPath("c:\\users\\ME\\wam\\data", "win32")).toBe(pipe);
    expect(agentSocketPath("D:\\wam\\data", "win32")).not.toBe(pipe);
    expect(isNamedPipe("/srv/wam/data/web-agent-manager-agent.sock")).toBe(false);
  });

  // macOS는 소켓 경로가 103바이트를 넘으면 열지 못해 서버가 켜지지 않는다(#246).
  it("데이터 폴더 경로가 길면 홈 폴더의 짧은 소켓을 쓴다", () => {
    const long = `/Users/${"a".repeat(40)}/Library/Application Support/web-agent-manager/data`;
    const socket = agentSocketPath(long, "darwin");
    expect(Buffer.byteLength(socket)).toBeLessThanOrEqual(100);
    expect(agentSocketPath(long, "darwin")).toBe(socket);
    expect(agentSocketPath(`${long}2`, "darwin")).not.toBe(socket);
  });
});
