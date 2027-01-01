import React, { createContext, useContext, useMemo, useState } from "react";
import { t } from "./lib/i18n";
import { api, computerUrl, getActiveFederationNode, manageApi } from "./api";
import { MAIN_COMPUTER } from "./use-other-computer-chats";

// 설정 카드가 다룰 컴퓨터. 정하지 않으면 지금까지처럼 보고 있는 컴퓨터를 쓴다(#299).
const ComputerScope = createContext<string | null | undefined>(undefined);
export const ComputerScopeProvider = ComputerScope.Provider;

// 카드가 다룰 컴퓨터의 API를 부르는 함수. 카드 안에서 api를 대신한다.
export function useComputerApi(): typeof api {
  const nodeId = useContext(ComputerScope);
  return useMemo(() => nodeId === undefined ? api : (path, options) => manageApi(nodeId, path, options), [nodeId]);
}

// 카드가 다룰 컴퓨터. 고르지 않았으면 undefined다.
export function useComputerScope(): string | null | undefined {
  return useContext(ComputerScope);
}

// 파일을 직접 내려받을 때 쓸 주소를 만드는 함수
export function useComputerUrl(): (path: string) => string {
  const nodeId = useContext(ComputerScope);
  return (path) => computerUrl(nodeId ?? null, path);
}

// 설정 화면에서 어느 컴퓨터의 설정인지 고르고, 고른 컴퓨터로 카드를 다시 연다. initial은 알림을 눌러 들어왔을 때 처음 보일 컴퓨터다.
export function ComputerScopePicker({ nodes, initial, children }: { nodes: Array<{ id: string; name: string }>; initial?: string | null; children: React.ReactNode }): React.ReactElement {
  const [target, setTarget] = useState<string | null>(() => initial === undefined ? getActiveFederationNode() : initial);
  if (!nodes.length) return <>{children}</>;
  const nodeId = nodes.some((node) => node.id === target) ? target : null;
  return <>
    <label className="computer-scope-picker"><span>{t("설정할 컴퓨터")}</span><select value={nodeId ?? ""} onChange={(event) => setTarget(event.target.value || null)}>
      <option value="">{MAIN_COMPUTER}</option>
      {nodes.map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}
    </select></label>
    <ComputerScopeProvider value={nodeId} key={nodeId ?? ""}>{children}</ComputerScopeProvider>
  </>;
}
