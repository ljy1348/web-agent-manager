import { Router } from "express";
import { writeAudit } from "../core/audit";
import { requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import type { AppDatabase } from "../core/database";
import type { ScreenBenchmarkService } from "../services/screen/screen-benchmark";
import type { ScreenControlService } from "../services/screen/screen-control";
import { MAX_AUDIO_BYTES, type SpeechService } from "../services/screen/speech";
import { SpokenCommands } from "../services/screen/spoken-commands";

// 이 컴퓨터의 화면 조작을 켜고 멈추고 바로 시킨다(#216). 연결된 컴퓨터도 `system` 경로로 같은 요청을 받는다.
export function createScreenControlRouter(database: AppDatabase, screen: ScreenControlService, speech: SpeechService, benchmark: ScreenBenchmarkService): Router {
  const router = Router();
  const fail = (response: import("express").Response, error: unknown): void => { response.status(400).json({ error: error instanceof Error ? error.message : "처리하지 못했습니다." }); };
  router.get("/system/screen-control", requireAdmin, (_request, response) => { response.json(screen.state()); });
  router.put("/system/screen-control", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response) => {
    try {
      const state = screen.save(request.body ?? {});
      writeAudit(database, request.authUser!.id, "screen_control.settings.update", "screen_control_settings", "1", { ...state.settings });
      response.json(state);
    } catch (error) { fail(response, error); }
  });
  router.post("/system/screen-control/start", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response) => {
    screen.start(Number(request.body?.chatId), request.authUser!.id).then((state) => response.json(state)).catch((error: unknown) => fail(response, error));
  });
  router.post("/system/screen-control/stop", requireAdmin, (_request, response) => { screen.stop(); response.json(screen.state()); });
  router.post("/system/screen-control/command", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response) => {
    screen.command(Number(request.body?.chatId), String(request.body?.text ?? "").slice(0, 1_000)).then((result) => response.json({ ...result, state: screen.state() })).catch((error: unknown) => fail(response, error));
  });
  // 하드웨어 입력 드라이버 설치와 제거. 관리자 확인 창은 그 컴퓨터 화면에 뜬다.
  router.post("/system/screen-control/driver", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response) => {
    const install = request.body?.install === true;
    void (async () => {
      // 도우미가 드라이버 파일을 쥐고 있으면 지울 수 없어 먼저 끈다.
      if (!install) screen.save({ ...screen.settings(), driver: false });
      await (install ? screen.driver.install() : screen.driver.remove());
      writeAudit(database, request.authUser!.id, install ? "screen_control.driver.install" : "screen_control.driver.remove", "screen_control_settings", "1", {});
      response.json(screen.state());
    })().catch((error: unknown) => fail(response, error));
  });

  // 지금 말하고 있는 사람. 한 번에 한 명만 말한다.
  let talk: { key: string; spoken: SpokenCommands } | null = null;
  // 음성 입력. 소리는 이 컴퓨터에서 글로 바꾸고 남기지 않는다.
  router.get("/system/screen-speech", requireAdmin, (_request, response) => { response.json(speech.state()); });
  router.post("/system/screen-speech/model", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response) => {
    try { response.json(request.body?.install === true ? speech.install() : speech.remove()); } catch (error) { fail(response, error); }
  });
  router.post("/system/screen-speech/audio", requireAdmin, (request: AuthenticatedRequest, response) => {
    const { speaker, audio } = request.body ?? {}; const chatId = Number(request.body?.chatId);
    if (typeof speaker !== "string" || !/^[\w-]{8,64}$/.test(speaker) || typeof audio !== "string" || audio.length > MAX_AUDIO_BYTES * 1.4) { response.status(400).json({ error: "소리 형식이 올바르지 않습니다." }); return; }
    if (!screen.active(chatId)) { fail(response, new Error("이 채팅의 화면 조작이 꺼져 있습니다.")); return; }
    const key = `${request.authUser!.id}:${chatId}:${speaker}`;
    if (!talk || talk.key !== key) talk = { key, spoken: new SpokenCommands({ execute: (command, options) => screen.command(chatId, command, options), prepare: () => screen.prepare(chatId), stop: () => screen.stop() }) };
    const { spoken } = talk;
    void (async () => {
      if (!audio) await speech.warm();
      else for (const heard of await speech.feed(key, Buffer.from(audio, "base64"))) spoken.push(heard.text, heard.final, heard.pause);
      response.json({ ...spoken.take(), state: screen.state() });
    })().catch((error: unknown) => fail(response, error));
  });

  // 비교 시험. 시험 창은 이 컴퓨터의 기본 브라우저에 열린다.
  router.get("/system/screen-benchmark", requireAdmin, (_request, response) => { response.json(benchmark.state()); });
  router.post("/system/screen-benchmark", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response) => {
    benchmark.start(request.body?.runner, request.body?.model).then((state) => response.json(state)).catch((error: unknown) => fail(response, error));
  });
  router.delete("/system/screen-benchmark/:id", requireAdmin, requireNonTemporarySession, (request, response) => { response.json(benchmark.remove(Number(request.params.id))); });
  return router;
}
