import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error 배포 스크립트는 타입 선언이 없는 일반 모듈이다.
import { assetArguments, describeAsset, renameAssets } from "../scripts/release-assets.mjs";
import { desktopAsset } from "../src/server/services/self-update";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });

// 이름만 있는 빈 파일로 릴리스 폴더를 만든다.
function releaseDir(names: string[]): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wam-assets-")); directories.push(directory);
  for (const name of names) fs.writeFileSync(path.join(directory, name), name);
  return directory;
}

const BUILT = ["0.9.0", "0.9.0-preview.30"].flatMap((version) => [
  `web-agent-manager.Setup.${version}.exe`, `web-agent-manager-${version}-win.zip`, `web-agent-manager-${version}-arm64.dmg`, `web-agent-manager-${version}.dmg`,
  `web-agent-manager-${version}-arm64-mac.zip`, `web-agent-manager-${version}-mac.zip`, `web-agent-manager-${version}.AppImage`, `web-agent-manager_${version}_amd64.deb`,
  ...["linux-x64", "macos-x64", "macos-arm64", "windows-wsl-x64", "windows-x64"].map((target) => `web-agent-manager-server-v${version}-${target}.zip`),
]);

describe("릴리스 파일 구분 (#178)", () => {
  it("설치 파일과 포터블, Mac 종류를 이름으로 구분한다", () => {
    expect(describeAsset("web-agent-manager-0.9.0-win.zip")).toEqual({ name: "web-agent-manager-0.9.0-windows-portable.zip", label: "Windows 포터블 (설치 없이 압축을 풀어 실행)" });
    expect(describeAsset("web-agent-manager-0.9.0-preview.30-arm64.dmg").name).toBe("web-agent-manager-0.9.0-preview.30-mac-apple-silicon.dmg");
    expect(describeAsset("web-agent-manager-0.9.0.dmg").name).toBe("web-agent-manager-0.9.0-mac-intel.dmg");
    expect(describeAsset("web-agent-manager-0.9.0.AppImage").name).toBe("web-agent-manager-0.9.0-linux-portable.AppImage");
    expect(describeAsset("web-agent-manager.Setup.0.9.0.exe").label).toContain("Windows 설치 파일");
  });

  it("모든 파일에 서로 다른 설명이 있고, 정리한 이름에 다시 적용해도 그대로다", () => {
    const names = [...BUILT.filter((name) => !name.includes("preview")), "web-agent-manager-sbom.cdx.json", "SHA256SUMS", "RELEASE-SHA256SUMS"];
    const labels = names.map((name) => describeAsset(name).label);
    expect(labels.every(Boolean)).toBe(true); expect(new Set(labels).size).toBe(names.length);
    for (const name of BUILT) { const once = describeAsset(name); expect(describeAsset(once.name)).toEqual(once); }
  });

  it("이미 설치한 앱이 업데이트할 때 찾는 이름은 바꾸지 않는다", () => {
    for (const [platform, arch] of [["win32", "x64"], ["darwin", "arm64"], ["darwin", "x64"]] as const) {
      const name = desktopAsset("0.9.0-preview.30", platform, arch); expect(BUILT).toContain(name); expect(describeAsset(name).name).toBe(name);
    }
    expect(describeAsset("web-agent-manager-0.9.0-win.zip").name).toBe(desktopAsset("0.9.0", "win32", "x64", true));
  });

  it("폴더의 파일 이름을 바꾸고 gh에 넘길 설명을 붙인다", () => {
    const directory = releaseDir(["web-agent-manager-0.9.0-win.zip", "모르는 파일.txt"]); renameAssets(directory);
    expect(assetArguments(directory)).toEqual([`${path.join(directory, "web-agent-manager-0.9.0-windows-portable.zip")}#Windows 포터블 (설치 없이 압축을 풀어 실행)`, path.join(directory, "모르는 파일.txt")]);
    expect(() => renameAssets(releaseDir(["web-agent-manager-0.9.0-win.zip", "web-agent-manager-0.9.0-windows-portable.zip"]))).toThrow("중복된");
  });
});
