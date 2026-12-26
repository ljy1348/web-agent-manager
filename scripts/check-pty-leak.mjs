// 터미널을 여러 번 열고 닫은 뒤 이 프로그램에 남은 파일이 없는지 확인한다(#204). 사용법: node scripts/check-pty-leak.mjs [node-pty 폴더]
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const ROUNDS = 20;
const pty = createRequire(import.meta.url)(path.resolve(process.argv[2] ?? "node_modules/node-pty"));

/** 지금 열려 있는 파일 수를 센다. */
const openFiles = () => fs.readdirSync("/dev/fd").length;

/** 터미널을 하나 열어 출력이 온전한지 보고 끝날 때까지 기다린다. */
function runOnce() {
  return new Promise((resolve, reject) => {
    const term = pty.spawn("/bin/echo", ["terminal-ok"], { cwd: "/tmp" });
    const timer = setTimeout(() => reject(new Error("터미널이 끝나지 않았습니다.")), 10_000);
    let output = "";
    term.onData((data) => { output += data; });
    term.onExit(() => { clearTimeout(timer); output.includes("terminal-ok") ? resolve() : reject(new Error("터미널 출력이 없습니다.")); });
  });
}

await runOnce(); // 처음 한 번만 여는 파일은 세지 않는다.
await new Promise((resolve) => setTimeout(resolve, 500));
const before = openFiles();
for (let index = 0; index < ROUNDS; index += 1) await runOnce();
await new Promise((resolve) => setTimeout(resolve, 500));
const left = openFiles() - before;
console.log(`터미널 ${ROUNDS}번을 열고 닫은 뒤 남은 파일: ${left}개`);
process.exit(left > 2 ? 1 : 0);
