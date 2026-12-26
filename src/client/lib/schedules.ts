import type { Json } from "../types";

export const WEEKDAY_LABELS = ["일", "월", "화", "수", "목", "금", "토"];

// 간격(분)을 "2시간", "1일", "90분"처럼 나누어떨어지는 가장 큰 단위로 적는다.
export function intervalLabel(minutes: number): string {
  if (minutes % 1440 === 0) return `${minutes / 1440}일`;
  return minutes % 60 === 0 ? `${minutes / 60}시간` : `${minutes}분`;
}

// 예약의 실행 시점을 사람이 읽는 문구로 만든다. 1회(#99), 간격, 매주(#161), 매일 순으로 구분한다.
export function scheduleTimingLabel(schedule: Json): string {
  if (schedule.run_date) return `${schedule.run_date} ${schedule.daily_time} 1회`;
  if (schedule.interval_minutes) return `${intervalLabel(Number(schedule.interval_minutes))}마다`;
  if (schedule.weekdays) return `매주 ${String(schedule.weekdays).split(",").map((day) => WEEKDAY_LABELS[Number(day)]).join("·")} ${schedule.daily_time}`;
  return `매일 ${schedule.daily_time}`;
}
