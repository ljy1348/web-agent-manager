// 훅으로 온 권한 요청의 답을 기다리는 시간(#432). 터미널 화면에 뜬 요청은 CLI가 스스로 끝내지 않아 시간을 두지 않는다.
export const DEFAULT_APPROVAL_WAIT_MINUTES = 60;
export const MIN_APPROVAL_WAIT_MINUTES = 5;
export const MAX_APPROVAL_WAIT_MINUTES = 24 * 60;
export const APPROVAL_WAIT_CHOICES = [10, 30, 60, 3 * 60, 12 * 60, 24 * 60];
