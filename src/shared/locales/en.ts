import type { Catalog } from "../i18n";

// 영어 문구. 열쇠는 코드에 적힌 한국어 문장 그대로이고 가나다순으로 둔다(#280).
export default {
  "{count}분째": "{count} min",
  "{count}시간째": { one: "{count} hour", other: "{count} hours" },
  "{count}일째": { one: "{count} day", other: "{count} days" },
  "{month}월 {day}일 {time}": "{month}/{day} {time}",
  "계정 {id}": "Account {id}",
  "네트워크 오류로 업로드에 실패했습니다.": "Upload failed because of a network error.",
  "로그인이 필요합니다": "Sign-in required",
  "방금부터": "Just now",
  "브라우저 언어 따르기": "Use browser language",
  "사용량 상세 정보를 갱신하는 중입니다": "Refreshing usage details",
  "사용량 화면을 해석하지 못했습니다": "Could not read the usage screen",
  "상세 갱신에 실패해 마지막 직접 확인값을 유지합니다": "Could not refresh the details. Showing the last confirmed values.",
  "상세 조회가 제한되어 마지막 직접 확인값을 유지합니다": "Detailed lookups are limited right now. Showing the last confirmed values.",
  "언어": "Language",
  "응답을 받는 중에 연결이 끊겼습니다. 다시 시도해 주세요.": "The connection was lost while receiving the response. Please try again.",
  "이 기기에만 적용됩니다. AI가 답하는 언어는 바뀌지 않습니다.": "Applies to this device only. It does not change the language the AI replies in.",
  "조회 시간이 초과되었습니다": "The lookup timed out",
  "조회 중": "Checking",
  "조회가 잦아 공급자가 잠시 제한했습니다. 마지막 확인값을 유지하고 자동으로 다시 조회합니다": "The provider is limiting lookups for a moment. Showing the last confirmed values and retrying automatically.",
  "조회용 CLI가 종료되었습니다": "The CLI used for the lookup exited",
  "화면 언어": "Display language",
} satisfies Catalog;
