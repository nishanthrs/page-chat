// tests/sidebar.test.mjs
// Sidebar chat UI (the PDF host): loads context from the background, shows
// the hint, sends chats carrying the explicit tabId and PDF-derived system
// prompt, renders streamed markdown.

import { describe, it, expect, beforeAll, vi } from "vitest";
import { marked } from "marked";
import createDOMPurify from "dompurify";
import fs from "node:fs";
import path from "node:path";
import { makeBrowser, EXT_DIR, tick } from "./helpers.mjs";

const DOMPurify = createDOMPurify.sanitize ? createDOMPurify : createDOMPurify(window);

const CTX = {
  tabId: 42,
  url: "https://example.test/docs/skating-guide.pdf",
  title: "Skating Guide",
  text: "--- Page 1 ---\nEdge control is everything.\n\n--- Page 2 ---\nCrossovers.",
  numPages: 2,
  truncated: false,
};

let lastPort;
function fakeConnect() {
  const sent = [];
  let onMsg = null;
  lastPort = {
    sent,
    postMessage: (m) => sent.push(m),
    onMessage: { addListener: (f) => (onMsg = f) },
    disconnect: () => {},
    emit: (m) => onMsg(m),
  };
  return lastPort;
}

describe("sidebar", () => {
  let env;

  beforeAll(async () => {
    document.body.innerHTML = "";
    env = makeBrowser();
    env.storageData["openrouter_key"] = "sk-or-test-key-123";
    env.browser.runtime.connect = fakeConnect;
    env.browser.runtime.sendMessage = vi.fn(async (m) =>
      m.type === "pdf:getContext" ? CTX : []
    );
    env.browser.windows = { getCurrent: async () => ({ id: 1 }) };
    env.browser.sidebarAction = { close: vi.fn() };

    const code = fs.readFileSync(path.join(EXT_DIR, "sidebar.js"), "utf8");
    new Function("browser", "marked", "DOMPurify", code)(env.browser, marked, DOMPurify);
    await tick();
  });

  it("requests the PDF context for its window and shows the hint", () => {
    expect(env.browser.runtime.sendMessage).toHaveBeenCalledWith({
      type: "pdf:getContext",
      windowId: 1,
    });
    expect(document.getElementById("hint").textContent)
      .toMatch(/Loaded PDF: 2 page\(s\), \d+ chars of text\./);
    expect(document.getElementById("ctx").textContent).toBe("Skating Guide");
  });

  it("sends chats with explicit tabId and the PDF text in the system prompt", async () => {
    document.getElementById("input").value = "What matters most?";
    document.getElementById("send").click();
    await tick();

    expect(lastPort.sent).toHaveLength(1);
    const msg = lastPort.sent[0];
    expect(msg.tabId).toBe(42);
    expect(msg.page).toEqual({ url: CTX.url, title: "Skating Guide" });

    const sys = msg.messages[0];
    expect(sys.role).toBe("system");
    expect(sys.content).toContain("PDF TITLE: Skating Guide");
    expect(sys.content).toContain("PDF PAGES: 2");
    expect(sys.content).toContain("Edge control is everything.");
    expect(msg.messages.at(-1)).toEqual({
      role: "user",
      content: "What matters most?",
    });
  });

  it("renders streamed markdown answers", async () => {
    lastPort.emit({ type: "delta", text: "Focus on **edge control** (see " });
    lastPort.emit({ type: "delta", text: "page 1)." });
    lastPort.emit({ type: "done" });
    await tick();

    const body = document.querySelector(".msg.bot .body");
    expect(body.innerHTML).toContain("<strong>edge control</strong>");
  });

  it("shows the error and disables send when no PDF context is available", async () => {
    // fresh load with an error response
    document.body.innerHTML = "";
    env.browser.runtime.sendMessage = vi.fn(async () => ({
      error: "No PDF loaded. Open a PDF tab and click the Page Chat toolbar button.",
    }));
    const code = fs.readFileSync(path.join(EXT_DIR, "sidebar.js"), "utf8");
    new Function("browser", "marked", "DOMPurify", code)(env.browser, marked, DOMPurify);
    await tick();

    expect(document.querySelector(".msg.err").textContent).toMatch(/No PDF loaded/);
    expect(document.getElementById("send").disabled).toBe(true);
  });
});
