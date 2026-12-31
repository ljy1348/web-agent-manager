import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPackage } from "@electron/asar";
import { afterEach, describe, expect, it } from "vitest";
import { binaryTarget, packageProblems } from "../scripts/check-desktop-packages.mjs";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

// 운영체제를 알아보는 데 필요한 머리말만 있는 실행 파일.
function binary(target: "mac" | "windows" | "linux" | "arm-linux" | "intel-mac"): Buffer {
  const data = Buffer.alloc(256);
  if (target === "windows") { data.write("MZ"); data.writeUInt32LE(128, 60); data.write("PE\0\0", 128); data.writeUInt16LE(0x8664, 132); }
  else if (target.endsWith("mac")) { data.writeUInt32LE(0xfeedfacf, 0); data.writeUInt32LE(target === "mac" ? 0x0100000c : 0x01000007, 4); }
  else { data.writeUInt32BE(0x7f454c46, 0); data[4] = 2; data.writeUInt16LE(target === "linux" ? 62 : 183, 18); }
  return data;
}

// 파일을 폴더째 만든다.
function put(root: string, files: Record<string, string | Buffer>): void {
  for (const [name, content] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), content); }
}

// 소스와, 그 소스로 만든 윈도우 앱(asar)을 만든다.
async function windowsApp(): Promise<{ check: () => string[]; unpacked: string; source: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-packages-")); roots.push(root);
  const source = path.join(root, "source"); const output = path.join(root, "output"); const resources = path.join(output, "win-unpacked/resources"); const unpacked = path.join(resources, "app.asar.unpacked");
  const code = { "electron/main.cjs": "main", "dist/server/index.js": "server", "skills/a/SKILL.md": "skill" };
  put(source, { ...code, "package.json": "{}" }); put(path.join(root, "packed"), { ...code, "package.json": '{"version":"1.0.0-preview.7"}' });
  fs.mkdirSync(resources, { recursive: true }); await createPackage(path.join(root, "packed"), path.join(resources, "app.asar"));
  put(unpacked, { "dist/server/index.js": "server", "skills/a/SKILL.md": "skill", "package.json": '{"version":"1.0.0-preview.7"}' });
  put(path.join(output, "win-unpacked"), { "web-agent-manager.exe": binary("windows"), "resources/node/node.exe": binary("windows") });
  put(path.join(unpacked, "node_modules"), Object.fromEntries([
    "better-sqlite3/build/Release/better_sqlite3.node", "@node-datachannel/win32-x64-msvc/node_datachannel.node",
    ...["conpty.node", "conpty_console_list.node", "conpty/conpty.dll", "conpty/OpenConsole.exe"].map((name) => `node-pty/prebuilds/win32-x64/${name}`),
  ].map((name) => [name, binary("windows")])));
  put(path.join(unpacked, "node_modules"), { "node-pty/prebuilds/darwin-arm64/pty.node": binary("mac") });
  return { check: () => packageProblems({ target: "windows", output, source, version: "1.0.0-preview.7" }), unpacked, source };
}

describe("한 컴퓨터에서 만든 여러 운영체제의 앱 확인(#328)", () => {
  it("실행 파일이 어느 운영체제와 프로세서용인지 머리말로 구분한다", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-binary-")); roots.push(root);
    const read = (content: Buffer): string | null => { fs.writeFileSync(path.join(root, "a"), content); return binaryTarget(path.join(root, "a")); };
    expect((["mac", "windows", "linux", "arm-linux", "intel-mac"] as const).map((target) => read(binary(target)))).toEqual(["mac", "windows", "linux", null, null]);
    expect([read(Buffer.from("짧은 글")), read(Buffer.alloc(256))]).toEqual([null, null]);
  });

  it("같은 코드와 그 운영체제용 부품이면 문제가 없다", async () => {
    expect((await windowsApp()).check()).toEqual([]);
  });

  it("다른 운영체제의 부품이나 빠진 부품을 찾는다", async () => {
    const { check, unpacked } = await windowsApp();
    put(path.join(unpacked, "node_modules"), { "better-sqlite3/build/Release/better_sqlite3.node": binary("mac"), "@node-datachannel/darwin-arm64/node_datachannel.node": binary("mac") });
    fs.rmSync(path.join(unpacked, "node_modules/node-pty/prebuilds/win32-x64/conpty.node"));
    const problems = check().map((item) => item.replaceAll("\\", "/"));
    expect(problems).toHaveLength(3);
    for (const part of ["아닌 부품: resources/app.asar.unpacked/node_modules/better-sqlite3", "아닌 부품: resources/app.asar.unpacked/node_modules/@node-datachannel/darwin-arm64", "빠진 부품: resources/app.asar.unpacked/node_modules/node-pty/prebuilds/win32-x64/conpty.node"]) expect(problems.some((item) => item.includes(part))).toBe(true);
  });

  it("다른 코드로 만든 앱을 찾는다", async () => {
    const { check, unpacked, source } = await windowsApp();
    put(source, { "electron/main.cjs": "새 main", "dist/new.js": "a" }); put(unpacked, { "dist/old.js": "a", "package.json": '{"version":"1.0.0-preview.6"}' });
    expect(check()).toEqual(["버전이 다릅니다: 1.0.0-preview.6", "내용이 다른 파일: electron/main.cjs", "빠진 파일: dist/new.js", "더 들어간 파일: dist/old.js"]);
  });

  it("미리보기를 만드는 스크립트는 GitHub에 빌드를 맡기지 않고, 세 앱을 확인한 뒤에만 공개한다", () => {
    const script = fs.readFileSync("scripts/build-desktop-local.sh", "utf8");
    expect(script).not.toContain("gh workflow run");
    expect(script.indexOf("scripts/check-desktop-packages.mjs")).toBeGreaterThan(script.lastIndexOf("npx electron-builder"));
    expect(script.indexOf("gh release create")).toBeGreaterThan(script.indexOf("scripts/check-desktop-packages.mjs"));
  });
});
