// WAM 서버가 자기용으로 받은 환경변수 이름. 비밀값이 섞여 있고, NODE_ENV가 남으면 npm이 개발용 패키지를 설치하지 않는다.
export function serverOnlyVariables(names: string[]): string[] {
  return [...new Set(names)].filter((name) => /^(?:WEB_AGENT_MANAGER_|MYAGENT_|SLACK_|NTFY_)\w+$|^NODE_ENV$/i.test(name));
}

// 띄울 프로그램에 줄 환경변수. 서버용을 먼저 빼고 나서 더하므로, 채팅 번호처럼 일부러 넘기는 값은 이름이 겹쳐도 남는다(#385).
export function childEnvironment(added: Record<string, string> = {}, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const hidden = new Set(serverOnlyVariables(Object.keys(base)));
  return { ...Object.fromEntries(Object.entries(base).filter(([name]) => !hidden.has(name))) as Record<string, string>, ...added };
}
