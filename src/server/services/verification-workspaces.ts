import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppDatabase } from "../core/database";
import { managedProjectlessWorkspace } from "./projectless";
import { assertTaskBranch, checkoutBundle, MAX_BUNDLE_BYTES } from "./task-workspaces";

const FOLDER_NAME = /^verify-[0-9a-f]{8}-/;
const KEEP_MS = 3 * 24 * 60 * 60_000;

// 받은 코드를 '프로젝트 없음' 아래 새 폴더에 푼다. 같은 프로젝트가 등록되지 않은 컴퓨터에서도 처음 받은 사람처럼 확인할 수 있다(#211).
export async function createVerificationWorkspace(root: string, input: { branch?: unknown; bundle?: unknown }, now = new Date()): Promise<string> {
  const branch = assertTaskBranch(input.branch);
  if (typeof input.bundle !== "string" || !input.bundle || input.bundle.length > MAX_BUNDLE_BYTES * 1.4) throw new Error("확인할 코드가 올바르지 않습니다.");
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
  const folder = path.join(root, date, `verify-${branch.split("/")[1]}-${crypto.randomBytes(3).toString("hex")}`);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  try { await checkoutBundle(folder, branch, input.bundle); } catch (error) { fs.rmSync(folder, { recursive: true, force: true }); throw error; }
  return fs.realpathSync(folder);
}

// 다른 컴퓨터가 알려 준 폴더가 WAM이 확인용으로 만든 폴더인지 본다. 아무 폴더에서나 실행하게 하지 않는다.
export function requireVerificationWorkspace(database: AppDatabase, value: unknown): string {
  const folder = typeof value === "string" && fs.existsSync(value) ? fs.realpathSync(value) : "";
  if (!folder || !FOLDER_NAME.test(path.basename(folder)) || managedProjectlessWorkspace(database, folder) !== folder) throw new Error("확인용으로 만든 폴더가 아닙니다.");
  return folder;
}

// 쓰지 않은 지 사흘이 지난 확인용 폴더를 치운다. 채팅이 켜져 있거나 사용자가 이어 쓴 폴더는 남긴다.
export async function cleanVerificationWorkspaces(database: AppDatabase, root: string, now = Date.now()): Promise<number> {
  let removed = 0;
  const directories = (folder: string): string[] => fs.existsSync(folder) ? fs.readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name) : [];
  for (const date of directories(root).filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name))) {
    for (const name of directories(path.join(root, date)).filter((item) => FOLDER_NAME.test(item))) {
      const folder = path.join(root, date, name);
      if (now - fs.statSync(folder).mtimeMs < KEEP_MS) continue;
      const used = database.prepare("SELECT 1 FROM chats WHERE worktree_path = ? AND (status NOT IN ('stopped', 'error') OR origin <> 'delegation' OR updated_at > datetime('now', '-3 days'))").get(folder);
      if (used) continue;
      await fs.promises.rm(folder, { recursive: true, force: true });
      removed += 1;
    }
  }
  return removed;
}
