import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, FolderOpen, Minus, Plus, RotateCcw, X } from "lucide-react";
import { useDialogHistory } from "../lib/dialog-history";
import { t } from "../lib/i18n";

export const MIN_IMAGE_ZOOM = 1;
export const MAX_IMAGE_ZOOM = 6;
export const DOUBLE_TAP_IMAGE_ZOOM = 2.5;

export interface ImageZoomState {
  scale: number;
  x: number;
  y: number;
}

export interface StageSize {
  width: number;
  height: number;
}

// 확대 배율을 안전한 최소·최대 범위(1×~6×)로 제한한다.
export function clampImageZoom(scale: number): number {
  if (!Number.isFinite(scale)) return MIN_IMAGE_ZOOM;
  return Math.min(MAX_IMAGE_ZOOM, Math.max(MIN_IMAGE_ZOOM, scale));
}

// 원본 이미지가 max-width/max-height: 100%로 스테이지 안에 맞춰졌을 때의 1× 표시 크기를 계산한다.
export function fittedImageSize(stage: StageSize, natural: StageSize): StageSize {
  if (stage.width <= 0 || stage.height <= 0) return { width: 0, height: 0 };
  if (natural.width <= 0 || natural.height <= 0) return stage;
  const ratio = Math.min(1, stage.width / natural.width, stage.height / natural.height);
  return { width: natural.width * ratio, height: natural.height * ratio };
}

// 확대된 이미지를 드래그할 때 화면 밖 빈 공간으로 사라지지 않도록 실제 표시 이미지 크기 기준으로 이동 범위를 제한한다.
export function clampImageOffset(
  offset: { x: number; y: number },
  scale: number,
  stage: StageSize,
  imageBaseSize: StageSize = stage,
): { x: number; y: number } {
  const safeScale = clampImageZoom(scale);
  if (safeScale <= 1 || stage.width <= 0 || stage.height <= 0) return { x: 0, y: 0 };
  const baseWidth = imageBaseSize.width > 0 ? imageBaseSize.width : stage.width;
  const baseHeight = imageBaseSize.height > 0 ? imageBaseSize.height : stage.height;
  const maxX = Math.max(0, (baseWidth * safeScale - stage.width) / 2);
  const maxY = Math.max(0, (baseHeight * safeScale - stage.height) / 2);
  return {
    x: Math.min(maxX, Math.max(-maxX, offset.x)) || 0,
    y: Math.min(maxY, Math.max(-maxY, offset.y)) || 0,
  };
}

// 핀치·더블탭·휠 기준점(스테이지 중심 대비 상대 좌표)이 흔들리지 않도록 배율과 이동량을 함께 계산한다.
export function zoomImageAroundPoint(
  current: ImageZoomState,
  nextScale: number,
  focalFromCenter: { x: number; y: number },
  stage: StageSize,
  panDelta: { x: number; y: number } = { x: 0, y: 0 },
  imageBaseSize: StageSize = stage,
): ImageZoomState {
  const clampedScale = clampImageZoom(nextScale);
  if (clampedScale <= 1) return { scale: 1, x: 0, y: 0 };
  const ratio = clampedScale / Math.max(MIN_IMAGE_ZOOM, current.scale);
  const rawX = focalFromCenter.x - (focalFromCenter.x - current.x) * ratio + panDelta.x;
  const rawY = focalFromCenter.y - (focalFromCenter.y - current.y) * ratio + panDelta.y;
  const clamped = clampImageOffset({ x: rawX, y: rawY }, clampedScale, stage, imageBaseSize);
  return { scale: clampedScale, x: clamped.x, y: clamped.y };
}

export interface ImageLightboxRequest {
  src: string;
  alt?: string;
  downloadUrl?: string;
  onOpenInFiles?: () => void;
}

type LightboxListener = (request: ImageLightboxRequest | null) => void;
let currentLightboxRequest: ImageLightboxRequest | null = null;
const lightboxListeners = new Set<LightboxListener>();

// 채팅 폴링·가상 스크롤·Markdown 리렌더로 자식 컴포넌트가 재마운트되어도 열린 뷰어가 닫히지 않도록
// 최상위 ImageLightboxHost에 전역으로 뷰어 열기/닫기 요청을 전달한다.
export function openImageLightbox(request: ImageLightboxRequest): void {
  currentLightboxRequest = request;
  for (const listener of lightboxListeners) listener(currentLightboxRequest);
}

