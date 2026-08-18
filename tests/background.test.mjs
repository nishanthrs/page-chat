// tests/background.test.mjs
// Covers requirements 2, 3, 4:
//   2. LLM request contains extracted page text, session_id, API key, model, stream
//   3. session data is written to SQLite when the tab closes
//   4. saved sessions are returned by the history queries (list + detail)

import "fake-indexeddb/auto";
import { describe, it, expect, beforeAll, vi } from "vitest";
import initSqlJs from "sql.js";
import {
  makeBrowser,
  loadBackground,
  makeSseFetch,
  makePort,
} from "./helpers.mjs";

const SYSTEM_PROMPT =
  "You are a helpful assistant...\nPAGE TEXT:\nThe quick brown fox jumped over the lazy dog on http://localhost/testpage";

function chatMsg(question, extra = {}) {
  return {
    type: "chat",
    apiKey: "sk-or-test-key-123",
    page: { url: "http://localhost/testpage", title: "Test Page", ...extra },
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: question },
    ],
  };
}

describe("background", () => {
  let env, captured;

  beforeAll(() => {
    env = makeBrowser();
    captured = [];
    loadBackground({
      browser: env.browser,
      initSqlJs,
      fetch: makeSseFetch(["Hello", " **world**"], captured),
    });
  });

  it("streams deltas back over the port and reports done", async () => {
    const { port, received, send } = makePort(1);
    env.listeners.connect.forEach((f) => f(port));
    await send(chatMsg("What animal is mentioned?"));

    const deltas = received.filter((m) => m.type === "delta").map((m) => m.text);
    expect(deltas).toEqual(["Hello", " **world**"]);
    expect(received.at(-1)).toEqual({ type: "done" });
  });

  it("sends the correct payload: model, stream, session_id, api key, page context", () => {
    expect(captured).toHaveLength(1);
    const { url, opts, body } = captured[0];

    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(opts.headers["Authorization"]).toBe("Bearer sk-or-test-key-123");
    expect(opts.headers["Content-Type"]).toBe("application/json");

    expect(body.model).toBe("deepseek/deepseek-v4-flash-0731");
    expect(body.stream).toBe(true);

    // session_id: present, uuid-shaped, within OpenRouter's 256-char limit
    expect(body.session_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(body.session_id.length).toBeLessThanOrEqual(256);

    // page context rides in the system message, question is the last message
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[0].content).toContain("The quick brown fox");
    expect(body.messages.at(-1)).toEqual({
      role: "user",
      content: "What animal is mentioned?",
    });
  });

  it("keeps the same session_id for the same tab, a different one for another tab", async () => {
    // second request, same tab
    const a = makePort(1);
    env.listeners.connect.forEach((f) => f(a.port));
    await a.send(chatMsg("Follow-up?"));

    // request from a different tab
    const b = makePort(2);
    env.listeners.connect.forEach((f) => f(b.port));
    await b.send(chatMsg("Other tab question"));

    const [first, second, third] = captured.map((c) => c.body.session_id);
    expect(second).toBe(first); // sticky within tab 1, across requests
    expect(third).not.toBe(first); // tab 2 gets its own session
  });

  it("flushes the session to SQLite on tab close and lists it in history", async () => {
    // close tab 1 (2 exchanges) and tab 2 (1 exchange)
    for (const f of env.listeners.tabsRemoved) await f(1);
    for (const f of env.listeners.tabsRemoved) await f(2);

    const list = await env.listeners.message[0]({ type: "history:list" });
    expect(list).toHaveLength(2);

    // Both closes can land in the same millisecond, making DESC order a tie;
    // identify sessions by content instead of position.
    const older = list.find((s) => s.msg_count === 4); // tab 1: 2 exchanges
    const recent = list.find((s) => s.msg_count === 2); // tab 2: 1 exchange
    expect(older).toBeDefined();
    expect(recent).toBeDefined();
    expect(older.page_count).toBe(1);
    expect(older.first_title).toBe("Test Page");
    expect(typeof older.created_at).toBe("number");
    expect(typeof older.last_active).toBe("number");
  });

  it("returns full session detail: pages visited with conversation + metadata", async () => {
    const list = await env.listeners.message[0]({ type: "history:list" });
    const older = list.find((s) => s.msg_count === 4);
    const { pages } = await env.listeners.message[0]({
      type: "history:get",
      sessionId: older.id,
    });

    expect(pages).toHaveLength(1);
    const [p] = pages;
    expect(p.url).toBe("http://localhost/testpage");
    expect(p.title).toBe("Test Page");
    expect(typeof p.visitedAt).toBe("number");

    expect(p.messages.map((m) => m.role)).toEqual([
      "user", "assistant", "user", "assistant",
    ]);
    expect(p.messages[0].content).toBe("What animal is mentioned?");
    expect(p.messages[1].content).toBe("Hello **world**"); // accumulated stream
    expect(p.messages[2].content).toBe("Follow-up?");
  });

  it("does not save sessions with no conversation", async () => {
    // a tab that opened a session (via connect) but never completed a chat
    const { port } = makePort(7);
    env.listeners.connect.forEach((f) => f(port));
    for (const f of env.listeners.tabsRemoved) await f(7);

    const list = await env.listeners.message[0]({ type: "history:list" });
    expect(list).toHaveLength(2); // unchanged
  });

  it("persists across a background restart (DB image survives in IndexedDB)", async () => {
    // simulate browser restart: fresh background instance, same indexedDB
    const env2 = makeBrowser();
    loadBackground({
      browser: env2.browser,
      initSqlJs,
      fetch: makeSseFetch([], []),
    });

    const list = await env2.listeners.message[0]({ type: "history:list" });
    expect(list).toHaveLength(2);
    expect(list.some((s) => s.msg_count === 4)).toBe(true);
  });

  it("notifies the tab's content script when its url changes", async () => {
    env.browser.tabs.sendMessage = vi.fn(async () => {});
    for (const f of env.listeners.tabsUpdated) f(3, { url: "https://x.test/next" });
    expect(env.browser.tabs.sendMessage).toHaveBeenCalledWith(3, {
      type: "page:navigated",
      url: "https://x.test/next",
    });

    // non-url updates (favicon, status) must not notify
    env.browser.tabs.sendMessage.mockClear();
    for (const f of env.listeners.tabsUpdated) f(3, { status: "complete" });
    expect(env.browser.tabs.sendMessage).not.toHaveBeenCalled();
  });
});
