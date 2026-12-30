import fs from "node:fs";
import path from "node:path";
import type { AppDatabase } from "../core/database";
import { isWithin, realTarget } from "../core/outside-paths";
import type { ProviderLaunchProfile } from "../providers/provider";
import type { Provider } from "../../shared/types";
import { TextError } from "../core/text-error";
import { phrase } from "../../shared/i18n";

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function optionalText(value: unknown, label: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 200 || /[\0\r\n]/.test(value)) throw new TextError("프로젝트 profile {label}이 올바르지 않습니다.", { label: { text: label } });
  return value;
}

function textList(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 100) throw new TextError("프로젝트 profile {label}이 올바르지 않습니다.", { label: { text: label } });
  const result = value.map((item) => optionalText(item, label)).filter((item): item is string => item !== null);
  if (new Set(result).size !== result.length) throw new TextError("프로젝트 profile {label}에 중복 값이 있습니다.", { label: { text: label } });
  return result;
}

function writablePaths(value: unknown, workspacePath: string): string[] {
  const requested = textList(value, phrase("추가 쓰기 경로"));
  if (requested.length > 10) throw new TextError("프로젝트 profile 추가 쓰기 경로는 10개 이하여야 합니다.");
  const resolved = requested.map((entry) => {
    const target = path.resolve(workspacePath, entry);
    let real: string;
    try { real = fs.realpathSync(target); } catch { throw new TextError("프로젝트 profile 추가 쓰기 경로를 찾을 수 없습니다."); }
    if (!fs.statSync(real).isDirectory()) throw new TextError("프로젝트 profile 추가 쓰기 경로는 폴더여야 합니다.");
    return real;
  });
  return [...new Set(resolved)];
}

// 저장된 불변 snapshot을 실행 직전에 다시 검증한다. 활성화 API가 관리자 전용이어도 손상된 DB나
// 오래된 snapshot이 위험한 조합을 만들 수 있으므로 analysis/danger-full-access 경계는 여기서도 막는다.
export function projectProfileLaunch(snapshotJson: string | null | undefined, workspacePath: string): ProviderLaunchProfile | undefined {
  if (!snapshotJson) return undefined;
  let snapshot: Record<string, unknown> | null;
  try { snapshot = object(JSON.parse(snapshotJson)); } catch { throw new TextError("프로젝트 profile snapshot을 읽을 수 없습니다."); }
  if (!snapshot) throw new TextError("프로젝트 profile snapshot이 올바르지 않습니다.");
  // Agent Lab에서 승격한 이전 preset snapshot에는 taskKind가 없을 수 있다. DB의 legacy 기본값과
  // 같은 implementation으로 해석하되 runtime.sandbox도 읽어 기존 실험 제약을 잃지 않는다.
  const taskKind = optionalText(snapshot.taskKind, phrase("작업 종류")) ?? "implementation";
  if (!["analysis", "implementation", "high_risk", "operations"].includes(taskKind)) {
    throw new TextError("프로젝트 profile 작업 종류가 올바르지 않습니다.");
  }
  const runtime = object(snapshot.runtime) ?? {};
  const permissions = object(snapshot.permissions) ?? {};
  const sandboxValue = optionalText(permissions.sandbox, "sandbox") ?? optionalText(runtime.sandbox, "sandbox")
    ?? (taskKind === "analysis" ? "read-only" : "workspace-write");
  if (!["read-only", "workspace-write", "danger-full-access"].includes(sandboxValue)) throw new TextError("프로젝트 profile sandbox가 올바르지 않습니다.");
  if (taskKind === "analysis" && sandboxValue !== "read-only") throw new TextError("analysis profile은 read-only sandbox여야 합니다.");
  if (sandboxValue === "danger-full-access" && !["high_risk", "operations"].includes(taskKind)) {
    throw new TextError("danger-full-access는 high_risk 또는 operations profile에서만 사용할 수 있습니다.");
  }
  const rawApproval = optionalText(permissions.approvalMode, phrase("승인 모드")) ?? "on-request";
  const approvalMode = rawApproval === "untrusted" || rawApproval === "manual" ? "on-request" : rawApproval;
  if (approvalMode !== "on-request" && approvalMode !== "never") throw new TextError("프로젝트 profile 승인 모드가 올바르지 않습니다.");
  if (sandboxValue === "danger-full-access" && approvalMode === "never") {
    throw new TextError("danger-full-access profile은 승인을 끌 수 없습니다.");
  }
  const additionalWritePaths = writablePaths(permissions.additionalWritePaths, workspacePath);
  if (additionalWritePaths.length && sandboxValue === "read-only") {
    throw new TextError("read-only profile에는 추가 쓰기 경로를 지정할 수 없습니다.");
  }
  if (additionalWritePaths.length && approvalMode !== "on-request") {
    throw new TextError("추가 쓰기 경로가 있는 profile은 on-request 승인이 필요합니다.");
  }
  return {
    sandbox: sandboxValue as ProviderLaunchProfile["sandbox"],
    approvalMode,
    model: optionalText(runtime.model, phrase("모델")),
    reasoningEffort: optionalText(runtime.reasoningEffort, phrase("추론 강도")),
    additionalWritePaths,
    allowedTools: textList(permissions.allowedTools, phrase("허용 도구")),
    disallowedTools: textList(permissions.disallowedTools, phrase("차단 도구")),
  };
}

