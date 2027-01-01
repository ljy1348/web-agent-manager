import { t } from "./i18n";

// 임시 입력칸을 만들어 옛 방식(execCommand)으로 복사한다.
function copyWithSelection(text: string): boolean {
  const area = document.createElement("textarea");
  area.value = text;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  try { return document.execCommand("copy"); } catch { return false; } finally { document.body.removeChild(area); }
}

// 글을 복사하고 성공했는지 돌려준다. HTTPS가 아닌 LAN 접속 등 비보안 컨텍스트에서는 navigator.clipboard 자체가 없어 옛 방식으로 대체한다.
export async function copyText(text: string): Promise<boolean> {
  if (!navigator.clipboard?.writeText) return copyWithSelection(text);
  return navigator.clipboard.writeText(text).then(() => true, () => copyWithSelection(text));
}

// 복사한 결과를 화면에 알린다. 실패했으면 복사했다고 하지 않는다.
export async function copyAndReport(text: string, done: string, report: (message: string) => void, failed = t("복사하지 못했습니다.")): Promise<void> {
  report(await copyText(text) ? done : failed);
}
