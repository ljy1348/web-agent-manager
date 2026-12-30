import fs from "node:fs";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { KIND_BENCHMARKS, normalizeEffort, normalizeModel, type BenchmarkData, type BenchmarkRow } from "../../shared/work-routing";
import { TextError } from "../core/text-error";

// Epoch AI가 CC BY 4.0으로 공개하는 벤치마크 모음. 외부에서 모은 점수는 원래 출처의 조건도 따르므로 저장소에 넣지 않고 쓸 때 받는다(#169).
export const BENCHMARK_SOURCE_URL = "https://epoch.ai/data/benchmark_data.zip";
export const BENCHMARK_ATTRIBUTION = { name: "Epoch AI, Capabilities & benchmarking", url: "https://epoch.ai/benchmarks", license: "CC BY 4.0" };
const REFRESH_MS = 24 * 60 * 60_000;
const RETRY_MS = 60 * 60_000;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_DOWNLOAD_BYTES = 30 * 1024 * 1024;
const MAX_ENTRY_BYTES = 10 * 1024 * 1024;
// 파일마다 점수 열 이름이 다르다.
const SCORE_COLUMNS: Record<string, string> = {
  cursorbench: "Score", frontiercode: "Main score", frontierswe: "Score", deepswe: "Pass@1", webdev_arena: "Arena Score", apex_agents: "Pass@1 score", critpt_v2: "Accuracy",
};

// ZIP에서 원하는 파일만 꺼낸다. 목록(중앙 디렉터리)에 적힌 크기를 넘는 내용은 받지 않는다.
export function readZipEntries(archive: Buffer, wanted: (name: string) => boolean): Map<string, Buffer> {
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new TextError("압축 파일 형식이 올바르지 않습니다.");
  const entries = new Map<string, Buffer>();
  let offset = archive.readUInt32LE(end + 16);
  for (let index = archive.readUInt16LE(end + 10); index > 0; index -= 1) {
    if (archive.readUInt32LE(offset) !== 0x02014b50) throw new TextError("압축 파일 목록이 올바르지 않습니다.");
    const method = archive.readUInt16LE(offset + 10);
    const [compressed, size] = [archive.readUInt32LE(offset + 20), archive.readUInt32LE(offset + 24)];
    const [nameLength, extraLength, commentLength] = [28, 30, 32].map((at) => archive.readUInt16LE(offset + at));
    const name = archive.toString("utf8", offset + 46, offset + 46 + nameLength);
    if (wanted(name) && size <= MAX_ENTRY_BYTES && (method === 0 || method === 8)) {
      const header = archive.readUInt32LE(offset + 42);
      const start = header + 30 + archive.readUInt16LE(header + 26) + archive.readUInt16LE(header + 28);
      const body = archive.subarray(start, start + compressed);
      entries.set(name, method === 0 ? body : inflateRawSync(body, { maxOutputLength: MAX_ENTRY_BYTES }));
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

// 따옴표 안의 쉼표와 줄바꿈을 지키며 CSV를 읽는다.
export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [[]];
  let field = ""; let quoted = false;
  const source = text.replace(/^\uFEFF/, "");
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char !== '"') field += char;
      else if (source[index + 1] === '"') { field += '"'; index += 1; } else quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "," || char === "\n") {
      rows.at(-1)!.push(field.replace(/\r$/, "")); field = "";
      if (char === "\n") rows.push([]);
    } else field += char;
  }
  if (field || rows.at(-1)!.length) rows.at(-1)!.push(field);
  const [header = [], ...body] = rows.filter((row) => row.length);
  return body.map((row) => Object.fromEntries(header.map((name, index) => [name, row[index] ?? ""])));
}

// 압축 파일에서 쓰는 벤치마크만 읽어 모델별 점수로 정리한다.
export function parseBenchmarkArchive(archive: Buffer, fetchedAt: string): BenchmarkData {
  const used = new Set(Object.values(KIND_BENCHMARKS).flatMap((weights) => Object.keys(weights)));
  const entries = readZipEntries(archive, (name) => used.has(name.replace(/_external\.csv$/, "")));
  const rows: BenchmarkRow[] = [];
  for (const [name, content] of entries) {
    const benchmark = name.replace(/_external\.csv$/, "");
    for (const record of parseCsv(content.toString("utf8"))) {
      const version = record["Model version"] ?? "";
      const score = Number(record[SCORE_COLUMNS[benchmark]] || NaN);
      if (!version || !Number.isFinite(score)) continue;
      const split = version.lastIndexOf("_");
      const cost = Number(record["Cost per task"] || record["Mean cost (USD)"] || record["Average cost (USD)"] || record.Cost || NaN);
      rows.push({
        benchmark, model: normalizeModel(split > 0 ? version.slice(0, split) : version).model, effort: split > 0 ? normalizeEffort(version.slice(split + 1)) : null,
        score, cost: cost > 0 ? cost : null, released: /^\d{4}-\d{2}-\d{2}/.exec(record["Release date"] ?? "")?.[0] ?? null,
      });
    }
  }
  if (!rows.length) throw new TextError("벤치마크 자료에서 점수를 찾지 못했습니다.");
  return { fetchedAt, rows };
}

// 벤치마크 자료를 하루에 한 번 받아 파일에 두고, 받지 못하면 마지막 자료를 계속 쓴다(#169).
export class ModelBenchmarkService {
  private readonly file: string;
  private data: BenchmarkData | null = null;
  private pending: Promise<void> | null = null;
  private triedAt = 0;
  private error: string | null = null;

  constructor(dataDir: string, private readonly download: typeof fetch = fetch, private readonly now: () => number = Date.now) {
    this.file = path.join(dataDir, "model-benchmarks.json");
    try { this.data = JSON.parse(fs.readFileSync(this.file, "utf8")) as BenchmarkData; } catch { /* 아직 받은 적이 없다. */ }
  }

  // 자동 선택이나 설정 화면에서 쓸 때만 받는다. 이미 자료가 있으면 갱신을 기다리지 않는다.
  async get(): Promise<{ data: BenchmarkData | null; error: string | null }> {
    const age = this.data ? this.now() - Date.parse(this.data.fetchedAt) : Infinity;
    if (age > REFRESH_MS && this.now() - this.triedAt > RETRY_MS) {
      this.triedAt = this.now();
      this.pending ??= this.refresh().finally(() => { this.pending = null; });
    }
    if (!this.data && this.pending) await this.pending;
    return { data: this.data, error: this.error };
  }

  private async refresh(): Promise<void> {
    try {
      const reply = await this.download(BENCHMARK_SOURCE_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!reply.ok || Number(reply.headers.get("content-length") ?? 0) > MAX_DOWNLOAD_BYTES) throw new TextError("자료를 받지 못했습니다({status}).", { status: reply.status });
      const archive = Buffer.from(await reply.arrayBuffer());
      if (archive.length > MAX_DOWNLOAD_BYTES) throw new TextError("자료가 너무 큽니다.");
      this.data = parseBenchmarkArchive(archive, new Date(this.now()).toISOString());
      this.error = null;
      const temporary = `${this.file}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(this.data), { mode: 0o600 });
      fs.renameSync(temporary, this.file);
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    }
  }
}
