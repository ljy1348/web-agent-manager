import { t } from "./i18n";

// 채팅 터미널을 끄기 전에 묻는 말. 끄는 화면은 모두 이 말을 쓴다.
export function stopChatMessage(name: string): string {
  return t("\"{name}\" 채팅 터미널을 종료할까요?\n\n진행 중인 작업과 리밋 재개 대기도 함께 종료됩니다.", { name });
}

// 채팅 터미널을 끌지 묻고, 끄지 못하면 이유를 알린다.
export async function stopChatTerminal(name: string, stop: () => Promise<unknown>): Promise<void> {
  if (!window.confirm(stopChatMessage(name))) return;
  try {
    await stop();
  } catch (error: any) {
    window.alert(error?.message || t("터미널 종료에 실패했습니다."));
  }
}
