import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { AppDatabase } from "../core/database";
import type { DockerState } from "../../shared/work-routing";
import { listVerificationFolders, VERIFICATION_NAME } from "./verification-workspaces";

export type DockerRun = (args: string[]) => Promise<string>;

const run = promisify(execFile);
const docker: DockerRun = async (args) => (await run("docker", args, { timeout: args[0] === "version" ? 5_000 : 60_000, maxBuffer: 5 * 1024 * 1024, windowsHide: true })).stdout.trim();

// 이 컴퓨터에서 도커를 쓸 수 있는지 본다(#214).
export async function dockerState(execute: DockerRun = docker): Promise<DockerState> {
  try { return await execute(["version", "--format", "{{.Server.Version}}"]) ? "ready" : "stopped"; } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "stopped"; }
}

const CACHE_MS = 15_000;
let cached: { at: number; state: Promise<DockerState> } | null = null;
// 컴퓨터 정보를 모을 때마다 도커를 새로 부르지 않게 잠깐 기억한다.
export function localDockerState(now = Date.now()): Promise<DockerState> {
  if (!cached || now - cached.at > CACHE_MS) cached = { at: now, state: dockerState() };
  return cached.state;
}

const lines = (text: string): string[] => text.split(/\r?\n/).filter(Boolean);
// 이름 맨 앞이 확인용 폴더 이름이면 그 폴더 이름을 돌려준다. 폴더 이름에는 무작위 글자가 있어 사용자의 것과 겹치지 않는다.
const ownerOf = (name: string): string | null => /^verify-[0-9a-f]{8}-[0-9a-f]{6}(?=$|[-_])/.exec(name)?.[0] ?? null;

// 끝난 확인 채팅이 띄워 둔 컨테이너, 네트워크, 볼륨, 이미지를 지운다. 이 WAM이 만든 확인용 폴더의 것만 지우고 나머지는 건드리지 않는다.
export async function cleanDockerLeftovers(database: AppDatabase, root: string, execute: DockerRun = docker): Promise<number> {
  const chats = database.prepare("SELECT worktree_path AS folder, status, origin FROM chats WHERE worktree_path LIKE '%verify-%'").all() as Array<{ folder: string; status: string; origin: string }>;
  const folders = new Map(listVerificationFolders(root).map((folder) => [path.basename(folder), folder]));
  for (const chat of chats) if (VERIFICATION_NAME.test(path.basename(chat.folder))) folders.set(path.basename(chat.folder), chat.folder);
  // 켜져 있거나 사용자가 이어 쓰는 채팅의 것은 남긴다. 아직 채팅을 열지 않은 새 폴더도 남긴다.
  const finished = new Set([...folders].filter(([, folder]) => { const mine = chats.filter((chat) => chat.folder === folder); return mine.length ? mine.every((chat) => chat.origin === "delegation" && ["stopped", "error"].includes(chat.status)) : !fs.existsSync(folder); }).map(([name]) => name));
  if (!finished.size || await dockerState(execute) !== "ready") return 0;
  let removed = 0;
  const remove = async (command: string[], ids: string[]): Promise<void> => { for (const id of ids) { try { await execute([...command, id]); removed += 1; } catch { /* 다른 곳에서 쓰는 중이면 다음 주기에 다시 한다. */ } } };
  const containers = lines(await execute(["ps", "-a", "--format", "{{.ID}}\t{{.Names}}\t{{.Label \"com.docker.compose.project.working_dir\"}}"])).map((line) => line.split("\t"));
  await remove(["rm", "-f", "-v"], containers.filter(([, name, folder]) => {
    const inside = [...finished].some((item) => { const relative = path.relative(folders.get(item)!, folder || "/"); return Boolean(folder) && !relative.startsWith("..") && !path.isAbsolute(relative); });
    return inside || finished.has(ownerOf(name) ?? "");
  }).map(([id]) => id));
  for (const kind of ["network", "volume"]) await remove([kind, "rm"], lines(await execute([kind, "ls", "--format", "{{.Name}}"])).filter((name) => finished.has(ownerOf(name) ?? "")));
  await remove(["image", "rm"], lines(await execute(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}"])).filter((name) => finished.has(ownerOf(name) ?? "")));
  return removed;
}

// 확인하는 채팅이 도커를 쓸 때 지킬 것. 사용자가 쓰던 컨테이너와 볼륨을 건드리지 않게 한다.
export const DOCKER_CHECK_RULES = [
  "도커는 `docker compose -p <현재 폴더 이름>`처럼 프로젝트 이름을 현재 폴더 이름으로 정해 쓰세요. `docker run`은 `--name <현재 폴더 이름>-…`로 이름을 붙이세요. 이미 있던 컨테이너, 볼륨, 이미지는 멈추거나 지우지 마세요. `docker system prune`도 쓰지 마세요.",
  "포트가 겹치면 이 폴더의 `compose.override.yaml`에서만 바꾸세요. 끝나면 `docker compose -p <현재 폴더 이름> down -v`로 직접 띄운 것만 정리하세요.",
];
