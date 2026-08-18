// tests/pdf.test.mjs
// PDF support, end to end at the unit level:
//   - .pdf URL detection routes to the sidebar path (no injection attempt)
//   - PDF bytes are fetched from the tab's URL
//   - REAL pdf.js parses a REAL PDF (generated with pdf-lib) into text
//   - the parsed context is served to the sidebar via pdf:getContext
//   - sidebar chats carry an explicit tabId, record correctly, and flush to
//     SQLite with the PDF's url/title on tab close

import "fake-indexeddb/auto";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import initSqlJs from "sql.js";
import { PDFDocument, StandardFonts } from "pdf-lib";
import * as pdfjsRaw from "pdfjs-dist/legacy/build/pdf.js";
import {
  makeBrowser,
  loadBackground,
  makeSseFetch,
  makePort,
} from "./helpers.mjs";

const pdfjsLib = pdfjsRaw.getDocument ? pdfjsRaw : pdfjsRaw.default;

const PDF_URL = "https://example.test/docs/skating-guide.pdf";
const PDF_TAB = { id: 42, url: PDF_URL, title: "Skating Guide" };
const MARKER = "Edge control is the foundation of figure skating";

async function makeFixturePdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage();
  p1.drawText(MARKER + ".", { x: 50, y: 700, size: 14, font });
  p1.drawText("Practice inside edges daily.", { x: 50, y: 660, size: 12, font });
  const p2 = doc.addPage();
  p2.drawText("Page two covers crossovers.", { x: 50, y: 700, size: 12, font });
  return (await doc.save()).buffer;
}

