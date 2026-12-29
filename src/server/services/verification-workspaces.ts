import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppDatabase } from "../core/database";
import { managedProjectlessWorkspace } from "./projectless";
import { assertTaskBranch, checkoutBundle, MAX_BUNDLE_BYTES } from "./task-workspaces";

export const VERIFICATION_NAME = /^verify-[0-9a-f]{8}-/;
const KEEP_MS = 3 * 24 * 60 * 60_000;

// 받은 코드를 '프로젝트 없음' 아래 새 폴더에 푼다. 같은 프로젝트가 등록되지 않은 컴퓨터에서도 처음 받은 사람처럼 확인할 수 있다(#211).
export async function createVerificationWorkspace(root: string, input: { branch?: unknown; bundle?: unknown }, now = new Date()): Promise<string> {
  const { bundle } = input;
  if (typeof input.bundle !== "string" || !input.bundle || input.bundle.length > MAX_BUNDLE_BYTES * 1.4) throw new Error("확인할 코드가 올바르지 않습니다.");
  return newVerificationFolder(root, input.branch, (folder, branch) => checkoutBundle(folder, branch, bundle as string), now);
}

// 확인용 새 폴더를 만들어 코드를 채운다. 채우지 못하면 폴더를 남기지 않는다.
export async function newVerificationFolder(root: string, branchName: unknown, fill: (folder: string, branch: string) => Promise<void>, now = new Date()): Promise<string> {
  const branch = assertTaskBranch(branchName);
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
  const folder = path.join(root, date, `verify-${branch.split("/")[1]}-${crypto.randomBytes(3).toString("hex")}`);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  try { await fill(folder, branch); } catch (error) { fs.rmSync(folder, { recursive: true, force: true }); throw error; }
  return fs.realpathSync(folder);
}

// 다른 컴퓨터가 알려 준 폴더가 WAM이 확인용으로 만든 폴더인지 본다. 아무 폴더에서나 실행하게 하지 않는다.
export function requireVerificationWorkspace(database: AppDatabase, value: unknown): string {
  const folder = typeof value === "string" && fs.existsSync(value) ? fs.realpathSync(value) : "";
  if (!folder || !VERIFICATION_NAME.test(path.basename(folder)) || managedProjectlessWorkspace(database, folder) !== folder) throw new Error("확인용으로 만든 폴더가 아닙니다.");
  return folder;
}

// WAM이 확인용으로 만든 폴더를 모두 찾는다.
export function listVerificationFolders(root: string): string[] {
  const directories = (folder: string): string[] => fs.existsSync(folder) ? fs.readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name) : [];
  return directories(root).filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name)).flatMap((date) => directories(path.join(root, date)).filter((name) => VERIFICATION_NAME.test(name)).map((name) => path.join(root, date, name)));
}

// 쓰지 않은 지 사흘이 지난 확인용 폴더를 치운다. 채팅이 켜져 있거나 사용자가 이어 쓴 폴더는 남긴다.
export async function cleanVerificationWorkspaces(database: AppDatabase, root: string, now = Date.now()): Promise<number> {
  let removed = 0;
  for (const folder of listVerificationFolders(root)) {
    if (now - fs.statSync(folder).mtimeMs < KEEP_MS) continue;
    const used = database.prepare("SELECT 1 FROM chats WHERE worktree_path = ? AND (status NOT IN ('stopped', 'error') OR origin <> 'delegation' OR updated_at > datetime('now', '-3 days'))").get(folder);
    if (used) continue;
    // 컨테이너가 다른 사용자로 쓴 파일은 지우지 못할 수 있다. 하나가 실패해도 나머지는 치운다.
    try { await fs.promises.rm(folder, { recursive: true, force: true }); removed += 1; } catch { /* 다음 주기에 다시 한다. */ }
  }
  return removed;
}