export function closeImageLightbox(): void {
  if (!currentLightboxRequest) return;
  currentLightboxRequest = null;
  for (const listener of lightboxListeners) listener(null);
}

// App 최상위에 한 번만 마운트되어 채팅·파일 탭 어디서 연 이미지든 안정적으로 유지하고,
// Android/브라우저 뒤로가기 버튼으로 뷰어가 먼저 닫히도록 dialog history와 연동한다.
export function ImageLightboxHost(): React.ReactElement | null {
  const [active, setActive] = useState<ImageLightboxRequest | null>(currentLightboxRequest);
  useEffect(() => {
    lightboxListeners.add(setActive);
    setActive(currentLightboxRequest);
    return () => { lightboxListeners.delete(setActive); };
  }, []);
  const dismiss = useDialogHistory(Boolean(active), closeImageLightbox, "image-lightbox");
  if (!active) return null;
  return <ImageLightbox
    src={active.src}
    alt={active.alt}
    downloadUrl={active.downloadUrl}
    onOpenInFiles={active.onOpenInFiles ? () => dismiss(active.onOpenInFiles) : undefined}
    onClose={() => dismiss()}
  />;
}

export interface ImageLightboxProps {
  src: string;
  alt?: string;
  downloadUrl?: string;
  onOpenInFiles?: () => void;
  onClose: () => void;
}

