import { canManage } from "../../shared/computer-status";
import { isSameUsageAccount, type UsageAccountRow } from "../../shared/usage-account";
import type { FederationService } from "./federation";
import { TextError } from "../core/text-error";

const ANNOUNCE_INTERVAL_MS = 30_000;
const LEASE_MS = 5 * 60_000;
const FRESH_MS = 15 * 60_000;

type UsageSource = () => Array<UsageAccountRow & { data_status?: string; last_success_at?: string | null }>;

// 같은 계정을 쓰는 컴퓨터가 여럿이면 메인 한 대만 세션 유지 단답을 보내게 한다(#154).
// 메인은 맡은 계정을 30초마다 알리고, 받은 컴퓨터는 5분 동안 그 계정을 쉰다. 메인이 꺼지면 다시 스스로 보낸다.
export class KeepaliveOwner {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private claims: { rows: UsageAccountRow[]; expiresAt: number } = { rows: [], expiresAt: 0 };
  private announced: { rows: UsageAccountRow[]; expiresAt: number } = { rows: [], expiresAt: 0 };

  constructor(private readonly federation: Pick<FederationService, "list" | "request">, private readonly usage: UsageSource, private readonly now: () => number = Date.now) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.announce().catch(() => undefined); }, ANNOUNCE_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  // 메인이 맡겠다고 알린 계정 목록을 받아 둔다. 새 목록이 오면 이전 목록을 대신한다.
  accept(input: unknown): void {
    if (!Array.isArray(input) || input.length > 100) throw new TextError("세션 유지 계정 목록이 올바르지 않습니다.");
    const rows = input.map((item): UsageAccountRow => {
      if (!item || typeof item !== "object" || typeof item.provider !== "string") throw new TextError("세션 유지 계정 형식이 올바르지 않습니다.");
      return {
        provider: item.provider,
        account_key: typeof item.account_key === "string" ? item.account_key : null,
        details_json: typeof item.details_json === "string" && item.details_json.length <= 50_000 ? item.details_json : null,
      };
    });
    this.claims = { rows, expiresAt: this.now() + LEASE_MS };
  }

  // 다른 컴퓨터가 이 계정을 맡고 있는지 본다. 나도 이 계정을 맡겠다고 알린 상태면 둘 다 쉬는 일이 없게 내가 보낸다.
  covers(row: UsageAccountRow): boolean {
    const now = this.now();
    const includes = (group: { rows: UsageAccountRow[]; expiresAt: number }) => group.expiresAt > now && group.rows.some((item) => isSameUsageAccount(item, row, now));
    return includes(this.claims) && !includes(this.announced);
  }

  // 지금 사용량을 정상으로 읽는 계정만 맡겠다고 연결된 컴퓨터에 알린다. 이 기능이 없는 예전 버전은 404라 건너뛴다.
  async announce(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const nodes = this.federation.list().filter(canManage);
      if (!nodes.length) return;
      const rows = this.usage()
        .filter((row) => row.data_status === "fresh" && this.now() - Date.parse(row.last_success_at ?? "") < FRESH_MS && !this.covers(row))
        // 사용량 숫자는 계정 비교값이 없는 agy를 가려낼 때만 필요하므로 그때만 보낸다.
        .map(({ provider, account_key, details_json }) => ({ provider, account_key: account_key ?? null, details_json: account_key ? null : details_json ?? null }));
      const results = await Promise.allSettled(nodes.map((node) => this.federation.request(node.id, "/usage/keepalive-owner", "POST", { accounts: rows }, 10_000)));
      if (results.some((result) => result.status === "fulfilled" && result.value.status === 204)) this.announced = { rows, expiresAt: this.now() + LEASE_MS };
    } finally { this.busy = false; }
  }
}