describe("pdf support", () => {
  let env, pdfBytes, fetchLog, sseCaptured;

  beforeAll(async () => {
    pdfBytes = await makeFixturePdf();
    env = makeBrowser();
    fetchLog = [];
    sseCaptured = [];

    // extras the pdf path needs on the browser mock
    env.browser.sidebarAction = { open: vi.fn(), close: vi.fn() };
    env.browser.windows = { getCurrent: async () => ({ id: 1 }) };
    env.browser.tabs.query = vi.fn(async ({ windowId }) =>
      windowId === 1 ? [PDF_TAB] : []
    );
    env.browser.tabs.executeScript = vi.fn(async () => {});

    // fetch: PDF bytes for the doc URL, SSE stream for OpenRouter, and inert
    // empty bytes for anything else (so stray extraction jobs from the URL-
    // detection test fail cleanly in pdf.js instead of falling through to
    // jsdom's real-network XHR).
    const sse = makeSseFetch(["Edges matter."], sseCaptured);
    const fetch = async (url, opts) => {
      if (url === PDF_URL) {
        fetchLog.push(url);
        return { ok: true, arrayBuffer: async () => pdfBytes };
      }
      if (String(url).includes("openrouter.ai")) return sse(url, opts);
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
    };

    loadBackground({ browser: env.browser, initSqlJs, fetch, pdfjsLib });

    // The URL-detection test clicks a file:// URL, which routes straight to
    // XHR; give it an inert stub so jsdom doesn't touch the real filesystem.
    class InertXHR {
      open() {}
      send() {
        this.status = 0;
        this.response = new ArrayBuffer(8);
        queueMicrotask(() => this.onload());
      }
    }
    vi.stubGlobal("XMLHttpRequest", InertXHR);
  });

  afterAll(() => vi.unstubAllGlobals());

  it("routes .pdf tabs to the sidebar instead of injecting", async () => {
    for (const f of env.listeners.click) f(PDF_TAB);
    expect(env.browser.sidebarAction.open).toHaveBeenCalledTimes(1);
    expect(env.browser.tabs.executeScript).not.toHaveBeenCalled();
  });

  it("still injects the panel for non-PDF tabs", async () => {
    for (const f of env.listeners.click) f({ id: 7, url: "https://example.test/page.html" });
    await new Promise((r) => setTimeout(r, 0));
    expect(env.browser.tabs.executeScript).toHaveBeenCalledTimes(3); // 3 files
    expect(env.browser.sidebarAction.open).toHaveBeenCalledTimes(1); // unchanged
  });

  it("fetches the PDF bytes from the tab URL and parses real text out of them", async () => {
    const ctx = await env.listeners.message[0]({
      type: "pdf:getContext",
      windowId: 1,
    });

    expect(fetchLog).toEqual([PDF_URL]);
    expect(ctx.error).toBeUndefined();
    expect(ctx.tabId).toBe(42);
    expect(ctx.url).toBe(PDF_URL);
    expect(ctx.title).toBe("Skating Guide");
    expect(ctx.numPages).toBe(2);
    expect(ctx.truncated).toBe(false);

    // real extracted text, with page markers
    expect(ctx.text).toContain(MARKER);
    expect(ctx.text).toContain("Practice inside edges daily.");
    expect(ctx.text).toContain("--- Page 1 ---");
    expect(ctx.text).toContain("--- Page 2 ---");
    expect(ctx.text).toContain("Page two covers crossovers.");
  });

  it("returns a helpful error when no PDF job exists for the window", async () => {
    env.browser.tabs.query.mockResolvedValueOnce([{ id: 99, url: "https://x.test/a.html" }]);
    const res = await env.listeners.message[0]({ type: "pdf:getContext", windowId: 1 });
    expect(res.error).toMatch(/No PDF loaded/);
  });

  it("accepts sidebar chats with an explicit tabId (no sender.tab)", async () => {
    const { port, received, send } = makePort(undefined);
    delete port.sender.tab; // extension pages have no tab in sender
    env.listeners.connect.forEach((f) => f(port));

    await send({
      type: "chat",
      apiKey: "sk-or-test",
      tabId: 42,
      page: { url: PDF_URL, title: "Skating Guide" },
      messages: [
        { role: "system", content: "PDF TEXT: ..." },
        { role: "user", content: "What is the foundation of skating?" },
      ],
    });

    expect(received.at(-1)).toEqual({ type: "done" });
    expect(sseCaptured).toHaveLength(1);
    expect(sseCaptured[0].body.session_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("flushes the sidebar session to SQLite under the PDF's url/title on tab close", async () => {
    for (const f of env.listeners.tabsRemoved) await f(42);

    const list = await env.listeners.message[0]({ type: "history:list" });
    expect(list).toHaveLength(1);
    expect(list[0].first_title).toBe("Skating Guide");
    expect(list[0].msg_count).toBe(2);

    const { pages } = await env.listeners.message[0]({
      type: "history:get", sessionId: list[0].id,
    });
    expect(pages[0].url).toBe(PDF_URL);
    expect(pages[0].messages[0].content).toBe("What is the foundation of skating?");
    expect(pages[0].messages[1].content).toBe("Edges matter.");
  });

  it("detects .pdf urls robustly", async () => {
    // exercised through the click router: pdf-ish urls must not inject
    env.browser.tabs.executeScript.mockClear();
    env.browser.sidebarAction.open.mockClear();

    for (const url of [
      "https://x.test/a.PDF",
      "https://x.test/a.pdf?dl=1",
      "https://x.test/a.pdf#page=3",
      "file:///home/nishanth/papers/attention.pdf",
    ]) {
      for (const f of env.listeners.click) f({ id: 50, url });
    }
    expect(env.browser.sidebarAction.open).toHaveBeenCalledTimes(4);
    expect(env.browser.tabs.executeScript).not.toHaveBeenCalled();

    // and non-pdf lookalikes must inject
    for (const f of env.listeners.click) f({ id: 51, url: "https://x.test/pdf-tools.html" });
    await new Promise((r) => setTimeout(r, 0));
    expect(env.browser.tabs.executeScript).toHaveBeenCalled();
  });
});

describe("local file:// pdf support", () => {
  const FILE_URL = "file:///home/nishanth/papers/skating%20notes.pdf";
  const FILE_TAB = { id: 60, url: FILE_URL, title: "" }; // no tab title: exercise fallback
  let env, pdfBytes, fetchCalls, xhrUrls;

  beforeAll(async () => {
    pdfBytes = await makeFixturePdf();
    env = makeBrowser();
    fetchCalls = [];
    xhrUrls = [];

    env.browser.sidebarAction = { open: vi.fn(), close: vi.fn() };
    env.browser.tabs.query = vi.fn(async () => [FILE_TAB]);

    // fetch behaves like Firefox: file: scheme is rejected outright
    const fetch = async (url) => {
      fetchCalls.push(url);
      throw new TypeError("NetworkError: file scheme not supported by fetch");
    };

    // XHR serves the real fixture bytes with file:// semantics (status 0)
    class FakeXHR {
      open(_method, url) { this.url = url; }
      send() {
        xhrUrls.push(this.url);
        this.status = 0; // file:// success reports status 0, not 200
        this.response = pdfBytes;
        queueMicrotask(() => this.onload());
      }
    }
    vi.stubGlobal("XMLHttpRequest", FakeXHR);

    loadBackground({ browser: env.browser, initSqlJs, fetch, pdfjsLib });
    for (const f of env.listeners.click) f(FILE_TAB);
  });

  afterAll(() => vi.unstubAllGlobals());

  it("reads local PDFs via XHR without ever trying fetch", async () => {
    const ctx = await env.listeners.message[0]({
      type: "pdf:getContext",
      windowId: 1,
    });

    expect(fetchCalls).toEqual([]); // file: goes straight to XHR
    expect(xhrUrls).toEqual([FILE_URL]);
    expect(ctx.error).toBeUndefined();
  });

  it("parses real text out of the local PDF, including status-0 handling", async () => {
    const ctx = await env.listeners.message[0]({
      type: "pdf:getContext",
      windowId: 1,
    });
    expect(ctx.numPages).toBe(2);
    expect(ctx.text).toContain(MARKER);
    expect(ctx.text).toContain("--- Page 2 ---");
  });

  it("falls back to the decoded filename as title when the tab has none", async () => {
    const ctx = await env.listeners.message[0]({
      type: "pdf:getContext",
      windowId: 1,
    });
    expect(ctx.title).toBe("skating notes.pdf"); // %20 decoded
    expect(ctx.url).toBe(FILE_URL);
  });

  it("surfaces a file-access hint when the local read fails", async () => {
    // simulate a blocked read (no file permission / missing file)
    class FailingXHR {
      open(_m, url) { this.url = url; }
      send() { queueMicrotask(() => this.onerror()); }
    }
    vi.stubGlobal("XMLHttpRequest", FailingXHR);

    const blockedTab = { id: 61, url: "file:///etc/blocked.pdf", title: "" };
    env.browser.tabs.query.mockResolvedValue([blockedTab]);
    for (const f of env.listeners.click) f(blockedTab);

    const ctx = await env.listeners.message[0]({
      type: "pdf:getContext",
      windowId: 1,
    });
    expect(ctx.error).toMatch(/make sure the extension has file access/);
  });
});
