import fs from "node:fs";
import path from "node:path";
import { HISTORY_READER_FILE, historyReaderFingerprint } from "../src/server/services/history-file-states";

// 기록을 읽는 코드의 지문을 빌드 결과에 남긴다. 읽는 방법이 그대로인 업데이트는 기록을 다시 읽지 않는다(#198).
fs.writeFileSync(path.join("dist", "server", HISTORY_READER_FILE), `${historyReaderFingerprint()}\n`);
