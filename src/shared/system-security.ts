import type { LocalizedText } from "./i18n";

export type SecurityCheckLevel = "danger" | "warn" | "info" | "ok" | "unknown";

export interface SecurityCheckItem {
  id: string;
  group: "network" | "computer";
  level: SecurityCheckLevel;
  title: string;
  detail?: string;
  fix?: string;
  // 값이 낀 글의 틀과 값. 화면이 고른 언어로 바꿀 때 쓴다(#280).
  titleText?: LocalizedText;
  detailText?: LocalizedText;
  fixText?: LocalizedText;
}

export interface SecurityCheckResult {
  checkedAt: string;
  platform: string;
  container: boolean;
  items: SecurityCheckItem[];
}
