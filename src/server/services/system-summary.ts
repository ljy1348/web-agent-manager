import fs from "node:fs";
import os from "node:os";
import { isMacUserDisk } from "../../shared/computer-status";
import type { SummaryDisk, SystemSummary } from "../../shared/computer-status";
import type { MeasuredCapacity } from "../core/server-capacity";
import type { SystemMetricsService } from "./system-metrics";

// systeminformation의 fsSize() 한 줄. fs와 type은 운영체제에 따라 비어 있을 수 있다.
export interface RawDisk { mount: string; size: number; used: number; use: number; fs?: string; type?: string; available?: number; rw?: boolean | null }

// 읽기 전용 이미지(snap 등)와 메모리 폴더는 늘 가득 차 있거나 디스크가 아니다.
const NOT_A_DISK = new Set(["squashfs", "erofs", "iso9660", "udf", "cramfs", "tmpfs", "devtmpfs", "devfs", "autofs"]);
const MAC_DATA = "/System/Volumes/Data";

// 디스크가 차는지 볼 때 의미 있는 것만 남긴다. 같은 디스크가 여러 곳에 연결돼 있으면 하나만 둔다(#271).
export function meaningfulDisks(disks: RawDisk[]): SummaryDisk[] {
  const macData = disks.some((disk) => disk.mount === MAC_DATA);
  const found = new Map<string, RawDisk>();
  const usable = disks.filter((disk) => {
    if (!(disk.size > 0) || !Number.isFinite(disk.use) || NOT_A_DISK.has((disk.type ?? "").toLowerCase()) || disk.fs?.startsWith("/dev/loop")) return false;
    // 맥의 /는 잠긴 시스템 영역이고 실제 파일은 Data 볼륨에 있다. 나머지 시스템 볼륨은 사용자가 채우지 않는다.
    if (macData) return disk.mount === MAC_DATA || (disk.mount !== "/" && disk.rw !== false && isMacUserDisk(disk.mount));
    if (disk.mount.startsWith("/System/Volumes/")) return false;
    return !/^\/(?:usr\/lib\/wsl|mnt\/wslg)(?:\/|$)/.test(disk.mount);
  });
  // 컨테이너의 /(overlay)는 호스트 디스크 위에 있어, 같은 디스크를 연결한 다른 자리와 크기와 여유가 똑같다.
  const overlays = new Set(usable.filter((disk) => disk.type === "overlay").map((disk) => `${disk.size}:${disk.available}`));
  for (const disk of usable) {
    const space = `${disk.size}:${disk.available}`;
    const key = overlays.has(space) ? space : disk.fs || disk.mount;
    const current = found.get(key);
    if (!current || disk.mount.length < current.mount.length) found.set(key, disk);
  }
  return [...found.values()].map((disk) => ({ mount: disk.mount === MAC_DATA ? "/" : disk.mount, size: disk.size, used: disk.used, usePercent: disk.use }))
    .sort((a, b) => a.mount.localeCompare(b.mount));
}

// 도커·podman 안에서 도는지 본다.
export function runsInContainer(platform: string = process.platform, exists: (file: string) => boolean = fs.existsSync): boolean {
  return platform === "linux" && (exists("/.dockerenv") || exists("/run/.containerenv"));
}

// 코어 수도 컨테이너의 한도를 반영하지 않는 os.cpus()로 센다.
// 이 컴퓨터의 상태를 짧게 줄인다. 늘 컴퓨터 전체를 보이고, 컨테이너의 몫은 따로 준다(#344). 아직 한 번도 재지 못했으면 null이다.
export function readSystemSummary(metrics: Pick<SystemMetricsService, "snapshot" | "disks">, capacity: MeasuredCapacity, version: string, container = runsInContainer(), hostCores = os.cpus().length): SystemSummary | null {
  const { latest } = metrics.snapshot();
  if (!latest) return null;
  const memoryLimited = capacity.memoryLimit !== null && capacity.memoryLimit < latest.memory.total;
  return {
    measuredAt: latest.timestamp,
    version,
    platform: process.platform,
    container,
    uptimeSeconds: latest.uptimeSeconds,
    cpu: { percent: latest.cpuPercent, cores: hostCores, scope: "computer" },
    memory: { total: latest.memory.total, available: latest.memory.available, scope: "computer" },
    disks: metrics.disks(),
    ...(capacity.cpuLimited || memoryLimited ? { limit: {
      cores: capacity.cpuCores,
      cpuPercent: capacity.cpuLimited ? capacity.cpuUsage === null ? null : capacity.cpuUsage * 100 : latest.cpuPercent,
      memoryTotal: memoryLimited ? capacity.memoryLimit! : latest.memory.total,
      memoryAvailable: memoryLimited ? Math.min(capacity.availableMemory, capacity.memoryLimit!) : latest.memory.available,
    } } : {}),
  };
}
