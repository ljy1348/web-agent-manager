import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPrivateFcmEnv, loadServerEnv, parseAllowedRoots, readProductEnv, resolveHomeDir } from "../src/server/core/config";
import { WINDOWS } from "./support/platform";

const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  while (temporaryDirectories.length) fs.rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
});

describe("loadPrivateFcmEnv", () => {
  it("소유자 전용 서버 설정만 읽고 그룹에 노출된 파일은 거부한다", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-fcm-env-"));
    temporaryDirectories.push(dataDir);
    const secretDir = path.join(dataDir, "secrets");
    fs.mkdirSync(secretDir, { mode: 0o700 });
    const filename = path.join(secretDir, "fcm.env");
    fs.writeFileSync(filename, "WEB_AGENT_MANAGER_FCM_ENABLED=1\nWEB_AGENT_MANAGER_FCM_PROJECT_ID=private-project\n", { mode: 0o600 });
    vi.stubEnv("WEB_AGENT_MANAGER_DATA_DIR", dataDir);
    vi.stubEnv("WEB_AGENT_MANAGER_FCM_ENABLED", undefined);
    vi.stubEnv("WEB_AGENT_MANAGER_FCM_PROJECT_ID", undefined);

    expect(loadPrivateFcmEnv()).toBe(true);
    expect(process.env.WEB_AGENT_MANAGER_FCM_ENABLED).toBe("1");
    expect(process.env.WEB_AGENT_MANAGER_FCM_PROJECT_ID).toBe("private-project");

    // Windows의 권한은 파일마다가 아니라 폴더 접근 권한으로 제한한다(#245).
    if (WINDOWS) return;
    fs.chmodSync(filename, 0o640);
    expect(() => loadPrivateFcmEnv()).toThrow("현재 사용자만 읽을 수 있는 일반 파일");
  });
});

describe("loadServerEnv", () => {
  it("파일이 없으면 넘어가고, 있으면 읽되 이미 지정된 환경변수는 유지한다", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-server-env-"));
    temporaryDirectories.push(dataDir);
    vi.stubEnv("WEB_AGENT_MANAGER_DATA_DIR", dataDir);
    vi.stubEnv("WEB_AGENT_MANAGER_PUBLIC_URL", undefined);
    vi.stubEnv("WEB_AGENT_MANAGER_TRUSTED_PROXIES", "10.0.0.1");
    expect(loadServerEnv()).toBe(false);

    const filename = path.join(dataDir, "server.env");
    fs.writeFileSync(filename, "WEB_AGENT_MANAGER_PUBLIC_URL=https://wam.example.com\nWEB_AGENT_MANAGER_TRUSTED_PROXIES=10.0.0.9\n", { mode: 0o600 });
    expect(loadServerEnv()).toBe(true);
    expect(process.env.WEB_AGENT_MANAGER_PUBLIC_URL).toBe("https://wam.example.com");
    expect(process.env.WEB_AGENT_MANAGER_TRUSTED_PROXIES).toBe("10.0.0.1");

    if (WINDOWS) return;
    fs.chmodSync(filename, 0o644);
    expect(() => loadServerEnv()).toThrow("서버 환경 파일은 현재 사용자만");
  });
});

describe("readProductEnv", () => {
  it("새 환경변수를 우선하고 기존 MYAGENT 변수도 호환값으로 읽는다", () => {
    vi.stubEnv("MYAGENT_PORT", "4000");
    expect(readProductEnv("PORT")).toBe("4000");
    vi.stubEnv("WEB_AGENT_MANAGER_PORT", "4317");
    expect(readProductEnv("PORT")).toBe("4317");
  });
});

describe("resolveHomeDir", () => {
  it("설치 경로가 /home/계정 아래면 프로세스 실행 계정과 무관하게 그 계정 홈을 반환한다", () => {
    // 실제 장애 사례: systemd가 root로 web-agent-manager를 띄우면 os.homedir()은 /root를 반환해
    // /home/testuser 하위 프로젝트 경로와 전혀 매칭되지 않았다.
    expect(resolveHomeDir("/home/testuser/web-agent-manager")).toBe("/home/testuser");
    expect(resolveHomeDir("/home/testuser/apps/web-agent-manager")).toBe("/home/testuser");
    expect(resolveHomeDir("/home/deploy/services/web-agent-manager")).toBe("/home/deploy");
  });

  it("/home 하위가 아닌 설치 경로는 os.homedir()로 폴백한다", () => {
    const spy = vi.spyOn(os, "homedir").mockReturnValue("/opt/fallback-home");
    expect(resolveHomeDir("/opt/web-agent-manager")).toBe("/opt/fallback-home");
    spy.mockRestore();
  });
});

describe("parseAllowedRoots", () => {
  it("미설정 또는 빈 값이면 전체 파일시스템을 기본 허용한다", () => {
    const everywhere = WINDOWS ? expect.arrayContaining([path.resolve("/")]) : [path.resolve("/")];
    expect(parseAllowedRoots(undefined)).toEqual(everywhere);
    expect(parseAllowedRoots("")).toEqual(everywhere);
    expect(parseAllowedRoots(" , ")).toEqual(everywhere);
  });

  it("명시한 경로가 있으면 해당 경로만 정규화한다", () => {
    expect(parseAllowedRoots(" /home/testuser, /srv/projects ")).toEqual([
      path.resolve("/home/testuser"),
      path.resolve("/srv/projects"),
    ]);
  });
});
