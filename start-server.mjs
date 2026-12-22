// 서버를 켜는 고정 진입점(#118). 업데이트로 dist를 바꾸는 순간에 꺼지면 dist 안의 실행기도 없으므로,
// 먼저 이전 dist를 제자리에 돌려놓고 실행기를 부른다. 나머지 복구는 실행기가 이어서 한다.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, "dist");
const previous = path.join(root, ".update", "previous", "dist");
if (!fs.existsSync(dist) && fs.existsSync(previous)) fs.renameSync(previous, dist);
await import(pathToFileURL(path.join(dist, "server", "scripts", "start-server.js")).href);
