// 공급자에 관한 사실을 한 곳에서 관리한다(#229). 목록·이름·명령을 다른 파일에 다시 적지 않는다.
// 새 공급자를 추가하면 여기부터 고친다. tests/provider-registry.test.ts가 다른 곳에 적힌 목록과 사유 없는 누락을 잡는다.
// 순서에도 뜻이 있다: 다른 공급자에게 평가를 맡길 때(defaultJudge) 앞의 것부터 고르고, 화면 목록도 이 순서다.
export const PROVIDER_IDS = ["codex", "claude", "grok", "antigravity"] as const;
export type Provider = typeof PROVIDER_IDS[number];

interface ProviderInfo {
  label: string;
  // PATH에서 찾는 CLI 실행 파일 이름
  command: string;
}

export const PROVIDER_INFO: Record<Provider, ProviderInfo> = {
  codex: { label: "Codex", command: "codex" },
  claude: { label: "Claude", command: "claude" },
  grok: { label: "Grok", command: "grok" },
  antigravity: { label: "Antigravity", command: "agy" },
};

// 저장된 값(문자열)으로도 찾을 수 있게 넓은 타입으로 둔다.
export const PROVIDER_LABELS: Record<string, string> = Object.fromEntries(PROVIDER_IDS.map((id) => [id, PROVIDER_INFO[id].label]));
export const PROVIDER_OPTIONS = PROVIDER_IDS.map((id) => ({ id, label: PROVIDER_INFO[id].label }));

// 요청이나 저장된 값이 WAM이 아는 공급자인지 확인한다.
export function isProvider(value: unknown): value is Provider {
  return typeof value === "string" && (PROVIDER_IDS as readonly string[]).includes(value);
}

// 모든 공급자에 똑같이 넣지 못한 기능과 그 이유. 여기에 이유를 적지 않은 누락은 결함이다.
export const PROVIDER_EXCEPTIONS = {
  extraAccounts: { antigravity: "CLI에 데이터 폴더를 따로 지정하는 설정이 없어 기본 계정만 쓴다(#195)." },
  resetCredits: { grok: "CLI에 사용량 초기화권이 없다.", antigravity: "대화 화면(/usage)에서만 보이고 조회 명령(agy usage --json)은 주지 않는다(#352)." },
  planReview: { antigravity: "CLI에 계획을 확인받는 화면이 없다." },
  promptSuggestion: { codex: "CLI에 다음 문장을 제안하는 기능이 없다.", antigravity: "CLI에 다음 문장을 제안하는 기능이 없다." },
  turnHooks: { antigravity: "요약 DB와 화면으로 작업 상태를 안다. 훅은 작업 폴더 밖 확인(#268)에만 쓴다." },
  startupMemoryHook: { grok: "실행 인자(--rules)로 전달한다.", antigravity: "실행 인자(--add-dir)로 전달한다." },
  automaticRecordCleanup: { claude: "사용량 조회 기록은 별도 정리(removeUsageOnlyRecords)가 맡는다." },
  limitRecord: { grok: "한도를 화면에만 알리고 기록에는 남기지 않는다(#316).", antigravity: "한도를 화면에만 알리고 기록에는 남기지 않는다(#316)." },
} as const satisfies Record<string, Partial<Record<Provider, string>>>;

export type ProviderFeature = keyof typeof PROVIDER_EXCEPTIONS;
type Excluded<F extends ProviderFeature> = keyof typeof PROVIDER_EXCEPTIONS[F];

// 이 기능을 쓰는 공급자. 예외에 적힌 공급자만 빠진다.
export function providersWith<F extends ProviderFeature>(feature: F): Array<Exclude<Provider, Excluded<F>>> {
  return PROVIDER_IDS.filter((id) => !(id in PROVIDER_EXCEPTIONS[feature])) as Array<Exclude<Provider, Excluded<F>>>;
}

export function supportsFeature(feature: ProviderFeature, provider: string): boolean {
  return isProvider(provider) && !(provider in PROVIDER_EXCEPTIONS[feature]);
}
