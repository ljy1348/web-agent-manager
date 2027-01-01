import type { Json } from "../types";
import { formatDate, t } from "./i18n";

export const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];

// 요일 번호(일요일이 0)를 고른 언어의 이름으로 바꾼다.
export function weekdayLabel(day: number, style: "short" | "long" = "short"): string {
  // 2023년 1월 1일은 일요일이다.
  return formatDate(Date.UTC(2023, 0, 1 + day), { weekday: style, timeZone: "UTC" });
}

// 간격(분)을 "2시간", "1일", "90분"처럼 나누어떨어지는 가장 큰 단위로 적는다.
export function intervalLabel(minutes: number): string {
  if (minutes % 1440 === 0) return t("{count}일", { count: minutes / 1440 });
  return minutes % 60 === 0 ? t("{count}시간", { count: minutes / 60 }) : t("{count}분", { count: minutes });
}

// 예약의 실행 시점을 사람이 읽는 문구로 만든다. 1회(#99), 간격, 매주(#161), 매일 순으로 구분한다.
export function scheduleTimingLabel(schedule: Json): string {
  if (schedule.run_date) return t("{date} {time} 1회", { date: schedule.run_date, time: schedule.daily_time });
  if (schedule.interval_minutes) return t("{interval}마다", { interval: intervalLabel(Number(schedule.interval_minutes)) });
  if (schedule.weekdays) return t("매주 {days} {time}", { days: String(schedule.weekdays).split(",").map((day) => weekdayLabel(Number(day))).join("·"), time: schedule.daily_time });
  return t("매일 {time}", { time: schedule.daily_time });
}
