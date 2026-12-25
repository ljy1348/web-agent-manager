import type { DecisionModel } from "../../shared/decision-models";

// JevK5에 묻고 보기마다 확률을 읽는 방법(#216). 공식 구현(allebee/jevk5 v0.3.3, Apache-2.0)의 문장과 계산 방식을 따른다.
// 모델이 이 모양으로 배웠기 때문에 띄어쓰기도 그대로 맞춘다.

export type LogprobReader = (prompt: string) => Promise<Map<string, number>>;

const LETTERS = "ABCDEFGHIJKLMNOP";
const SYSTEM = "Apply the supplied criterion to the supplied evidence. Choose exactly one listed option. Respond with only its uppercase letter, with no explanation or reasoning.";
// 돌려받은 목록에 없는 글자는 마지막 것보다 이만큼 낮다고 본다.
const MISSING_MARGIN = 2;

// 파이썬 json.dumps(ensure_ascii=False)와 같은 띄어쓰기로 적는다.
export function pythonJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(pythonJson).join(", ")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${pythonJson(item)}`).join(", ")}}`;
  return JSON.stringify(value);
}

// 모델에 보낼 전체 글.
export function decisionPrompt(evidence: unknown, criterion: string, texts: string[]): string {
  const user = pythonJson({ evidence, criterion, options: texts.map((description, index) => ({ letter: LETTERS[index], description })) });
  // 화면의 글자에 대화 구분 표시가 섞여 있어도 새 지시로 읽히지 않게 끊는다.
  return `<|im_start|>system\n${SYSTEM}<|im_end|>\n<|im_start|>user\n${user.replaceAll("<|", "< |")}<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n`;
}

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);
// 합이 1이 되게 맞춘다.
const normalized = (values: number[]): number[] => { const total = sum(values); return values.map((value) => value / total); };

// 보기 16개까지 한 번에 읽는다.
async function read(ask: LogprobReader, evidence: unknown, criterion: string, texts: string[], temperature: number): Promise<number[]> {
  const seen = await ask(decisionPrompt(evidence, criterion, texts));
  const floor = Math.min(...(seen.size ? seen.values() : [0])) - MISSING_MARGIN;
  const logprobs = texts.map((_, index) => seen.get(LETTERS[index]!) ?? floor);
  const top = Math.max(...logprobs);
  return normalized(logprobs.map((value) => Math.exp((value - top) / temperature)));
}

// 차례를 지키며 비슷한 크기로 나눈다.
function groups(count: number, parts: number): number[][] {
  const runs: number[][] = [];
  for (let start = 0, index = 0; index < parts; index += 1) {
    const size = Math.floor(count / parts) + (index < count % parts ? 1 : 0);
    runs.push(Array.from({ length: size }, (_, offset) => start + offset));
    start += size;
  }
  return runs;
}

// 보기가 16개를 넘으면 조마다 읽고, 조마다 뽑힌 것끼리 한 번 더 읽어 합친다.
async function combine(readTexts: (texts: string[]) => Promise<number[]>, texts: string[]): Promise<number[]> {
  if (texts.length <= LETTERS.length) return readTexts(texts);
  const runs = groups(texts.length, Math.ceil(texts.length / LETTERS.length));
  const inner: number[][] = [];
  for (const run of runs) inner.push(await readTexts(run.map((index) => texts[index]!)));
  const keep = Math.max(1, Math.floor(LETTERS.length / runs.length));
  const ranked = inner.map((values) => values.map((_, index) => index).sort((left, right) => values[right]! - values[left]!));
  const chosen = ranked.map((order) => order.slice(0, keep));
  const rest = ranked.flatMap((order, group) => order.slice(keep).map((index) => ({ group, index })))
    .sort((left, right) => inner[right.group]![right.index]! - inner[left.group]![left.index]!);
  // 빈자리는 어느 조든 다음으로 유력한 보기로 채운다.
  const free = Math.max(0, LETTERS.length - sum(chosen.map((items) => items.length)));
  for (const { group, index } of rest.slice(0, free)) chosen[group]!.push(index);
  for (const items of chosen) items.sort((left, right) => left - right);
  const final = await combine(readTexts, runs.flatMap((run, group) => chosen[group]!.map((index) => texts[run[index]!]!)));
  let at = 0;
  const shares = chosen.map((items) => new Map(items.map((index) => [index, final[at++]!])));
  const masses = shares.map((share) => sum([...share.values()]));
  const inFinal = sum(inner.map((values, group) => masses[group]! * sum(chosen[group]!.map((index) => values[index]!))));
  return normalized(inner.flatMap((values, group) => values.map((value, index) => {
    const share = shares[group]!.get(index);
    return share === undefined ? masses[group]! * value : share * inFinal;
  })));
}

// 보기(id → 설명)마다 확률을 돌려준다.
export async function readDecision(ask: LogprobReader, model: Pick<DecisionModel, "temperature" | "knockout">, evidence: unknown, criterion: string, options: Record<string, string>): Promise<Record<string, number>> {
  const ids = Object.keys(options);
  let values = await combine((texts) => read(ask, evidence, criterion, texts, model.temperature), ids.map((id) => `${id}: ${options[id] || id}`));
  if (ids.length > LETTERS.length) values = normalized(values.map((value) => value ** (1 / model.knockout)));
  return Object.fromEntries(ids.map((id, index) => [id, values[index]!]));
}