const SANDBOXES: Array<ProviderLaunchProfile["sandbox"]> = ["read-only", "workspace-write", "danger-full-access"];

// 권한 설정이 있는 채팅에서 이어지는 채팅(맡긴 자식, 이어받은 채팅)이 받을 권한. 설정이 없으면 null이고, 모델은 공급자마다 달라 넘기지 않는다.
// 추가 쓰기 경로는 원래 폴더에만 맞아 같은 폴더에서 이어갈 때(workspacePath)만 넘긴다.
export function inheritedRestrictions(snapshotJson: string | null | undefined, provider: Provider, workspacePath?: string): string | null {
  if (!snapshotJson) return null;
  const snapshot = object(JSON.parse(snapshotJson)) ?? {};
  // Grok에는 추가 쓰기 경로를 줄 방법이 없어 뺀다. 권한이 줄어드는 쪽이다.
  const keepPaths = workspacePath !== undefined && provider !== "grok";
  const source = keepPaths ? snapshot : { ...snapshot, permissions: { ...object(snapshot.permissions), additionalWritePaths: [] } };
  const { sandbox, approvalMode, additionalWritePaths, allowedTools, disallowedTools } = projectProfileLaunch(JSON.stringify(source), workspacePath ?? "/")!;
  // Claude는 전체 접근 설정을 받지 않으므로 한 단계 좁은 설정으로 넘긴다.
  const narrowed = provider === "claude" && sandbox === "danger-full-access" ? "workspace-write" : sandbox;
  return JSON.stringify({ taskKind: snapshot.taskKind, permissions: { sandbox: narrowed, approvalMode, additionalWritePaths, allowedTools, disallowedTools } });
}

// 맡기는 채팅이 직접 쓸 수 있는 폴더인지 본다. 작업 폴더로 좁힌 채팅만 폴더에 매인다.
export function canWriteFolder(callerJson: string, callerFolder: string, folder: string): boolean {
  const caller = projectProfileLaunch(callerJson, callerFolder)!;
  return caller.sandbox !== "workspace-write" || [callerFolder, ...caller.additionalWritePaths].some((root) => isWithin(realTarget(root), realTarget(folder)));
}

// 맡길 채팅의 권한이 맡기는 채팅보다 넓지 않은지 본다. 권한 설정이 없는 채팅은 제한 없이 도는 채팅이다.
// 상대 경로는 채팅마다 다른 폴더를 가리키므로 각자의 작업 폴더 기준으로 풀어 견준다.
export function withinRestrictions(targetJson: string | null | undefined, callerJson: string, targetFolder: string, callerFolder: string): boolean {
  if (!targetJson) return false;
  const target = projectProfileLaunch(targetJson, targetFolder)!;
  const caller = projectProfileLaunch(callerJson, callerFolder)!;
  return SANDBOXES.indexOf(target.sandbox) <= SANDBOXES.indexOf(caller.sandbox) && target.approvalMode === caller.approvalMode
    && (target.sandbox === "read-only" || [targetFolder, ...target.additionalWritePaths].every((folder) => canWriteFolder(callerJson, callerFolder, folder)))
    && target.allowedTools.every((tool) => caller.allowedTools.includes(tool)) && caller.disallowedTools.every((tool) => target.disallowedTools.includes(tool));
}

// 읽기 전용으로 좁힌 채팅인지 CLI를 띄울 때와 같은 기준으로 본다. 읽지 못한 설정은 오류로 알려 아무것도 바꾸지 못하게 한다.
export function isReadOnlyChat(database: AppDatabase, chatId: number): boolean {
  const row = database.prepare("SELECT c.preset_config_json AS config, COALESCE(c.worktree_path, p.path) AS workspace FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?").get(chatId) as { config: string | null; workspace: string } | undefined;
  return Boolean(row?.config) && projectProfileLaunch(row!.config, row!.workspace)?.sandbox === "read-only";
}
