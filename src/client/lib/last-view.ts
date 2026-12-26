import { getActiveFederationNode } from "../api";

const MAX_ENTRIES = 40;

// 화면을 떠났다 돌아왔을 때 직전 내용을 먼저 보여주기 위한 저장소. 새로고침하면 비워진다(#232).
// 로그인한 사람만 보는 내용이라 디스크에는 남기지 않는다.
const views = new Map<string, unknown>();

// 컴퓨터마다 프로젝트 번호가 겹치므로 보고 있는 컴퓨터별로 따로 기억한다.
const scoped = (key: string, node: string | null): string => `${node ?? ""}|${key}`;

// 직전에 본 내용을 돌려준다. 없으면 null이다.
export function lastView<T>(key: string): T | null {
  return (views.get(scoped(key, getActiveFederationNode())) as T | undefined) ?? null;
}

// 방금 받은 내용을 기억한다. node에는 요청을 보낼 때 보고 있던 컴퓨터를 넣는다. 오래된 것부터 버린다.
export function rememberView(key: string, value: unknown, node: string | null): void {
  views.delete(scoped(key, node));
  views.set(scoped(key, node), value);
  if (views.size > MAX_ENTRIES) views.delete(views.keys().next().value!);
}

// 로그아웃하거나 다른 사람으로 바뀔 때 비운다.
export function clearLastViews(): void {
  views.clear();
}
