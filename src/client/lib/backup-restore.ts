import { t } from "./i18n";

// 되돌린 채팅. resumable이 false면 AI가 앞 대화를 기억하지 못하고, permissionsUnknown이면 권한 설정을 알 수 없는 백업이다.
export interface RestoredBackup { chatId: number; resumable: boolean; permissionsUnknown: boolean }

// 백업을 되돌리기 전에 묻는다. 채팅 목록과 대화 검색이 같은 말을 쓴다.
export const confirmRestore = (): boolean => window.confirm(t("이 백업을 복원할까요? 같은 원본 파일이 있으면 별도 복원 파일을 만듭니다."));

// 되돌린 채팅을 쓰기 전에 알아야 할 것. 없으면 빈 글이다.
export function restoreWarning(result: Omit<RestoredBackup, "chatId">): string {
  return [
    !result.resumable && t("대화 글만 복원했습니다. 예전 백업이라 AI가 앞 대화를 기억하지 못하니 ⋯ 메뉴의 이어하기로 새 채팅에 넘기세요."),
    result.permissionsUnknown && t("예전 백업이라 권한 설정은 들어 있지 않습니다. 읽기 전용으로 쓰던 채팅이면 이어 쓰지 말고 새로 만드세요."),
  ].filter(Boolean).join(" ");
}
