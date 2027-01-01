import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, expect, it, vi } from "vitest";
import { createChatSearchRouter } from "../src/server/routes/chat-search-routes";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

it("백업은 되돌릴 수 있는 관리자가 청할 때만 찾고, 일반 계정과 손님에게는 주지 않는다 (#405)", async () => {
  const search = vi.fn((_query: string, _options: { backups?: boolean }) => ({}));
  const who: { user: unknown; session: unknown } = { user: null, session: {} };
  const app = express();
  app.use((request: any, _response, next) => { request.authUser = who.user; request.authSession = who.session; next(); });
  app.use("/api", createChatSearchRouter({ search } as never));
  const server = http.createServer(app).listen(0, "127.0.0.1"); await once(server, "listening");
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  const asks = async (user: unknown, session: unknown, query = "&backups=1"): Promise<boolean | undefined> => {
    who.user = user; who.session = session;
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chats/search?q=abc${query}`);
    expect(response.status).toBe(200);
    return search.mock.lastCall![1].backups;
  };
  expect(await asks({ role: "admin" }, {})).toBe(true);
  expect(await asks({ role: "admin" }, {}, "")).toBe(false);
  expect(await asks({ role: "user" }, {})).toBe(false);
  expect(await asks({ role: "admin" }, { temporary: true })).toBe(false);
  expect(await asks({ role: "admin", access_scope: "test_only" }, {})).toBe(false);
});
