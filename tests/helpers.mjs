// tests/helpers.mjs
// Loads the REAL extension source (background.js / content.js) into the test
// process with mocked WebExtension APIs, so we test the shipping code rather
// than a reimplementation.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const EXT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---- browser.* mock -------------------------------------------------------
export function makeBrowser() {
  const listeners = {
    tabsRemoved: [],
    tabsUpdated: [],
    connect: [],
    message: [],
    click: [],
  };
  const storageData = {};
  const browser = {
    tabs: {
      onRemoved: { addListener: (f) => listeners.tabsRemoved.push(f) },
      onUpdated: { addListener: (f) => listeners.tabsUpdated.push(f) },
      executeScript: async () => {},
      sendMessage: async () => {},
    },
    browserAction: {
      onClicked: { addListener: (f) => listeners.click.push(f) },
    },
    runtime: {
      getURL: (f) => path.join(EXT_DIR, f), // sql.js node build reads wasm via fs
      onConnect: { addListener: (f) => listeners.connect.push(f) },
      onMessage: { addListener: (f) => listeners.message.push(f) },
      connect: null, // content tests replace this
      sendMessage: null, // content tests replace this
    },
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (k in storageData) out[k] = storageData[k];
          }
          return out;
        },
        set: async (obj) => Object.assign(storageData, obj),
      },
    },
  };
  return { browser, listeners, storageData };
}

// ---- load real background.js with injected globals ------------------------
export function loadBackground({ browser, initSqlJs, fetch, pdfjsLib }) {
  const code = fs.readFileSync(path.join(EXT_DIR, "background.js"), "utf8");
  // background.js references these as free globals; everything else
  // (indexedDB, crypto, TextDecoder, ReadableStream) comes from globalThis.
  new Function("browser", "initSqlJs", "fetch", "pdfjsLib", code)(
    browser, initSqlJs, fetch, pdfjsLib
  );
}

// ---- load real content.js with injected globals ---------------------------
export function loadContent({ browser, marked, DOMPurify }) {
  const code = fs.readFileSync(path.join(EXT_DIR, "content.js"), "utf8");
  new Function("browser", "marked", "DOMPurify", code)(browser, marked, DOMPurify);
}

// ---- SSE-streaming fetch mock ---------------------------------------------
export function makeSseFetch(deltas, captured) {
  return async (url, opts) => {
    captured.push({ url, opts, body: JSON.parse(opts.body) });
    const enc = new TextEncoder();
    const chunks = [
      ...deltas.map(
        (d) => `data: ${JSON.stringify({ choices: [{ delta: { content: d } }] })}\n\n`
      ),
      "data: [DONE]\n\n",
    ];
    const stream = new ReadableStream({
      start(c) {
        for (const ch of chunks) c.enqueue(enc.encode(ch));
        c.close();
      },
    });
    return { ok: true, body: stream };
  };
}

// ---- fake runtime.Port as seen by the background ---------------------------
export function makePort(tabId) {
  const received = [];
  const handlers = [];
  const port = {
    name: "page-chat-stream",
    sender: { tab: { id: tabId } },
    onMessage: { addListener: (f) => handlers.push(f) },
    onDisconnect: { addListener: () => {} },
    postMessage: (m) => received.push(m),
    disconnect: () => {},
  };
  // Sending awaits the (async) handler so tests can rely on completion.
  const send = (m) => Promise.all(handlers.map((h) => h(m)));
  return { port, received, send };
}

export const tick = (n = 5) =>
  new Promise((r) => setTimeout(r, 0)).then(() =>
    n > 1 ? tick(n - 1) : undefined
  );
