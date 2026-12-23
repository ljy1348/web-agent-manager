import { useEffect, useSyncExternalStore } from "react";
import { api, resolveApiUrl } from "../api";

export interface FileReference {
  // 표기가 가리키는 실제 파일들. 아직 모르거나 서버가 이 조회를 지원하지 않으면 undefined다.
  matches?: string[];
  // 절대 경로가 이 채팅이 만든 임시 산출물인지 여부.
  artifact?: boolean;
}

const BATCH_SIZE = 20;
const BATCH_DELAY_MS = 30;
const FOUND_TTL_MS = 5 * 60_000;
// 못 찾은 파일은 AI가 곧 만들 수 있어 금방 다시 확인한다.
const MISSING_TTL_MS = 20_000;
const UNKNOWN: FileReference = {};

const cache = new Map<string, { value: FileReference; expiresAt: number }>();
const queued = new Map<string, Map<string, string>>();
const requested = new Set<string>();
const listeners = new Set<() => void>();

// 결과가 바뀌면 그 결과를 기다리던 화면을 다시 그리게 한다.
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// 모아 둔 표기를 나눠 조회한다. 채팅 하나에 파일이 수십 개 나와도 요청은 몇 번으로 끝난다.
async function flush(group: string): Promise<void> {
  const entries = [...(queued.get(group) ?? [])];
  queued.delete(group);
  for (let index = 0; index < entries.length; index += BATCH_SIZE) {
    const batch = entries.slice(index, index + BATCH_SIZE);
    const results = new Map<string, FileReference>();
    try {
      const data = await api(`${group}${batch.map(([, reference]) => `&ref=${encodeURIComponent(reference)}`).join("")}`);
      for (const item of data?.results ?? []) results.set(item.ref, { matches: item.matches, artifact: item.artifact });
    } catch {
      // 이 조회를 모르는 예전 버전의 연결된 컴퓨터에서는 지금까지처럼 적힌 경로를 그대로 쓴다.
    }
    for (const [key, reference] of batch) {
      const value = results.get(reference) ?? UNKNOWN;
      cache.set(key, { value, expiresAt: Date.now() + (value.matches?.length || value.artifact ? FOUND_TTL_MS : MISSING_TTL_MS) });
      requested.delete(key);
    }
    listeners.forEach((listener) => listener());
  }
}

// 아직 확인하지 않았거나 오래된 표기를 다음 묶음 조회에 넣는다.
function request(group: string, key: string, reference: string): void {
  const cached = cache.get(key);
  if (requested.has(key) || (cached && cached.expiresAt > Date.now())) return;
  requested.add(key);
  const waiting = queued.get(group);
  if (waiting) {
    waiting.set(key, reference);
    return;
  }
  queued.set(group, new Map([[key, reference]]));
  setTimeout(() => void flush(group), BATCH_DELAY_MS);
}

// 답변에 적힌 파일 표기가 실제로 가리키는 파일을 서버에서 확인한다. reference가 null이면 조회하지 않는다(#131).
export function useFileReference(projectId: number | undefined, chatId: number | null | undefined, reference: string | null): FileReference {
  const group = projectId && reference ? `/projects/${projectId}/files/resolve?chatId=${chatId ?? ""}` : null;
  // 같은 번호의 프로젝트라도 연결된 컴퓨터마다 다르므로 실제 주소를 키에 넣는다.
  const key = group ? `${resolveApiUrl(group)}\n${reference}` : null;
  useEffect(() => { if (group && key && reference) request(group, key, reference); }, [group, key, reference]);
  return useSyncExternalStore(subscribe, () => (key ? cache.get(key)?.value : undefined) ?? UNKNOWN, () => UNKNOWN);
}
