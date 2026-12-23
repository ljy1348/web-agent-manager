import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ModelBenchmarkService, parseBenchmarkArchive, parseCsv } from "../src/server/services/model-benchmarks";

// 파일 몇 개가 든 ZIP을 만든다.
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = []; const central: Buffer[] = []; let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const body = deflateRawSync(Buffer.from(text));
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); common.writeUInt16LE(8, 4); common.writeUInt32LE(crc32(text), 10);
    common.writeUInt32LE(body.length, 14); common.writeUInt32LE(Buffer.byteLength(text), 18); common.writeUInt16LE(Buffer.byteLength(name), 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04"), common, Buffer.from(name), body]);
    const tail = Buffer.alloc(14); tail.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from("PK\x01\x02"), Buffer.from([20, 0]), common, tail, Buffer.from(name)]));
    locals.push(local); offset += local.length;
  }
  const end = Buffer.alloc(22); end.write("PK\x05\x06"); end.writeUInt16LE(central.length, 8); end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(Buffer.concat(central).length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

const ARCHIVE = zip({
  "cursorbench_external.csv": "Model version,Score,Release date,Cost per task,Notes\ngpt-6.3-astra_xhigh,0.71,2026-11-20,4.5,\"쉼표, 그리고\n줄바꿈\"\ngemini-4-neon_unknown,0.69,2026-11-10,,\nbroken_high,,2026-11-10,,\n",
  "unrelated.csv": "Model version,Score\nx_high,1\n",
});

describe("모델 벤치마크 자료(#169)", () => {
  let directory: string;
  beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "wam-bench-")); });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  it("따옴표 안의 쉼표와 줄바꿈을 지켜 읽고, 점수가 없는 줄은 뺀다", () => {
    expect(parseCsv('a,b\r\n"1,""2""\n3",4')).toEqual([{ a: '1,"2"\n3', b: "4" }]);
    expect(parseBenchmarkArchive(ARCHIVE, "at").rows).toEqual([
      { benchmark: "cursorbench", model: "gpt-6.3-astra", effort: "xhigh", score: 0.71, cost: 4.5, released: "2026-11-20" },
      { benchmark: "cursorbench", model: "gemini-4-neon", effort: null, score: 0.69, cost: null, released: "2026-11-10" },
    ]);
  });

  it("하루에 한 번만 받고, 다시 켜도 저장한 자료를 쓰며, 받지 못하면 마지막 자료를 유지한다", async () => {
    let now = Date.parse("2026-12-23T00:00:00Z"); let calls = 0; let broken = false;
    const download = (async () => { calls += 1; return broken ? new Response("", { status: 503 }) : new Response(new Uint8Array(ARCHIVE)); }) as typeof fetch;
    const first = new ModelBenchmarkService(directory, download, () => now);
    expect((await first.get()).data!.rows).toHaveLength(2);
    await first.get();
    expect(calls).toBe(1);

    broken = true; now += 25 * 3_600_000;
    const restarted = new ModelBenchmarkService(directory, download, () => now);
    expect((await restarted.get()).data!.rows).toHaveLength(2);
    await expect.poll(async () => (await restarted.get()).error).toContain("503");
    expect((await restarted.get()).data!.rows).toHaveLength(2);
    expect(calls).toBe(2);
  });

  it("처음부터 받지 못하면 자료 없이 이유를 알린다", async () => {
    const service = new ModelBenchmarkService(directory, (async () => { throw new Error("인터넷 연결 없음"); }) as typeof fetch);
    expect(await service.get()).toEqual({ data: null, error: "인터넷 연결 없음" });
  });
});
