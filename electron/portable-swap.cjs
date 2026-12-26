// Windows 포터블 앱의 파일을 새 버전으로 바꾸고 다시 켠다(#179). 앱이 꺼져 있어야 하므로 준비 폴더에 복사한 node.exe로 따로 실행한다.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

// Windows는 막 끝난 프로그램이나 백신이 파일을 잠깐 잡고 있을 수 있어 시간 안에서 다시 시도한다.
async function renameRetrying(from, to, deadline, rename) {
  for (;;) {
    try { rename(from, to); return; }
    catch (error) {
      if (!["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(error.code) || Date.now() > deadline) throw error;
      await wait(250);
    }
  }
}

// next의 항목만 앱 폴더의 같은 이름과 바꾼다. 사용자가 같은 폴더에 둔 다른 파일은 건드리지 않는다. 하나라도 실패하면 모두 되돌린다.
async function swapEntries({ directory, exe, next, previous, retryMs = 60_000, rename = fs.renameSync }) {
  const moved = [];
  const undo = async () => {
    for (const { name, old } of moved.splice(0).reverse()) {
      if (fs.existsSync(path.join(directory, name))) await renameRetrying(path.join(directory, name), path.join(next, name), Date.now() + retryMs, rename);
      if (old) await renameRetrying(path.join(previous, name), path.join(directory, name), Date.now() + retryMs, rename);
    }
  };
  fs.rmSync(previous, { recursive: true, force: true });
  fs.mkdirSync(previous, { recursive: true });
  // 잠겨 있을 가능성이 큰 실행 파일과 resources부터 바꿔, 안 되면 일찍 멈춘다.
  const names = [exe, "resources", ...fs.readdirSync(next).filter((name) => name !== exe && name !== "resources")];
  const deadline = Date.now() + retryMs;
  try {
    for (const name of names) {
      const current = path.join(directory, name);
      const entry = { name, old: false };
      if (fs.existsSync(current)) { await renameRetrying(current, path.join(previous, name), deadline, rename); entry.old = true; }
      moved.push(entry);
      await renameRetrying(path.join(next, name), current, deadline, rename);
    }
  } catch (error) { await undo(); throw error; }
  return undo;
}

// 앱을 따로 켜고 프로세스 번호를 돌려준다.
function openApp(directory, exe) {
  return new Promise((resolve, reject) => {
    const child = spawn(path.join(directory, exe), [], { cwd: directory, detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(child.pid); });
  });
}

// 앱이 꺼지길 기다렸다가 바꾸고 켠다. 새 앱이 켜졌다는 표시 없이 꺼지면 이전 버전으로 되돌려 켠다.
async function run({ pid, directory, exe, next, previous, launched, timeoutSeconds, retryMs, logFile }) {
  const note = (message) => { if (logFile) try { fs.appendFileSync(logFile, `${new Date().toISOString()} ERROR [update] ${message}\n`); } catch { /* 기록하지 못해도 되돌리기는 계속한다. */ } };
  const until = Date.now() + 60_000;
  while (isAlive(pid)) { if (Date.now() > until) return note("앱이 60초 안에 꺼지지 않아 바꾸지 않았습니다."); await wait(200); }
  if (launched) fs.rmSync(launched, { force: true });
  let undo;
  try { undo = await swapEntries({ directory, exe, next, previous, retryMs }); }
  catch (error) { note(`파일을 바꾸지 못해 되돌렸습니다: ${error.message}`); await openApp(directory, exe); return; }
  let opened = null;
  try { opened = await openApp(directory, exe); } catch (error) { note(`새 앱을 켜지 못했습니다: ${error.message}`); }
  if (opened !== null) {
    if (!launched) return;
    const limit = Date.now() + timeoutSeconds * 1000;
    // 새 앱은 서버까지 뜨면 준비 폴더를 치운다. 이전 파일이 없어진 것도 성공이다. 켜져 있는 앱은 건드리지 않는다.
    while (Date.now() < limit && isAlive(opened)) { if (fs.existsSync(launched) || !fs.existsSync(previous)) return; await wait(250); }
    if (isAlive(opened) || fs.existsSync(launched) || !fs.existsSync(previous)) return;
  }
  note("새 앱이 바로 꺼져 이전 버전으로 되돌립니다.");
  await undo();
  await openApp(directory, exe);
}

if (require.main === module) {
  // 준비 폴더가 지워질 수 있게 작업 위치를 밖으로 옮긴다.
  const options = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  process.chdir(options.directory);
  run(options).catch(() => { process.exitCode = 1; });
}

module.exports = { swapEntries };
