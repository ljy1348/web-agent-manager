import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { cleanDockerLeftovers, dockerState } from "../src/server/services/docker";
import { connect, installation, runCleanups } from "./support/two-computers";

const cleanups: Array<() => void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); await runCleanups(); });
const name = (id: string): string => `verify-${id.repeat(8)}-abc123`;

// 확인용 폴더와 채팅을 만들고, 도커 명령에는 정해 둔 목록을 돌려준다.
function setup(chats: Array<{ id: string; status: string; origin?: string }>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam-docker-")));
  const database = openDatabase({ dataDir: root, homeDir: root } as AppConfig); cleanups.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'demo', ?)").run(root);
  const folder = (id: string): string => path.join(root, "2026-12-25", name(id));
  chats.forEach(({ id, status, origin = "delegation" }, index) => {
    fs.mkdirSync(folder(id), { recursive: true });
    database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, origin, worktree_path) VALUES (?, 1, 'codex', ?, ?, '확인', ?, ?)").run(index + 1, `t${index}`, status, origin, folder(id));
  });
  const calls: string[] = []; const lists: Record<string, string[]> = {};
  const execute = async (args: string[]): Promise<string> => { if (args[0] === "version") return "29.1.0"; if (args[1] === "ls" || args[0] === "ps") return (lists[args[0]] ?? []).join("\n"); calls.push(args.join(" ")); return ""; };
  return { root, database, folder, calls, lists, execute };
}

describe("도커 (#214)", () => {
  it("설치 여부와 켜져 있는지를 구분한다", async () => {
    expect(await dockerState(async () => "29.1.0")).toBe("ready");
    expect(await dockerState(async () => "")).toBe("stopped");
    expect(await dockerState(async () => { throw new Error("Cannot connect to the Docker daemon"); })).toBe("stopped");
    expect(await dockerState(async () => { throw Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" }); })).toBe("missing");
  });

  it("끝난 확인 채팅이 띄운 것만 지우고 사용자의 컨테이너와 볼륨은 남긴다", async () => {
    const { root, database, folder, calls, lists, execute } = setup([{ id: "a", status: "stopped" }, { id: "b", status: "running" }, { id: "c", status: "stopped", origin: "user" }]);
    fs.mkdirSync(folder("d"), { recursive: true });
    lists.ps = [`1\t${name("a")}-db-1\t${folder("a")}`, `2\t정한이름\t${folder("a")}/server`, "3\tshop-db-1\t/home/me/shop", "4\tredis\t", `5\t${name("b")}-db-1\t${folder("b")}`, `6\t${name("c")}-db-1\t${folder("c")}`, `7\t${name("d")}-db-1\t${folder("d")}`, `8\t${name("e")}-db-1\t/다른/WAM/${name("e")}`];
    lists.network = ["bridge", "shop_default", `${name("a")}_default`, `${name("b")}_default`]; lists.volume = ["shop_db", `my-${name("a")}_db`, `${name("a")}_db`, `${name("a")}4_db`]; lists.image = ["postgres:18", `${name("a")}-app:latest`, `${name("b")}-app:latest`];
    expect(await cleanDockerLeftovers(database, root, execute)).toBe(5);
    expect(calls).toEqual(["rm -f -v 1", "rm -f -v 2", `network rm ${name("a")}_default`, `volume rm ${name("a")}_db`, `image rm ${name("a")}-app:latest`]);
  });

  it("치울 것이 없거나 도커가 없으면 아무것도 하지 않고, 하나를 못 지워도 나머지는 지운다", async () => {
    const none = setup([{ id: "b", status: "running" }]);
    expect(await cleanDockerLeftovers(none.database, none.root, async () => { throw new Error("부르면 안 됨"); })).toBe(0);
    const { root, database, folder, lists, execute } = setup([{ id: "a", status: "stopped" }]);
    expect(await cleanDockerLeftovers(database, root, async () => { throw Object.assign(new Error("x"), { code: "ENOENT" }); })).toBe(0);
    lists.ps = [`1\ta\t${folder("a")}`, `2\tb\t${folder("a")}`];
    expect(await cleanDockerLeftovers(database, root, async (args) => { if (args.at(-1) === "1") throw new Error("사용 중"); return execute(args); })).toBe(1);
  });

  it("연결된 컴퓨터의 도커 상태를 묻고, 옛 버전이나 로그인만 한 사용자에게는 알려 주지 않는다", async () => {
    const { main, link } = await connect(installation([{ name: "shop" }]), installation([]));
    expect(["ready", "stopped", "missing"]).toContain(await main.bridge.dockerAt("node-1"));
    link.supported = false; expect(await main.bridge.dockerAt("node-1")).toBeNull();
    link.supported = true; link.authenticated = false; expect(await main.bridge.dockerAt("node-1")).toBeNull();
  });
});
