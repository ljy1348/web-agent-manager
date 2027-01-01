import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractFile, listPackage } from "@electron/asar";

// 한 컴퓨터에서 여러 운영체제의 앱을 만들면 다른 운영체제의 부품이 섞여도 묶기는 성공한다. 묶은 앱의 파일을 직접 읽어 확인한다(#328).
const TARGETS = {
  mac: {
    folder: "mac-arm64/web-agent-manager.app/Contents", resources: "Resources", executables: ["MacOS/web-agent-manager", "Resources/node/node"],
    modules: ["@node-datachannel/darwin-arm64/node_datachannel.node", "node-pty/prebuilds/darwin-arm64/pty.node", "node-pty/prebuilds/darwin-arm64/spawn-helper"],
  },
  windows: {
    folder: "win-unpacked", resources: "resources", executables: ["web-agent-manager.exe", "resources/node/node.exe"],
    modules: ["@node-datachannel/win32-x64-msvc/node_datachannel.node", ...["conpty.node", "conpty_console_list.node", "conpty/conpty.dll", "conpty/OpenConsole.exe"].map((name) => `node-pty/prebuilds/win32-x64/${name}`)],
  },
  // 리눅스 앱은 컴퓨터에 설치된 Node를 쓰고, node-pty는 미리 만든 파일이 없어 컴파일한 것을 넣는다.
  linux: { folder: "linux-unpacked", resources: "resources", executables: ["web-agent-manager"], modules: ["@node-datachannel/linux-x64-gnu/node_datachannel.node", "node-pty/build/Release/pty.node"] },
};
const COMMON_MODULES = ["better-sqlite3/build/Release/better_sqlite3.node"];

// 실행 파일의 머리말로 어느 운영체제용인지 읽는다. 지원하지 않는 종류면 null이다.
export function binaryTarget(file) {
  const handle = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(4096); const size = fs.readSync(handle, head, 0, head.length, 0);
    if (size < 64) return null;
    if (head.readUInt32BE(0) === 0x7f454c46) return head[4] === 2 && head.readUInt16LE(18) === 62 ? "linux" : null;
    if (head.readUInt32LE(0) === 0xfeedfacf) return head.readUInt32LE(4) === 0x0100000c ? "mac" : null;
    if (head.toString("latin1", 0, 2) !== "MZ") return null;
    const pe = head.readUInt32LE(60);
    return pe + 6 <= size && head.toString("latin1", pe, pe + 4) === "PE\0\0" && head.readUInt16LE(pe + 4) === 0x8664 ? "windows" : null;
  } finally { fs.closeSync(handle); }
}

// 폴더 안 모든 파일의 상대 경로. 구분자는 항상 /이다.
function filesIn(root, directory = "") {
  return fs.readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const name = directory ? `${directory}/${entry.name}` : entry.name;
    return entry.isDirectory() ? filesIn(root, name) : [name];
  });
}

// 앱에 든 우리 파일의 이름과 내용. 맥은 app 폴더에, 나머지는 asar와 그 옆 폴더에 들어 있다.
function appFiles(resources) {
  if (fs.existsSync(path.join(resources, "app"))) return { modules: path.join(resources, "app/node_modules"), names: ["electron", "dist", "skills"].flatMap((name) => filesIn(path.join(resources, "app"), name)), read: (name) => fs.readFileSync(path.join(resources, "app", name)) };
  const archive = path.join(resources, "app.asar"); const unpacked = `${archive}.unpacked`;
  const electron = listPackage(archive).map((name) => name.replaceAll("\\", "/").slice(1)).filter((name) => /^electron\/.*\.[^/]+$/.test(name));
  return {
    modules: path.join(unpacked, "node_modules"), names: [...electron, ...["dist", "skills"].flatMap((name) => filesIn(unpacked, name))],
    read: (name) => name.startsWith("electron/") ? extractFile(archive, path.normalize(name)) : fs.readFileSync(path.join(unpacked, name)),
  };
}

// 묶은 앱 하나를 확인하고 문제를 모두 돌려준다.
export function packageProblems({ target, output, source, version }) {
  const { folder, resources, executables, modules } = TARGETS[target]; const app = path.join(output, folder); const problems = [];
  const files = appFiles(path.join(app, resources));
  const packaged = JSON.parse(files.read("package.json").toString("utf8")).version;
  if (packaged !== version) problems.push(`버전이 다릅니다: ${packaged}`);
  // 세 앱을 같은 커밋에서 만들었는지는 만든 곳의 파일과 내용이 같은지로 확인한다.
  const expected = ["electron", "dist", "skills"].flatMap((name) => filesIn(source, name)); const names = new Set(files.names);
  for (const name of expected) {
    if (!names.has(name)) problems.push(`빠진 파일: ${name}`);
    else if (!files.read(name).equals(fs.readFileSync(path.join(source, name)))) problems.push(`내용이 다른 파일: ${name}`);
  }
  for (const name of files.names) if (!expected.includes(name)) problems.push(`더 들어간 파일: ${name}`);
  const required = [...executables.map((name) => path.join(app, name)), ...[...COMMON_MODULES, ...modules].map((name) => path.join(files.modules, name))];
  // node-pty는 모든 운영체제용 파일을 함께 배포한다. 그 밖의 부품은 모두 이 운영체제용이어야 한다.
  const native = filesIn(files.modules).filter((name) => name.endsWith(".node") && !name.startsWith("node-pty/prebuilds/")).map((name) => path.join(files.modules, name));
  for (const file of new Set([...required, ...native])) {
    if (!fs.existsSync(file)) problems.push(`빠진 부품: ${path.relative(app, file)}`);
    else if (binaryTarget(file) !== target) problems.push(`이 운영체제용이 아닌 부품: ${path.relative(app, file)}`);
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [version, ...targets] = process.argv.slice(2);
  if (!version || !targets.length || targets.some((target) => !TARGETS[target])) throw new Error("사용법: check-desktop-packages.mjs <버전> <mac|windows|linux>...");
  for (const target of targets) {
    const problems = packageProblems({ target, output: "release/desktop", source: ".", version });
    if (problems.length) { console.error(`${target} 앱에 문제가 있습니다(${problems.length}개).\n${problems.slice(0, 20).join("\n")}`); process.exit(1); }
    console.log(`${target} 앱 확인: 같은 코드, ${target}용 부품`);
  }
}
