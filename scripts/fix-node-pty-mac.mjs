// 맥 앱에 넣을 node-pty에서 터미널을 열 때마다 파일이 남는 문제를 고쳐 다시 컴파일한다(#204).
// TODO: 같은 수정이 들어간 node-pty 정식 버전(1.2.0 이상)이 나오면 올리고 이 파일과 빌드 단계를 지운다. 검사(check-pty-leak.mjs)는 남긴다.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// [찾을 코드, 바꿀 코드]. 하나라도 정확히 한 번 나오지 않으면 부품이 바뀐 것이므로 멈춘다.
const EDITS = [
  // 종료를 기다리는 kqueue를 닫는다.
  ["          HANDLE_EINTR(waitpid(pid, &stat_loc, 0));\n        }\n      }\n    }\n#else\n",
    "          HANDLE_EINTR(waitpid(pid, &stat_loc, 0));\n        }\n      }\n    }\n    if (kq != -1) close(kq);\n#else\n"],
  // 실행에 실패하면 열어 둔 터미널을 닫는다.
  ["  if (err != 0) {\n    throw Napi::Error::New(napiEnv, \"posix_spawnp failed.\");",
    "  if (err != 0) {\n    if (master != -1) close(master);\n    throw Napi::Error::New(napiEnv, \"posix_spawnp failed.\");"],
  // 번호 0~2를 피하려고 연 예비 터미널을 어떤 경로로 끝나도 모두 닫는다.
  ["  int low_fds[3];\n  size_t count = 0;\n",
    "  struct FdCloser {\n    int fds[3];\n    ~FdCloser() {\n      for (int fd : fds)\n        if (fd != -1) close(fd);\n    }\n  };\n  FdCloser low = {{-1, -1, -1}};\n  int (&low_fds)[3] = low.fds;\n  size_t count = 0;\n"],
  // 부모 쪽에 남는 자식 터미널을 닫는다.
  ["  slave = open(slave_pty_name, O_RDWR | O_NOCTTY);\n  if (slave == -1) {\n    return;\n  }\n",
    "  slave = open(slave_pty_name, O_RDWR | O_NOCTTY);\n  if (slave == -1) {\n    return;\n  }\n  FdCloser slave_closer = {{slave, -1, -1}};\n"],
  // 첫 예비 터미널을 빠뜨리던 정리 코드는 위의 FdCloser가 대신한다.
  ["\n  for (; count > 0; count--) {\n    close(low_fds[count]);\n  }\n", "\n"],
];

/** node-pty 1.1.0의 macOS 코드에서 닫지 않던 파일을 닫도록 바꾼다. */
export function patchPtySource(source) {
  return EDITS.reduce((text, [before, after]) => {
    if (text.split(before).length !== 2) throw new Error(`node-pty 코드가 예상과 다릅니다. 이 수정이 아직 필요한지 확인하세요:\n${before}`);
    return text.replace(before, () => after);
  }, source);
}

/** 고친 코드를 컴파일해 앱에 묶이는 파일(prebuilds)을 바꾼다. */
function main() {
  if (process.platform !== "darwin") throw new Error("macOS에서만 실행합니다.");
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const pty = path.join(root, "node_modules/node-pty");
  const file = path.join(pty, "src/unix/pty.cc");
  fs.writeFileSync(file, patchPtySource(fs.readFileSync(file, "utf8")));
  execFileSync(process.execPath, [path.join(root, "node_modules/node-gyp/bin/node-gyp.js"), "rebuild"], { cwd: pty, stdio: "inherit" });
  fs.copyFileSync(path.join(pty, "build/Release/pty.node"), path.join(pty, "prebuilds", `darwin-${process.arch}`, "pty.node"));
  // build 폴더가 남으면 node-pty가 prebuilds보다 먼저 읽으므로 지운다.
  fs.rmSync(path.join(pty, "build"), { recursive: true, force: true });
  console.log("터미널 부품을 고쳐 다시 만들었습니다.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
