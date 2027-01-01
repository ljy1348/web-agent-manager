import { describe, expect, it } from "vitest";
import { Glide } from "../src/client/features/browser/glide";

describe("튕기면 미끄러지기", () => {
  const swipe = (glide: Glide, speed: number, until = 100): void => { for (let at = 0; at <= until; at += 10) glide.move(0, speed * 10, at); };
  it("튕긴 속도로 시작해 서서히 멈춘다", () => {
    const glide = new Glide(); swipe(glide, 2); expect(glide.release(105)).toBe(true);
    const steps: number[] = []; for (let at = 121; at < 5_000; at += 16) { const move = glide.step(at); if (!move) break; expect(move.dx).toBe(0); steps.push(move.dy); }
    expect(steps[0]).toBeGreaterThan(20); for (let at = 2; at < steps.length; at += 1) expect(steps[at]).toBeLessThan(steps[at - 1]);
    // 속도 2px/ms에 325ms를 곱한 만큼 간다.
    const total = steps.reduce((sum, step) => sum + step, 0); expect(total).toBeGreaterThan(600); expect(total).toBeLessThan(655);
    expect(glide.step(9_000)).toBeNull();
  });
  it("화면이 바빠 움직임이 하나로 묶여 와도 튕긴 것을 알아본다", () => {
    const once = new Glide(); once.press(0); once.move(0, 160, 80); expect(once.release(85)).toBe(true); expect(once.step(101)!.dy).toBeGreaterThan(20);
    // 끌던 중에 120ms 동안 막혔다가 하나로 묶여 왔다.
    const late = new Glide(); late.press(0); late.move(0, 20, 10); late.move(0, 20, 20); late.move(0, 200, 140); expect(late.release(145)).toBe(true);
    // 오래 대고 있다가 조금 움직인 것과, 움직인 뒤 멈춘 것은 튕긴 것이 아니다.
    const held = new Glide(); held.press(0); held.move(0, 40, 900); expect(held.release(905)).toBe(false); const rest = new Glide(); rest.press(0); rest.move(0, 160, 80); expect(rest.release(300)).toBe(false);
  });
  it("멈췄다가 떼거나 천천히 움직였으면 미끄러지지 않고, 누르면 바로 선다", () => {
    const held = new Glide(); swipe(held, 2); expect(held.release(300)).toBe(false);
    const slow = new Glide(); swipe(slow, 0.1); expect(slow.release(105)).toBe(false);
    const pressed = new Glide(); swipe(pressed, 2); pressed.release(105); pressed.stop(); expect(pressed.step(130)).toBeNull();
  });
});
