import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { launchBrowser } from "../src/server/services/browser-launch";
import { findBrowserExecutable } from "../src/server/services/browser-rules";

const executable = findBrowserExecutable();
const hasScreen = process.platform !== "linux" || (process.env.PATH ?? "").split(":").some((folder) => fs.existsSync(path.join(folder, "Xvfb")));

describe.skipIf(!executable)("브라우저 켜기 (#318)", () => {
  let root = ""; let server: http.Server; let url = "";
  const env = Object.fromEntries(["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "SYSTEMROOT", "WINDIR"].flatMap((name) => process.env[name] ? [[name, process.env[name]!]] : []));
  const launch = (name: string, more = {}) => { const profile = path.join(root, name); fs.mkdirSync(profile, { recursive: true }); return launchBrowser({ executablePath: executable!, profile, env, onDownload: () => undefined, ...more }); };
  const marks = () => ({ webdriver: navigator.webdriver, headless: navigator.userAgent.includes("Headless") });

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-launch-"));
    server = http.createServer((request, response) => {
      if (request.url === "/file") { response.setHeader("content-disposition", "attachment; filename=a.txt"); response.end("받으면 안 됨"); return; }
      response.setHeader("content-type", "text/html"); response.end("<a href=/file>file</a>");
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => { server.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

  it.skipIf(!hasScreen)("평소 쓰는 크롬과 같은 모습으로 켜고, 내려받기는 막는다", async () => {
    const onDownload = vi.fn(); const browser = await launch("plain", { onDownload });
    try {
      const page = browser.context.pages()[0]; await page.goto(url);
      expect(browser.limited).toBe(false);
      expect(await page.evaluate(marks)).toEqual({ webdriver: false, headless: false });
      await page.click("a"); await vi.waitFor(() => expect(onDownload).toHaveBeenCalled(), { timeout: 5_000 });
    } finally { await browser.close(); }
    expect(fs.existsSync(path.join(root, "plain", "wam-browser.json"))).toBe(false);
  }, 60_000);

  it.skipIf(!hasScreen)("서버가 갑자기 꺼져 남은 크롬은 닫고 같은 프로필을 다시 연다", async () => {
    const first = await launch("left"); const closed = vi.fn(); first.context.on("close", closed);
    const second = await launch("left");
    try {
      await vi.waitFor(() => expect(closed).toHaveBeenCalled(), { timeout: 5_000 });
      await second.context.pages()[0].goto(url);
    } finally { await second.close(); await first.close(); }
  }, 60_000);

  it.runIf(process.platform === "linux")("가상 화면이 없으면 화면 없는 방식으로 켜고 그렇다고 알린다", async () => {
    const browser = await launch("limited", { findProgram: () => null });
    try { expect(browser.limited).toBe(true); await browser.context.pages()[0].goto(url); } finally { await browser.close(); }
  }, 60_000);

  it.skipIf(!hasScreen)("기록한 포트를 다른 프로젝트의 크롬이 쓰고 있으면 닫지 않는다", async () => {
    const other = await launch("other"); const closed = vi.fn(); other.context.on("close", closed);
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(root, "other", "wam-browser.json"), "utf8"));
      fs.mkdirSync(path.join(root, "mine"));
      fs.writeFileSync(path.join(root, "mine", "wam-browser.json"), JSON.stringify({ ...saved, url: `${saved.url}-old` }));
      const mine = await launch("mine"); await mine.close();
      await other.context.pages()[0].goto(url);
      expect(closed).not.toHaveBeenCalled();
    } finally { await other.close(); }
  }, 60_000);

  it("켜지자마자 꺼지면 이유를 알리고 오래 기다리지 않는다", async () => {
    const started = Date.now();
    await expect(launch("broken", { executablePath: process.execPath })).rejects.toThrow(/./);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);
});
