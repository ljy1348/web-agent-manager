import os from "node:os";
import Database from "better-sqlite3";
import { AntigravityAdapter } from "../providers/antigravity";
import { ClaudeAdapter } from "../providers/claude";
import { CodexAdapter } from "../providers/codex";
import { GrokAdapter } from "../providers/grok";
import { openSearchDatabase, updateSearchIndex } from "./chat-search-index";

// 큰 대화 기록을 읽는 동안 서버가 멈추지 않게 따로 떠서 색인하고 끝나는 프로세스(#162).
const [mainFile, indexFile, backupRoot] = process.argv.slice(2);
// 채팅과 서버가 먼저 CPU를 쓰게 가장 낮은 순위로 돈다.
try { os.setPriority(os.constants.priority.PRIORITY_LOW); } catch { /* 순위를 못 바꿔도 색인은 한다. */ }
const main = new Database(mainFile, { readonly: true, fileMustExist: true });
const index = openSearchDatabase(indexFile);
const result = updateSearchIndex(main, index, [new CodexAdapter(), new ClaudeAdapter("", {}), new GrokAdapter(), new AntigravityAdapter()], undefined, backupRoot);
index.close();
main.close();
process.send?.(result, () => process.exit(0));
