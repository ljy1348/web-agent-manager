// 확장 프로그램은 빌드하지 않는 JS라서 서버와 시험에서 쓰는 함수의 타입만 적는다(#290).
declare module "*/browser-extension/rules.js" {
  export function siteOf(host: string): string;
  export function isSharedDomain(site: string): boolean;
  export function belongsTo(cookieDomain: string, host: string): boolean;
  export function isMoneySite(site: string): boolean;
  export function parseCode(code: string): { origin: string; token: string };
  export function siteOrigins(site: string): string[];
}