// 모바일 핀치 줌·더블탭 확대·드래그 이동과 데스크톱 휠·버튼 줌을 지원하는 전체화면 이미지 뷰어.
export function ImageLightbox({ src, alt, downloadUrl, onOpenInFiles, onClose }: ImageLightboxProps): React.ReactElement | null {
  const [view, setView] = useState<ImageZoomState>({ scale: 1, x: 0, y: 0 });
  const [interacting, setInteracting] = useState(false);
  const viewRef = useRef<ImageZoomState>(view);
  viewRef.current = view;

  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{ distance: number; midX: number; midY: number } | null>(null);
  const pinchUsedRef = useRef(false);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; lastX: number; lastY: number; moved: boolean; startedOnBackdrop: boolean } | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const lastTouchEndRef = useRef(0);

  useEffect(() => {
    setView({ scale: 1, x: 0, y: 0 });
    pointersRef.current.clear();
    pinchRef.current = null;
    dragRef.current = null;
  }, [src]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        onClose();
      } else if (event.key === "+" || event.key === "=") {
        stepZoom(1.35);
      } else if (event.key === "-") {
        stepZoom(1 / 1.35);
      } else if (event.key === "0") {
        setView({ scale: 1, x: 0, y: 0 });
      }
    };
    // capture 단계에서 Escape를 먼저 소비해 파일 탭 전체화면 미리보기 등 하위 리스너가 함께 닫히지 않게 한다.
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [onClose]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const handleWheel = (event: WheelEvent): void => {
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.2 : 1 / 1.2;
      stepZoom(factor, focalFromClient(event.clientX, event.clientY));
    };
    const reclamp = (): void => {
      const size = stageSize();
      const base = currentImageBaseSize(size);
      setView((current) => {
        const clamped = clampImageOffset({ x: current.x, y: current.y }, current.scale, size, base);
        return clamped.x === current.x && clamped.y === current.y ? current : { ...current, x: clamped.x, y: clamped.y };
      });
    };
    stage.addEventListener("wheel", handleWheel, { passive: false });
    window.addEventListener("resize", reclamp);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(reclamp) : null;
    observer?.observe(stage);
    return () => {
      stage.removeEventListener("wheel", handleWheel);
      window.removeEventListener("resize", reclamp);
      observer?.disconnect();
    };
  }, []);

  function stageSize(): StageSize {
    const rect = stageRef.current?.getBoundingClientRect();
    return { width: rect?.width ?? window.innerWidth, height: rect?.height ?? window.innerHeight };
  }

  function currentImageBaseSize(stage: StageSize): StageSize {
    const img = imgRef.current;
    if (!img) return stage;
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      return fittedImageSize(stage, { width: img.naturalWidth, height: img.naturalHeight });
    }
    if (img.offsetWidth > 0 && img.offsetHeight > 0) {
      return { width: img.offsetWidth, height: img.offsetHeight };
    }
    return stage;
  }

  function focalFromClient(clientX: number, clientY: number): { x: number; y: number } {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: clientX - rect.left - rect.width / 2,
      y: clientY - rect.top - rect.height / 2,
    };
  }

  function stepZoom(multiplier: number, focal: { x: number; y: number } = { x: 0, y: 0 }): void {
    const size = stageSize();
    const base = currentImageBaseSize(size);
    setView((current) => zoomImageAroundPoint(current, current.scale * multiplier, focal, size, { x: 0, y: 0 }, base));
  }

  function toggleDoubleTapZoom(clientX: number, clientY: number): void {
    const current = viewRef.current;
    if (current.scale > 1.1) {
      setView({ scale: 1, x: 0, y: 0 });
    } else {
      const size = stageSize();
      const base = currentImageBaseSize(size);
      setView(zoomImageAroundPoint(current, DOUBLE_TAP_IMAGE_ZOOM, focalFromClient(clientX, clientY), size, { x: 0, y: 0 }, base));
    }
  }

  function onPointerDown(event: React.PointerEvent<HTMLDivElement>): void {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const startedOnBackdrop = event.target === stageRef.current;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 합성 이벤트 환경에서는 pointer capture를 생략한다.
    }
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    setInteracting(true);
    if (pointersRef.current.size === 1) {
      pinchUsedRef.current = false;
      pinchRef.current = null;
      dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, lastX: event.clientX, lastY: event.clientY, moved: false, startedOnBackdrop };
    } else if (pointersRef.current.size === 2) {
      const [first, second] = Array.from(pointersRef.current.values());
      pinchUsedRef.current = true;
      lastTapRef.current = null;
      dragRef.current = null;
      pinchRef.current = {
        distance: Math.hypot(second.x - first.x, second.y - first.y),
        midX: (first.x + second.x) / 2,
        midY: (first.y + second.y) / 2,
      };
    }
  }

  function onPointerMove(event: React.PointerEvent<HTMLDivElement>): void {
    if (!pointersRef.current.has(event.pointerId)) return;
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointersRef.current.size >= 2 && pinchRef.current) {
      const [first, second] = Array.from(pointersRef.current.values());
      const distance = Math.hypot(second.x - first.x, second.y - first.y);
      const midX = (first.x + second.x) / 2;
      const midY = (first.y + second.y) / 2;
      if (pinchRef.current.distance > 0 && distance > 0) {
        const factor = distance / pinchRef.current.distance;
        const panDelta = { x: midX - pinchRef.current.midX, y: midY - pinchRef.current.midY };
        // 이전 두 손가락 중점을 기준으로 확대하고 중점 이동량(panDelta)을 더해야 비대칭 핀치에서도 터치 지점이 미끄러지지 않는다.
        const focal = focalFromClient(pinchRef.current.midX, pinchRef.current.midY);
        const size = stageSize();
        const base = currentImageBaseSize(size);
        setView((current) => zoomImageAroundPoint(current, current.scale * factor, focal, size, panDelta, base));
        pinchRef.current = { distance, midX, midY };
      }
      return;
    }

    if (pointersRef.current.size === 1 && dragRef.current?.pointerId === event.pointerId) {
      const dx = event.clientX - dragRef.current.lastX;
      const dy = event.clientY - dragRef.current.lastY;
      if (Math.hypot(event.clientX - dragRef.current.startX, event.clientY - dragRef.current.startY) > 6) {
        dragRef.current.moved = true;
      }
      dragRef.current.lastX = event.clientX;
      dragRef.current.lastY = event.clientY;
      if (viewRef.current.scale > 1) {
        const size = stageSize();
        const base = currentImageBaseSize(size);
        setView((current) => {
          const clamped = clampImageOffset({ x: current.x + dx, y: current.y + dy }, current.scale, size, base);
          return { ...current, x: clamped.x, y: clamped.y };
        });
      }
    }
  }

  function finishPointer(event: React.PointerEvent<HTMLDivElement>, cancelled: boolean): void {
    const drag = dragRef.current;
    pointersRef.current.delete(event.pointerId);

    if (pointersRef.current.size === 1) {
      pinchRef.current = null;
      const [[remainingId, point]] = Array.from(pointersRef.current.entries());
      dragRef.current = { pointerId: remainingId, startX: point.x, startY: point.y, lastX: point.x, lastY: point.y, moved: true, startedOnBackdrop: false };
      return;
    }

    if (pointersRef.current.size === 0) {
      setInteracting(false);
      pinchRef.current = null;
      dragRef.current = null;
      const wasPinch = pinchUsedRef.current;
      pinchUsedRef.current = false;
      if (event.pointerType === "touch") lastTouchEndRef.current = Date.now();
      if (cancelled || wasPinch || !drag || drag.moved) return;

      if (drag.startedOnBackdrop && viewRef.current.scale <= 1.01) {
        onClose();
        return;
      }

      if (event.pointerType === "touch") {
        const now = Date.now();
        const previous = lastTapRef.current;
        if (previous && now - previous.time < 300 && Math.hypot(event.clientX - previous.x, event.clientY - previous.y) < 40) {
          lastTapRef.current = null;
          toggleDoubleTapZoom(event.clientX, event.clientY);
        } else {
          lastTapRef.current = { time: now, x: event.clientX, y: event.clientY };
        }
      }
    }
  }

  function onDoubleClick(event: React.MouseEvent<HTMLDivElement>): void {
    // 터치 더블탭이 합성 dblclick을 중복 발생시켜 1×로 되돌리는 현상을 막는다.
    if (Date.now() - lastTouchEndRef.current < 500) return;
    toggleDoubleTapZoom(event.clientX, event.clientY);
  }

  if (typeof document === "undefined") return null;

  const zoomPercent = Math.round(view.scale * 100);
  const content = <div className="image-lightbox" role="dialog" aria-modal="true" aria-label={alt || t("이미지 미리보기")}>
    <div className="image-lightbox-bar">
      <span className="image-lightbox-title" title={alt || ""}>{alt || t("이미지")}</span>
      <div className="image-lightbox-actions">
        <button type="button" onClick={() => stepZoom(1 / 1.35)} disabled={view.scale <= MIN_IMAGE_ZOOM} aria-label={t("축소")} title={t("축소")}><Minus size={16} aria-hidden="true" /></button>
        <button type="button" className="image-lightbox-zoom-label" onClick={() => setView({ scale: 1, x: 0, y: 0 })} aria-label={t("원래 크기")} title={t("원래 크기")}>{zoomPercent}%</button>
        <button type="button" onClick={() => stepZoom(1.35)} disabled={view.scale >= MAX_IMAGE_ZOOM} aria-label={t("확대")} title={t("확대")}><Plus size={16} aria-hidden="true" /></button>
        {view.scale > 1 && <button type="button" onClick={() => setView({ scale: 1, x: 0, y: 0 })} aria-label={t("확대 초기화")} title={t("확대 초기화")}><RotateCcw size={15} aria-hidden="true" /></button>}
        {onOpenInFiles && <button type="button" onClick={onOpenInFiles} aria-label={t("파일 탭에서 열기")} title={t("파일 탭에서 열기")}><FolderOpen size={16} aria-hidden="true" /></button>}
        {downloadUrl && <a href={downloadUrl} download aria-label={t("이미지 다운로드")} title={t("이미지 다운로드")}><Download size={16} aria-hidden="true" /></a>}
        <button type="button" onClick={onClose} aria-label={t("닫기")} title={t("닫기")}><X size={18} aria-hidden="true" /></button>
      </div>
    </div>
    <div
      ref={stageRef}
      className={`image-lightbox-stage${view.scale > 1 ? " is-zoomed" : ""}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => finishPointer(event, false)}
      onPointerCancel={(event) => finishPointer(event, true)}
      onDoubleClick={onDoubleClick}
    >
      <img
        ref={imgRef}
        src={src}
        alt={alt || ""}
        draggable={false}
        onLoad={() => {
          const size = stageSize();
          const base = currentImageBaseSize(size);
          setView((current) => {
            const clamped = clampImageOffset({ x: current.x, y: current.y }, current.scale, size, base);
            return clamped.x === current.x && clamped.y === current.y ? current : { ...current, x: clamped.x, y: clamped.y };
          });
        }}
        className={`image-lightbox-img${interacting ? " is-interacting" : ""}`}
        style={{ transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})` }}
      />
    </div>
    <div className="image-lightbox-hint" aria-hidden="true">{t("두 손가락으로 확대·축소 또는 두 번 탭")}</div>
  </div>;

  return createPortal(content, document.body);
}
