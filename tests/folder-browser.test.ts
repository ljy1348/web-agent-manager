import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/server/core/database";
import type { AppConfig } from "../src/server/core/config";
import { createFolder, isPrivateMacFolder, listFolders } from "../src/server/services/folder-browser";

const temporary: string[] = [];
afterEach(() => { while (temporary.length) fs.rmSync(temporary.pop()!, { recursive: true, force: true }); });

// 홈과 프로젝트 폴더를 갖춘 임시 환경을 만든다. 허용 범위는 홈까지다.
function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam-folders-")));
  temporary.push(root);
  const home = path.join(root, "home");
  for (const name of ["home/Projects/shop/.git", "home/Projects/app 10", "home/Projects/app 2", "home/.config", "home/work/api", "outside/secret"]) fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(path.join(home, "Projects", "비밀.txt"), "내용");
  const config = { dataDir: path.join(root, "data"), homeDir: home, projectsDir: path.join(home, "Projects"), allowedRoots: [home] } as unknown as AppConfig;
  fs.mkdirSync(config.dataDir);
  const database = openDatabase(config);
  database.prepare("INSERT INTO projects(name, path, source) VALUES ('우리 가게', ?, 'manual')").run(path.join(home, "Projects", "shop"));
  database.prepare("INSERT INTO projects(name, path, source) VALUES ('api', ?, 'manual')").run(path.join(home, "work", "api"));
  return { root, home, config, database };
}

describe("프로젝트 폴더 고르기 (#326)", () => {
  it("폴더만 보여주고 Git 저장소를 먼저, 등록한 폴더는 프로젝트 이름과 함께 알린다", async () => {
    const { home, config, database } = setup();
    const listing = await listFolders(database, config, path.join(home, "Projects"));
    expect(listing.folders.map(({ name, git, project }) => ({ name, git, project }))).toEqual([
      { name: "shop", git: true, project: "우리 가게" }, { name: "app 2", git: false, project: null }, { name: "app 10", git: false, project: null },
    ]);
    expect(listing.parent).toBe(home);
    expect(JSON.stringify(listing)).not.toContain("비밀");
  });

  it("경로가 없으면 홈에서 시작하고, 바로 갈 곳을 겹치지 않게 준다. 숨긴 폴더는 요청할 때만 보인다", async () => {
    const { home, config, database } = setup();
    const listing = await listFolders(database, config, "");
    expect(listing.path).toBe(home);
    // 홈이 허용 범위의 끝이므로 더 위로 갈 수 없다.
    expect(listing.parent).toBeNull();
    expect(listing.folders.map((folder) => folder.name)).toEqual(["Projects", "work"]);
    expect(listing.places.filter((place) => place.kind !== "root")).toEqual([{ kind: "home", path: home }, { kind: "projects", path: path.join(home, "Projects") }, { kind: "recent", path: path.join(home, "work") }]);
    expect((await listFolders(database, config, home, true)).folders.map((folder) => folder.name)).toContain(".config");
  });

  it("허용 범위 밖과 그리로 가는 링크, 없는 폴더, 상대 경로는 열지 않는다", async () => {
    const { root, home, config, database } = setup();
    fs.symlinkSync(path.join(root, "outside"), path.join(home, "link"), process.platform === "win32" ? "junction" : "dir");
    for (const target of [path.join(root, "outside"), path.join(home, "link"), path.join(home, "..", "outside")]) await expect(listFolders(database, config, target)).rejects.toThrow("벗어났습니다");
    await expect(listFolders(database, config, path.join(home, "none"))).rejects.toThrow("찾을 수 없습니다");
    await expect(listFolders(database, config, path.join(home, "Projects", "비밀.txt"))).rejects.toThrow("폴더가 아닙니다");
    await expect(listFolders(database, config, "Projects")).rejects.toThrow("절대 경로");
  });

  it("새 폴더를 만들되 다른 곳에 만들거나 있던 것을 건드리지 않는다", () => {
    const { root, home, config } = setup();
    expect(createFolder(config, home, " 새 프로젝트 ")).toBe(path.join(home, "새 프로젝트"));
    expect(fs.statSync(path.join(home, "새 프로젝트")).isDirectory()).toBe(true);
    expect(() => createFolder(config, home, "work")).toThrow("이미 있습니다");
    for (const name of ["../escape", "a/b", "..", ""]) expect(() => createFolder(config, home, name)).toThrow();
    expect(() => createFolder(config, path.join(root, "outside"), "x")).toThrow("벗어났습니다");
    expect(fs.readdirSync(path.join(root, "outside"))).toEqual(["secret"]);
  });

  it("macOS에서 권한 창을 띄우는 폴더는 들어가기 전에 확인하지 않는다", () => {
    const check = (target: string, platform: NodeJS.Platform = "darwin") => isPrivateMacFolder(target, "/Users/me", platform);
    for (const target of ["/Users/me/Documents", "/Users/me/Downloads", "/Users/me/Library", "/Users/me/Library/Containers/app", "/Volumes/USB"]) expect(check(target)).toBe(true);
    for (const target of ["/Users/me/Projects", "/Users/me/Documents/shop", "/Users/me/dev/Documents"]) expect(check(target)).toBe(false);
    expect(check("/Users/me/Documents", "linux")).toBe(false);
  });
});
