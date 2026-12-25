import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { SpeechService } from "../src/server/services/screen/speech";
import { SpokenCommands } from "../src/server/services/screen/spoken-commands";

// 실제 엔진과 모델로 한국어 음성을 받아쓴다(#216). 시험 음성은 k2-fsa 한국어 모델이 함께 공개한 것이다.
const AUDIO = "https://huggingface.co/k2-fsa/sherpa-onnx-streaming-zipformer-korean-2024-06-16/resolve/84fd200583460a3adb7f68b8dd6a740359a775ff/test_wavs/";
const SAMPLES: Array<[string, string]> = [["0.wav", "그는 괜찮은 척하려고 애쓰는 것 같았다."], ["1.wav", "지하철에서 다리를 벌리고 앉지 마라."], ["2.wav", "부모가 저지르는 큰 실수 중 하나는 자기 아이를 다른 집 아이와 비교하는 것이다."], ["3.wav", "주민등록증을 보여 주시겠어요?"]];
const BLOCK_MS = 100;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-speech-"));
const service = new SpeechService({ dataDir: root, cpuCores: () => os.availableParallelism() });
const plain = (value: string): string => value.normalize("NFC").replace(/[\s.,?!]/g, "");
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// 두 글이 몇 글자나 다른지 센다.
function distance(left: string, right: string): number {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) { const next = [i]; for (let j = 1; j <= right.length; j += 1) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + Number(left[i - 1] !== right[j - 1])); row = next; }
  return row[right.length]!;
}

// WAV에서 16비트 한 채널 소리만 꺼낸다.
function samples(file: Buffer): Buffer {
  let right = false;
  for (let at = 12; at < file.length - 8; at += 8 + file.readUInt32LE(at + 4) + file.readUInt32LE(at + 4) % 2) {
    const name = file.toString("latin1", at, at + 4);
    if (name === "fmt ") right = file.readUInt16LE(at + 10) === 1 && file.readUInt32LE(at + 12) === 16_000 && file.readUInt16LE(at + 22) === 16;
    if (name === "data") { if (!right) break; return file.subarray(at + 8, at + 8 + file.readUInt32LE(at + 4)); }
  }
  throw new Error("시험 음성의 형식이 다릅니다.");
}

// 조용한 꼬리를 뺀 실제 말소리의 끝 위치.
function voiced(audio: Buffer): number { let end = audio.length; while (end > 2 && Math.abs(audio.readInt16LE(end - 2)) < 500) end -= 2; return end; }

async function main(): Promise<void> {
  if (!service.state().supported) throw new Error("음성 엔진이 설치되지 않았습니다.");
  service.install();
  while (service.state().downloading) await wait(500);
  if (!service.state().installed) throw new Error(service.state().error || "모델을 받지 못했습니다.");
  let at = performance.now(); await service.warm(); console.log(`켜기 ${(performance.now() - at).toFixed(0)}ms`);
  let wrong = 0, letters = 0; const times: number[] = [];
  for (const [name, expected] of SAMPLES) {
    const audio = samples(Buffer.from(await (await fetch(AUDIO + name)).arrayBuffer())); console.log(name, createHash("sha256").update(audio).digest("hex").slice(0, 8), `${(audio.length / 32_000).toFixed(1)}초`);
    const block = 32 * BLOCK_MS, quiet = Buffer.alloc(block); let heard = "", finals = 0, paused = 0;
    // 말이 끝난 뒤 조용해지면 스스로 끝을 알아채는지도 본다.
    for (let from = 0, extra = 0; extra < 30; from += block) {
      const part = from < audio.length ? audio.subarray(from, from + block) : quiet; if (part === quiet) extra += 1;
      at = performance.now(); const [result] = await service.feed(name.padEnd(8, "-"), Buffer.from(part)); times.push(performance.now() - at); if (!result) continue;
      if (result.pause) { paused = (from + part.length - voiced(audio)) / 32; if (paused > 0) console.log(`  말소리가 끝나고 ${paused.toFixed(0)}ms 뒤 바로 반응: ${result.text}`); }
      if (result.final && result.text) { heard += ` ${result.text}`; finals += 1; if (part === quiet) { console.log(`말이 끝나고 ${extra * BLOCK_MS}ms 뒤 문장 끝`); break; } }
    }
    const errors = distance(plain(heard), plain(expected)); wrong += errors; letters += plain(expected).length;
    console.log(`  들은 글: ${heard.trim()}\n  원래 글: ${expected}\n  다른 글자 ${errors}, 확정 ${finals}번`);
  }
  times.sort((left, right) => left - right);
  console.log(`글자 오류 ${(wrong / letters * 100).toFixed(1)}%, 0.1초 소리 처리 중간값 ${times[times.length >> 1]!.toFixed(0)}ms, 가장 느림 ${times.at(-1)!.toFixed(0)}ms`);
  if (wrong / letters > 0.2) throw new Error("받아쓴 글이 너무 다릅니다.");
  if (process.platform === "darwin") await streaming();
  console.log("음성 검사 통과");
}

// 맥의 한국어 목소리로 쉬지 않고 이어 말하고, 말이 끝나기 전에 앞 명령부터 실행되는지 실제 속도로 잰다.
async function streaming(): Promise<void> {
  const file = path.join(root, "say.wav");
  execFileSync("/usr/bin/say", ["-v", "Yuna", "-o", file, "--data-format=LEI16@16000", "저장 누르고 아래로 내려 이름에 홍길동 입력하고 확인 눌러"]);
  const audio = samples(fs.readFileSync(file)), block = 32 * BLOCK_MS, began = performance.now(), ran: Array<[string, number]> = [];
  const spoken = new SpokenCommands({ execute: async (command) => { ran.push([command, performance.now() - began]); return { handled: true, did: command }; }, prepare: () => undefined, stop: () => undefined });
  const total = audio.length / 32;
  for (let from = 0, turn = 1; from < audio.length + block * 15; from += block, turn += 1) {
    await wait(Math.max(0, turn * BLOCK_MS - (performance.now() - began)));
    const part = from < audio.length ? Buffer.from(audio.subarray(from, from + block)) : Buffer.alloc(block);
    for (const result of await service.feed("streaming", part)) spoken.push(result.text, result.final, result.pause); const { text } = spoken.take(); if (text) console.log(`  ${(performance.now() - began).toFixed(0)}ms ${text}`);
  }
  console.log(`이어 말하기 ${total.toFixed(0)}ms 동안: ${ran.map(([command, at]) => `${command} ${at.toFixed(0)}ms`).join(", ")}`);
  if (ran.filter(([, at]) => at < total).length < 2) throw new Error("말이 끝나기 전에 실행하지 않았습니다.");
}
main().catch((error: unknown) => { console.error(error); process.exitCode = 1; }).finally(() => { service.stop(); fs.rmSync(root, { recursive: true, force: true }); });
