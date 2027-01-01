import fs from "node:fs";
import os from "node:os";
import type { ProtectReason } from "../../shared/host-services";
import type { ContainerEntry, ServiceEntry } from "./host-tools";
import { collectProcessList } from "./system-metrics";

// WAM이 어느 프로세스·컨테이너·서비스 안에서 도는지. 확인하지 못한 것은 null이다.
export interface OwnPlace {
  // WAM과 WAM을 띄운 프로그램들의 번호
  pids: Set<number> | null;
  // 리눅스에서 WAM이 속한 cgroup 경로. systemd 서비스마다 하나씩 있다.
  groups: string[];
  // WAM이 컨테이너 안에 있을 때 그 번호로 볼 수 있는 값들(64자리 번호나 앞 12자리)
  container: boolean;
  containerIds: string[];
}

const SYSTEM_UNITS = /^(?:docker|snap\.docker\..*|containerd|podman|dbus(?:-broker)?|networkmanager|networking|network|dhcpcd|wpa_supplicant|iwd|connman|polkit|firewalld|ufw|nftables|iptables|user@.*|user-runtime-dir@.*|getty@.*|systemd-.*|com\.docker(?:\..*)?|com\.apple\..*|rpcss|rpceptmapper|dcomlaunch|lsm|dhcp|dnscache|nsi|nlasvc|netprofm|wlansvc|netman|bfe|mpssvc|termservice|vmcompute|hns|winmgmt|plugplay|samss)$/i;
const word = (names: string): RegExp => new RegExp(`(?:^|[^a-z0-9])(?:${names})`, "i");
const WAM = word("(?:web-agent-manager|myagent|wam)(?![a-z0-9])");
// 바깥에서 들어오는 길을 만드는 프로그램. 멈추면 다시 켤 방법이 없어질 수 있다.
const TUNNELS = word("cloudflared|tailscale|zerotier|ngrok|wireguard|wg-(?:quick|easy)|openvpn|frpc|frps|autossh|rathole|netbird|headscale|nebula|twingate|strongswan|sshd?(?![a-z0-9])");
const PROXIES = word("nginx|caddy|traefik|haproxy|apache2?(?![a-z0-9])|httpd|envoy|swag(?![a-z0-9])");

// 부모를 따라 올라가며 WAM을 띄운 프로그램들을 모은다. 1번은 모두의 부모라 뺀다.
export function ancestorsOf(pid: number, processes: Array<{ pid: number; parentPid: number }>): Set<number> | null {
  const parents = new Map(processes.map((item) => [item.pid, item.parentPid]));
  if (!parents.has(pid)) return null;
  const found = new Set<number>();
  for (let current = pid; current > 1 && !found.has(current); current = parents.get(current) ?? 0) found.add(current);
  return found;
}

// /proc 파일에서 이 컨테이너의 번호로 볼 수 있는 값을 찾는다. 도커는 hostname 파일을 번호가 든 폴더에서 연결한다.
export function containerIdsFrom(mountinfo: string, cgroup: string, hostname: string): string[] {
  const ids = [...mountinfo.matchAll(/\/(?:overlay-)?containers\/([0-9a-f]{64})\//g), ...cgroup.matchAll(/(?:docker|libpod|containers?)[-/]([0-9a-f]{64})/g)].map((match) => match[1]);
  return [...new Set([...ids, ...(/^[0-9a-f]{12}$/.test(hostname) ? [hostname] : [])])];
}

const read = (file: string): string => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };

// WAM이 지금 도는 자리를 읽는다.
export async function readOwnPlace(container: boolean): Promise<OwnPlace> {
  const cgroup = read("/proc/self/cgroup");
  const processes = await collectProcessList().then(({ list }) => list, () => []);
  return {
    pids: ancestorsOf(process.pid, processes),
    groups: cgroup.split("\n").map((line) => line.split(":").slice(2).join(":")).filter((group) => group && group !== "/"),
    container, containerIds: container ? containerIdsFrom(read("/proc/self/mountinfo"), cgroup, os.hostname()) : [],
  };
}

const isOwnContainer = (item: ContainerEntry, own: OwnPlace): boolean => own.containerIds.some((id) => item.id.startsWith(id) || id.startsWith(item.id));

// 재시작하면 안 되는 컨테이너인지 본다. proxied는 지금 요청이 프록시를 거쳐 왔는지다.
export function protectContainer(item: ContainerEntry, all: ContainerEntry[], own: OwnPlace, proxied: boolean): ProtectReason | null {
  const name = `${item.name} ${item.image.split("/").at(-1)}`;
  if (isOwnContainer(item, own) || WAM.test(name)) return "wam";
  // 같은 Compose 묶음에는 WAM이 쓰는 터널이나 프록시가 함께 있는 일이 많다.
  const project = all.find((entry) => isOwnContainer(entry, own))?.project;
  if ((project && item.project === project) || TUNNELS.test(name)) return "connection";
  if (proxied && PROXIES.test(name) && (item.hostNetwork || item.ports.some((port) => /:(?:80|443)->/.test(port)))) return "connection";
  // WAM이 컨테이너 안에 있는데 어느 것인지 모르면 자신을 고를 수도 있다.
  return own.container && !own.containerIds.length ? "unsure" : null;
}

// 재시작하면 안 되는 서비스인지 본다. 이름보다 먼저 WAM의 프로세스가 그 서비스에 속하는지를 본다.
export function protectService(item: ServiceEntry, own: OwnPlace, proxied: boolean): ProtectReason | null {
  const inside = (item.pid > 0 && own.pids?.has(item.pid)) || (item.group && own.groups.some((group) => group === item.group || group.startsWith(`${item.group}/`)));
  const units = own.groups.flatMap((group) => group.split("/").filter((part) => part.endsWith(".service")));
  const base = item.name.split("/").at(-1)!.replace(/\.service$/, "");
  if (inside || WAM.test(base)) return "wam";
  // 이 서비스가 멈추면 WAM의 서비스도 함께 멈추도록 묶여 있는 것
  if (item.dependents.some((unit) => units.includes(unit)) || TUNNELS.test(base) || (proxied && PROXIES.test(base))) return "connection";
  if (SYSTEM_UNITS.test(base)) return "system";
  return own.pids ? null : "unsure";
}
