import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  clampImageOffset,
  clampImageZoom,
  DOUBLE_TAP_IMAGE_ZOOM,
  fittedImageSize,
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

  it("실제 표시 이미지 크기(fittedImageSize) 기준으로 각 축의 드래그 경계를 계산해 빈 화면 이탈을 막는다", () => {
    const stage = { width: 400, height: 600 };
    expect(clampImageOffset({ x: 120, y: -90 }, 1, stage)).toEqual({ x: 0, y: 0 });
    // 가로로 긴 1600×400 이미지는 400×600 스테이지에서 400×100으로 표시된다.
    const fitted = fittedImageSize(stage, { width: 1600, height: 400 });
    expect(fitted).toEqual({ width: 400, height: 100 });
    // 3× 확대 시 1200×300이므로 가로만 ±400 이동 가능하고, 세로(300 <= 600)는 0으로 고정돼 밖으로 밀리지 않는다.
    expect(clampImageOffset({ x: 999, y: -999 }, 3, stage, fitted)).toEqual({ x: 400, y: 0 });
    // 4× 확대된 400×200 이미지(1600×800)는 가로 ±600, 세로 ±100까지 이동 가능하다.
    expect(clampImageOffset({ x: 999, y: -999 }, 4, stage, { width: 400, height: 200 })).toEqual({ x: 600, y: -100 });
  });

  it("기준점 중심 확대와 1× 복귀, 핀치 이동량 합산을 정확히 계산한다", () => {
    const stage = { width: 400, height: 600 };
    const zoomed = zoomImageAroundPoint({ scale: 1, x: 0, y: 0 }, 2, { x: 50, y: -40 }, stage);
    expect(zoomed).toEqual({ scale: 2, x: -50, y: 40 });

    const panned = zoomImageAroundPoint(zoomed, 2, { x: 0, y: 0 }, stage, { x: 20, y: -10 });
    expect(panned).toEqual({ scale: 2, x: -30, y: 30 });

    // 한 손가락(-50)을 고정하고 다른 손가락(+50 → +150)만 움직이는 비대칭 핀치:
    // 이전 중점(0) 기준으로 2× 확대 + 중점 이동(+50) 시 고정 손가락(-50)은 그대로 -50에 유지된다.
    const asymmetric = zoomImageAroundPoint({ scale: 1, x: 0, y: 0 }, 2, { x: 0, y: 0 }, stage, { x: 50, y: 0 });
    expect(asymmetric).toEqual({ scale: 2, x: 50, y: 0 });

    const reset = zoomImageAroundPoint(panned, 0.8, { x: 100, y: 100 }, stage);
    expect(reset).toEqual({ scale: 1, x: 0, y: 0 });
  });

  it("Android WebView는 네이티브 핀치 줌을 허용하되 구식 +- 버튼 오버레이는 숨긴다", () => {
    const java = readFileSync("android/app/src/main/java/com/webagentmanager/android/MainActivity.java", "utf8");
    expect(java).toContain("settings.setSupportZoom(true);");
    expect(java).toContain("settings.setBuiltInZoomControls(true);");
    expect(java).toContain("settings.setDisplayZoomControls(false);");
  });

  it("ImageLightboxHost는 앱 최상위에 마운트되고 dialog-history 및 ResizeObserver와 연동된다", () => {
    const mainSrc = readFileSync("src/client/main.tsx", "utf8");
    const attachSrc = readFileSync("src/client/lib/attachments.tsx", "utf8");
    const lightboxSrc = readFileSync("src/client/components/ImageLightbox.tsx", "utf8");
    expect(mainSrc).toContain("<ImageLightboxHost />");
    expect(attachSrc).toContain("openImageLightbox(");
    expect(lightboxSrc).toContain('useDialogHistory(Boolean(active), closeImageLightbox, "image-lightbox")');
    expect(lightboxSrc).toContain("ResizeObserver");
  });
});
