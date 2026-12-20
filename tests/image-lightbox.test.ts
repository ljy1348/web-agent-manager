import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  clampImageOffset,
  clampImageZoom,
  DOUBLE_TAP_IMAGE_ZOOM,
  MAX_IMAGE_ZOOM,
  MIN_IMAGE_ZOOM,
  zoomImageAroundPoint,
} from "../src/client/components/ImageLightbox";

describe("모바일 이미지 확대·축소 뷰어(ImageLightbox)", () => {
  it("확대 배율을 1×~6× 범위로 제한한다", () => {
    expect(clampImageZoom(0.2)).toBe(MIN_IMAGE_ZOOM);
    expect(clampImageZoom(12)).toBe(MAX_IMAGE_ZOOM);
    expect(clampImageZoom(Number.NaN)).toBe(MIN_IMAGE_ZOOM);
    expect(clampImageZoom(DOUBLE_TAP_IMAGE_ZOOM)).toBe(DOUBLE_TAP_IMAGE_ZOOM);
  });

  it("1×에서는 이동량을 원점으로 초기화하고 확대 상태에서는 스테이지 경계 안으로 제한한다", () => {
    const stage = { width: 400, height: 600 };
    expect(clampImageOffset({ x: 120, y: -90 }, 1, stage)).toEqual({ x: 0, y: 0 });
    expect(clampImageOffset({ x: 999, y: -999 }, 3, stage)).toEqual({ x: 400, y: -600 });
    expect(clampImageOffset({ x: 150, y: -200 }, 3, stage)).toEqual({ x: 150, y: -200 });
  });

  it("기준점 중심 확대와 1× 복귀, 핀치 이동량 합산을 정확히 계산한다", () => {
    const stage = { width: 400, height: 600 };
    const zoomed = zoomImageAroundPoint({ scale: 1, x: 0, y: 0 }, 2, { x: 50, y: -40 }, stage);
    expect(zoomed).toEqual({ scale: 2, x: -50, y: 40 });

    const panned = zoomImageAroundPoint(zoomed, 2, { x: 0, y: 0 }, stage, { x: 20, y: -10 });
    expect(panned).toEqual({ scale: 2, x: -30, y: 30 });

    const reset = zoomImageAroundPoint(panned, 0.8, { x: 100, y: 100 }, stage);
    expect(reset).toEqual({ scale: 1, x: 0, y: 0 });
  });

  it("Android WebView는 네이티브 핀치 줌을 허용하되 구식 +- 버튼 오버레이는 숨긴다", () => {
    const java = readFileSync("android/app/src/main/java/com/webagentmanager/android/MainActivity.java", "utf8");
    expect(java).toContain("settings.setSupportZoom(true);");
    expect(java).toContain("settings.setBuiltInZoomControls(true);");
    expect(java).toContain("settings.setDisplayZoomControls(false);");
  });
});
