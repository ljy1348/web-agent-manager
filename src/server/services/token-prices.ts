import type { Provider } from "../../shared/providers";

// 100만 토큰당 API 정가(달러). [새 입력, 캐시 읽기, 출력, 캐시 쓰기]
type Rates = [input: number, cached: number, output: number, written?: number];
interface ModelPrice { rates: Rates; long?: { above: number; rates: Rates } }

// 단가를 공식 페이지에서 확인한 날. 화면에 함께 보여준다.
export const PRICES_CHECKED_ON = "2026-12-25";

// OpenAI는 요청 입력이 27만 2천 토큰을 넘으면 요청 전체를 비싼 단가로 받는다.
const openai = (rates: Rates, long: Rates): ModelPrice => ({ rates, long: { above: 272_000, rates: long } });
const flat = (...rates: Rates): ModelPrice => ({ rates });

// 원장에 저장되는 모델 이름별 단가. 이름은 추론 강도를 뗀 값이다. 새 모델이 나오면 여기에 더한다(없는 모델은 금액에서 빠지고 화면이 알린다).
// 출처: platform.claude.com/docs/en/about-claude/pricing, developers.openai.com/api/docs/pricing, ai.google.dev/gemini-api/docs/pricing, docs.x.ai/docs/pricing
// 캐시 쓰기 단가는 1시간 캐시 기준이고, 5분 캐시 몫은 새 입력의 1.25배로 계산한다(Claude Code는 본 대화에 1시간, 서브에이전트에 5분을 쓴다). 다른 공급자는 캐시 쓰기 양을 알려 주지 않는다.
export const TOKEN_PRICES: Record<Provider, Record<string, ModelPrice>> = {
  claude: {
    "Fable 5.2": flat(8, 0.2, 40, 16), "Fable 5.1": flat(10, 0.25, 50, 20), "Fable 5": flat(10, 1, 50, 20),
    "Opus 5.6": flat(4, 0.2, 20, 8), "Opus 5.5": flat(4, 0.2, 20, 8), "Opus 5": flat(5, 0.5, 25, 10),
    "Opus 4.8": flat(5, 0.5, 25, 10), "Opus 4.7": flat(5, 0.5, 25, 10), "Opus 4.6": flat(5, 0.5, 25, 10), "Opus 4.5": flat(5, 0.5, 25, 10),
    "Sonnet 5.6": flat(2, 0.1, 10, 4), "Sonnet 5.5": flat(2, 0.1, 10, 4), "Sonnet 5": flat(2, 0.2, 10, 4),
    "Sonnet 4.6": flat(3, 0.3, 15, 6), "Sonnet 4.5": flat(3, 0.3, 15, 6),
    "Haiku 5.5": { rates: [0.1, 0.01, 0.5, 0.2], long: { above: 100_000, rates: [0.5, 0.05, 2.5, 1] } }, "Haiku 4.5": flat(1, 0.1, 5, 2),
  },
  codex: {
    "gpt-6.3-astra": openai([8, 0.4, 40], [16, 0.8, 60]), "gpt-6-astra": openai([10, 1, 50], [20, 2, 75]),
    "gpt-6.1-sol": openai([2, 0.1, 10], [4, 0.2, 15]), "gpt-6-sol": openai([2, 0.2, 10], [4, 0.4, 15]),
    "gpt-6-luna": openai([0.1, 0.01, 0.5], [0.2, 0.02, 0.75]),
    "gpt-5.6-sol": openai([5, 0.5, 30], [10, 1, 45]), "gpt-5.6-terra": openai([2, 0.2, 12], [4, 0.4, 18]), "gpt-5.6-luna": openai([0.2, 0.02, 1.2], [0.4, 0.04, 1.8]),
    "gpt-5.5": openai([5, 0.5, 30], [10, 1, 45]), "gpt-5.4": openai([2.5, 0.25, 15], [5, 0.5, 22.5]), "gpt-5.4-mini": flat(0.75, 0.075, 4.5),
  },
  // Grok은 20만 토큰이 넘는 요청에 두 배를 받지만, 원장에는 한 턴의 여러 요청이 합쳐져 있어 구분할 수 없다. 기본 단가로 어림한다.
  grok: { "grok-4.7": flat(2, 0.5, 6), "grok-4.6": flat(2, 0.5, 6) },
  antigravity: { "gemini-4-neon": flat(3, 0.15, 15), "gemini-4-hydrogen": flat(1.5, 0.075, 7.5) },
};

// 원장 한 줄의 금액(달러)을 계산하는 SQL. 단가를 모르는 모델은 NULL이다. 값은 모두 위 상수라 외부 입력이 섞이지 않는다.
export function costSql(baseModel: string): string {
  const amount = ([input, cached, output, written = input]: Rates): string =>
    `(MAX(input_tokens - cached_input_tokens, 0) * ${input} + (cached_input_tokens + cache_read_input_tokens) * ${cached} + (cache_creation_input_tokens - cache_creation_5m_tokens) * ${written} + cache_creation_5m_tokens * ${input * 1.25} + output_tokens * ${output}) / 1000000.0`;
  const cases = Object.entries(TOKEN_PRICES).flatMap(([provider, models]) => Object.entries(models).map(([model, price]) => {
    const value = price.long
      ? `CASE WHEN input_tokens + cache_creation_input_tokens + cache_read_input_tokens > ${price.long.above} THEN ${amount(price.long.rates)} ELSE ${amount(price.rates)} END`
      : amount(price.rates);
    return `WHEN '${provider}:${model}' THEN ${value}`;
  }));
  return `CASE provider || ':' || ${baseModel} ${cases.join(" ")} ELSE NULL END`;
}
