// 말이 끝나기를 기다리지 않고, 듣는 도중에 다 들린 명령부터 잘라 실행한다(#216).
// 쉬지 않고 이어 말해도 "저장 누르고 아래로 내려"처럼 명령마다 나눈다.

// 여기까지 들리면 뒤에 무슨 말이 와도 뜻이 바뀌지 않는 말끝. '선택해제'나 '내려받기'처럼 다른 낱말이 될 수 있는 것은 다음 말까지 듣는다.
const DONE = new RegExp([
  "눌러", "누르고", "누른\\s*(?:다음|뒤|후)에?", "클릭(?:해|하고|한\\s*(?:다음|뒤|후)에?)", "(?:선택|체크)(?:하고|한\\s*(?:다음|뒤|후)에?|해(?=\\s*(?:줘|주|요)|\\s+[^제\\s]))",
  "(?:열어|골라|들어가)\\s*(?:줘|주세요|주고)", "열고", "고르고", "들어가고", "입력(?:해|하고|한\\s*(?:다음|뒤|후)에?)", "라고\\s*(?:써|적어|쳐|쓰고|적고|치고)",
  "(?:아래|밑|위)(?:으?로|쪽으로)?\\s*(?:조금|더|많이)?\\s*(?:스크롤|내려|올려|내리고|올리고)", "(?:화면|스크롤)(?:을|를)?\\s*(?:내려|올려|내리고|올리고)(?=\\s)", "(?:내려|올려)\\s*(?:줘|주세요|주고)",
].join("|"));
// 되돌리기 어려운 말은 문장이 끝난 것을 확인하고 한다. 뒤에 "말고"나 "하지 마"가 올 수 있다.
const RISKY = /삭제|지우|지워|제거|결제|구매|주문|송금|이체|보내|전송|제출|게시|종료|닫|초기화|포맷|탈퇴/;
const STOP = /^(?:화면\s*조작\s*)?(?:멈춰|멈추|그만|중지|정지|스톱)/;
// 앞 명령에 붙은 말끝과 이어 주는 말. 다음 명령의 이름과 헷갈리지 않게 낱말이 끝난 때만 뺀다.
const LEADING = /^\s*(?:(?:줘요?|주세요|주시고|주고|봐요?|요|서|그리고(?:\s*나서)?|그\s*다음에?|다음에|이제|또|음+|어+|자)(?=\s|$)|주세요|주시고)/;
const BASE: Array<[RegExp, string]> = [[/(?:누르고|누른\s*(?:다음|뒤|후)에?)$/, "눌러"], [/(클릭|선택|체크|입력)(?:하고|한\s*(?:다음|뒤|후)에?)$/, "$1해"], [/열고$/, "열어"], [/고르고$/, "골라"], [/들어가고$/, "들어가"], [/내리고$/, "내려"], [/올리고$/, "올려"], [/쓰고$/, "써"], [/적고$/, "적어"], [/치고$/, "쳐"]];
const RETRY_MS = 500;
const CHANGED_MS = 1_500;

const strip = (text: string): string => { let rest = text; for (let match = LEADING.exec(rest); match && match[0]; match = LEADING.exec(rest)) rest = rest.slice(match[0].length); return rest.trimStart(); };

// 앞에서부터 다 들린 명령 하나를 떼어 낸다. 아직 덜 들렸으면 command가 null이다.
export function nextSpokenCommand(text: string, final: boolean): { command: string | null; rest: string } {
  const spoken = strip(text); const match = DONE.exec(spoken);
  if (!match) return { command: null, rest: spoken };
  const command = spoken.slice(0, match.index + match[0].length);
  if (!final && RISKY.test(command)) return { command: null, rest: spoken };
  let base = command.trim(); for (const [pattern, replacement] of BASE) base = base.replace(pattern, replacement);
  return { command: base, rest: spoken.slice(command.length) };
}

interface Utterance { text: string; final: boolean; used: number; toAi: boolean; paused: string | null; guessed: string; done: string[] }
export interface SpokenUpdate { text: string; did: string[]; asks: string[]; error: string; stopped: boolean }
// strict: 말끝까지 들린 명령, loose: 말끝이 없어 화면의 이름이나 뜻으로 찾아야 하는 말, partial: 아직 말하는 중인 문장의 앞부분.
export type SpokenMode = "strict" | "loose" | "partial";
// done은 같은 문장에서 이미 한 말이다. rest는 이어 말한 것 가운데 남은 말이다.
interface Actions { execute: (command: string, options: { fresh: boolean; mode: SpokenMode; done: string[] }) => Promise<{ handled: boolean; did?: string; rest?: string }>; prepare: () => void; stop: () => void; wait?: (ms: number) => Promise<void> }

