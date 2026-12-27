export type SecurityCheckLevel = "danger" | "warn" | "info" | "ok" | "unknown";

export interface SecurityCheckItem {
  id: string;
  group: "network" | "computer";
  level: SecurityCheckLevel;
  title: string;
  detail?: string;
  fix?: string;
}

export interface SecurityCheckResult {
  checkedAt: string;
  platform: string;
  container: boolean;
  items: SecurityCheckItem[];
}