const letters = (text: string): number => text.replace(/\s/g, "").length;
// 앞에서 글자 수만큼 뺀 나머지. 받아쓰는 글은 띄어쓰기가 나중에 바뀔 수 있어 빈칸은 세지 않는다.
function after(text: string, used: number): string { let index = 0; for (let left = used; index < text.length && left > 0; index += 1) if (!/\s/.test(text[index]!)) left -= 1; return text.slice(index); }

// 한 사람이 이어서 하는 말을 받아 명령을 차례대로 실행한다. 쉬운 명령이 아니면 문장 끝까지 듣고 AI에게 넘길 글로 돌려준다.
export class SpokenCommands {
  private readonly utterances: Utterance[] = [];
  private running = false;
  private lastDone = 0;
  private update: SpokenUpdate = { text: "", did: [], asks: [], error: "", stopped: false };

  constructor(private readonly actions: Actions) {}

  // 지금까지 들은 글을 넣는다. 실행은 뒤에서 하므로 다음 소리를 기다리게 하지 않는다.
  // pause는 말이 잠깐 멎은 때다.
  push(text: string, final: boolean, pause = false): void {
    let current = this.utterances.at(-1);
    if (!current || current.final) { if (!text) return; current = { text: "", final: false, used: 0, toAi: false, paused: null, guessed: "", done: [] }; this.utterances.push(current); }
    const changed = text !== current.text;
    current.text = text; current.final = final;
    if (pause) current.paused = text; else if (changed) current.paused = null;
    // 멈추라는 말은 앞 명령이 끝나기를 기다리지 않는다.
    if (STOP.test(strip(after(text, current.used)))) { this.utterances.length = 0; this.update.stopped = true; this.actions.stop(); return; }
    if (changed && !final) this.actions.prepare();
    void this.drain();
  }

  // 마지막으로 물은 뒤에 생긴 일을 준다.
  take(): SpokenUpdate {
    const current = this.utterances.at(-1);
    const update = { ...this.update, text: current && !current.final ? strip(after(current.text, current.used)) : "" };
    this.update = { text: "", did: [], asks: [], error: "", stopped: false };
    return update;
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (let current = this.utterances[0]; current; current = this.utterances[0]) {
        const heard = current.text, final = current.final, unread = after(heard, current.used);
        const next = current.toAi ? { command: null, rest: strip(unread) } : nextSpokenCommand(unread, final);
        if (next.command === null && !final) {
          if (current.toAi) return;
          if (current.paused === heard && letters(next.rest) >= 2) {
            // 말끝이 없어도 잠깐 멎었으면 남은 말 전체로 화면에서 바로 할 수 있는지 본다. 아니면 문장이 끝날 때까지 더 듣는다.
            current.paused = null;
            const left = await this.run(next.rest, "loose", current);
            if (left !== null) { current.used = letters(heard) - letters(left); if (left && current.text === heard) current.paused = heard; }
            continue;
          }
          // 아직 말하는 중이면 낱말이 하나 끝날 때마다 앞부분만으로 할 수 있는지 본다.
          const words = next.rest.slice(0, Math.max(0, next.rest.search(/\s\S*$/)));
          if (letters(words) < 2 || words === current.guessed) return;
          current.guessed = words;
          const left = await this.run(words, "partial", current);
          if (left !== null) current.used = letters(heard) - letters(next.rest) + letters(words) - letters(left);
          continue;
        }
        const command = next.command ?? next.rest.trim();
        if (next.command === null) {
          this.utterances.shift();
          // 한 글자는 기침이나 잡음일 때가 많다.
          if (letters(command) < 2) continue;
          let left: string | null = command;
          while (left && !current.toAi) { const more = await this.run(left, "loose", current); if (more === null) break; left = more; }
          if (left) this.update.asks.push(left);
          continue;
        }
        if (await this.run(command, "strict", current) !== null) current.used = letters(heard) - letters(next.rest);
        // 화면에서 바로 할 수 없는 일이면 토막 내지 않고 문장 전체를 AI에게 넘긴다.
        else current.toAi = true;
      }
    } catch (error) { this.utterances.length = 0; this.update.error = error instanceof Error ? error.message : "처리하지 못했습니다."; } finally { this.running = false; }
  }

  // 해냈으면 남은 말을, 화면에서 할 수 없는 말이면 null을 준다.
  private async run(command: string, mode: SpokenMode, current: Utterance): Promise<string | null> {
    let result = await this.actions.execute(command, { fresh: false, mode, done: current.done });
    // 앞 명령 때문에 화면이 바뀌는 중이면 새 버튼이 뜰 때까지 한 번 더 본다.
    if (!result.handled && mode !== "partial" && Date.now() - this.lastDone < CHANGED_MS) { await (this.actions.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(RETRY_MS); result = await this.actions.execute(command, { fresh: true, mode, done: current.done }); }
    if (!result.handled) return null;
    this.lastDone = Date.now(); this.update.did.push(result.did ?? command); current.done.push(result.did ?? command);
    return result.rest ?? "";
  }
}
