// background.js
// Owns: toolbar click injection, streaming LLM proxy, per-tab sticky session
// ids, in-memory recording of each session's pages + conversation, and the
// SQLite history database (sql.js WASM, image persisted in IndexedDB).
//
// Lifecycle: while a tab is open, its session accumulates in memory only.
// When the tab closes (tabs.onRemoved), the session is flushed to SQLite and
// the DB image is persisted. The history UI reads from SQLite via
// runtime.onMessage queries.

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const MODEL = "deepseek/deepseek-v4-flash-0731";

// ---------------------------------------------------------------------------
// SQLite via sql.js (loaded from sql-wasm.js listed before us in the manifest)
// ---------------------------------------------------------------------------
const IDB_NAME = "page-chat";
const IDB_STORE = "sqlite";
const IDB_KEY = "db";

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbLoadImage() {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, "readonly");
    const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function idbSaveImage(bytes) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, "readwrite");
    tx.objectStore(IDB_STORE).put(bytes, IDB_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS sessions (
    id          TEXT PRIMARY KEY,
    created_at  INTEGER NOT NULL,
    last_active INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    url        TEXT NOT NULL,
    title      TEXT,
    visited_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    page_id    INTEGER NOT NULL REFERENCES pages(id),
    role       TEXT NOT NULL,
    content    TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_pages_session ON pages(session_id);
  CREATE INDEX IF NOT EXISTS idx_messages_page ON messages(page_id);
`;

let dbPromise = null;
function getDb() {
  if (!dbPromise) {
    dbPromise = (async () => {
      const SQL = await initSqlJs({
        locateFile: (f) => browser.runtime.getURL(f),
      });
      const image = await idbLoadImage();
      const db = image ? new SQL.Database(new Uint8Array(image)) : new SQL.Database();
      db.run(SCHEMA);
      return db;
    })();
  }
  return dbPromise;
}

let persistChain = Promise.resolve();
function persistDb(db) {
  // Serialize writes so concurrent flushes can't interleave IDB puts.
  persistChain = persistChain.then(() => idbSaveImage(db.export().buffer));
  return persistChain;
}

// ---------------------------------------------------------------------------
// Live per-tab sessions (memory only until the tab closes)
// ---------------------------------------------------------------------------
// tabId -> { id, createdAt, lastActive, pages: Map<url, page> }
// page: { url, title, visitedAt, messages: [{role, content, at}] }
const live = new Map();

function sessionFor(tabId) {
  if (!live.has(tabId)) {
    live.set(tabId, {
      id: crypto.randomUUID(),
      createdAt: Date.now(),
      lastActive: Date.now(),
      pages: new Map(),
    });
  }
  return live.get(tabId);
}

function pageFor(session, url, title) {
  if (!session.pages.has(url)) {
    session.pages.set(url, { url, title, visitedAt: Date.now(), messages: [] });
  }
  const p = session.pages.get(url);
  if (title) p.title = title; // titles can change after load
  return p;
}

async function flushSession(session) {
  const hasContent = [...session.pages.values()].some((p) => p.messages.length);
  if (!hasContent) return;

  const db = await getDb();
  db.run("BEGIN");
  try {
    db.run(
      "INSERT OR REPLACE INTO sessions (id, created_at, last_active) VALUES (?, ?, ?)",
      [session.id, session.createdAt, session.lastActive]
    );
    for (const page of session.pages.values()) {
      if (!page.messages.length) continue;
      db.run(
        "INSERT INTO pages (session_id, url, title, visited_at) VALUES (?, ?, ?, ?)",
        [session.id, page.url, page.title || "", page.visitedAt]
      );
      const pageId = db.exec("SELECT last_insert_rowid()")[0].values[0][0];
      for (const m of page.messages) {
        db.run(
          "INSERT INTO messages (page_id, role, content, created_at) VALUES (?, ?, ?, ?)",
          [pageId, m.role, m.content, m.at]
        );
      }
    }
    db.run("COMMIT");
  } catch (e) {
    db.run("ROLLBACK");
    throw e;
  }
  await persistDb(db);
}

browser.tabs.onRemoved.addListener(async (tabId) => {
  pdfJobs.delete(tabId);
  const session = live.get(tabId);
  live.delete(tabId);
  if (session) {
    try {
      await flushSession(session);
    } catch (e) {
      console.error("Page Chat: failed to flush session", e);
    }
  }
});

// ---------------------------------------------------------------------------
// PDF handling
// ---------------------------------------------------------------------------
// Firefox's built-in PDF viewer (pdf.js as privileged UI) refuses content
// script injection, so for PDFs we bypass the viewer entirely: fetch the raw
// bytes, parse them with pdf.js-as-a-library, and host the chat in the
// extension sidebar instead of an injected panel.

const MAX_PDF_CHARS = 60000;
const pdfJobs = new Map(); // tabId -> Promise<context|{error}>

function isPdfUrl(url) {
  return /\.pdf($|[?#])/i.test(url || "");
}

function xhrBytes(url, cause) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("GET", url);
    x.responseType = "arraybuffer";
    x.onload = () =>
      x.status === 200 || x.status === 0 // file:// reports status 0
        ? resolve(x.response)
        : reject(new Error(`XHR ${x.status}`));
    x.onerror = () =>
      reject(
        new Error(
          `Could not read PDF${cause ? ` (${cause})` : ""}. ` +
            (url.startsWith("file:")
              ? "For local files, make sure the extension has file access."
              : "")
        )
      );
    x.send();
  });
}

async function fetchBytes(url) {
  // Firefox rejects fetch() for the file: scheme even with host permission,
  // so local files go straight to XHR (fine in an MV2 persistent background
  // page). http(s) uses fetch with XHR as a fallback.
  if (/^file:/i.test(url)) return xhrBytes(url);
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.arrayBuffer();
  } catch (fetchErr) {
    return xhrBytes(url, fetchErr.message);
  }
}

async function extractPdfContext(tab) {
  // In a real browser, run parsing in pdf.js's worker; in test/node
  // environments without Worker, pdf.js falls back internally.
  if (typeof Worker !== "undefined") {
    pdfjsLib.GlobalWorkerOptions.workerSrc = browser.runtime.getURL("pdf.worker.js");
  }
  const bytes = await fetchBytes(tab.url);
  const doc = await pdfjsLib.getDocument({ data: new Uint8Array(bytes) }).promise;

  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    pages.push(tc.items.map((i) => i.str + (i.hasEOL ? "\n" : " ")).join(""));
  }
  let text = pages
    .map((t, i) => `--- Page ${i + 1} ---\n${t.trim()}`)
    .join("\n\n")
    .replace(/[ \t]+/g, " ")
    .trim();
  const truncated = text.length > MAX_PDF_CHARS;
  if (truncated) text = text.slice(0, MAX_PDF_CHARS) + "\n\n[... PDF text truncated ...]";

  return {
    tabId: tab.id,
    url: tab.url,
    title: tab.title || decodeURIComponent(tab.url.split("/").pop() || "PDF"),
    text,
    numPages: doc.numPages,
    truncated,
  };
}

// ---------------------------------------------------------------------------
// Toolbar click -> inject panel (HTML pages) or open sidebar (PDFs)
// ---------------------------------------------------------------------------
browser.browserAction.onClicked.addListener((tab) => {
  if (isPdfUrl(tab.url)) {
    // Must be called synchronously inside the user-input handler, before any
    // await, or Firefox rejects it as not user-initiated.
    browser.sidebarAction.open();
    pdfJobs.set(
      tab.id,
      extractPdfContext(tab).catch((e) => ({
        error: String(e),
        tabId: tab.id,
        url: tab.url,
        title: tab.title || "",
      }))
    );
    return;
  }
  (async () => {
    try {
      await browser.tabs.executeScript(tab.id, { file: "marked.js" });
      await browser.tabs.executeScript(tab.id, { file: "purify.min.js" });
      await browser.tabs.executeScript(tab.id, { file: "content.js" });
    } catch (e) {
      console.error("Page Chat: cannot inject into this page:", e);
    }
  })();
});

// SPA navigations (history.pushState) don't destroy the content script, so
// its page snapshot goes stale. tabs.onUpdated fires with a url change for
// those too; tell the panel so it can re-extract. Tabs without a panel have
// no listener — the sendMessage rejection is expected and ignored.
browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    browser.tabs
      .sendMessage(tabId, { type: "page:navigated", url: changeInfo.url })
      .catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// History queries from the panel UI
// ---------------------------------------------------------------------------
browser.runtime.onMessage.addListener(async (msg) => {
  if (msg.type === "pdf:getContext") {
    const tabs = await browser.tabs.query({ active: true, windowId: msg.windowId });
    const tab = tabs[0];
    if (!tab || !pdfJobs.has(tab.id)) {
      return {
        error:
          "No PDF loaded. Open a PDF tab and click the Page Chat toolbar button.",
      };
    }
    return await pdfJobs.get(tab.id);
  }

  if (msg.type === "history:list") {
    const db = await getDb();
    const rows = db.exec(`
      SELECT s.id, s.created_at, s.last_active,
             COUNT(DISTINCT p.id) AS page_count,
             COUNT(m.id) AS msg_count,
             (SELECT COALESCE(NULLIF(p2.title, ''), p2.url) FROM pages p2
               WHERE p2.session_id = s.id ORDER BY p2.visited_at LIMIT 1) AS first_title
      FROM sessions s
      LEFT JOIN pages p ON p.session_id = s.id
      LEFT JOIN messages m ON m.page_id = p.id
      GROUP BY s.id
      ORDER BY s.last_active DESC
    `);
    if (!rows.length) return [];
    const [{ columns, values }] = rows;
    return values.map((v) => Object.fromEntries(v.map((x, i) => [columns[i], x])));
  }

  if (msg.type === "history:get") {
    const db = await getDb();
    const pages = [];
    const pageRows = db.exec(
      "SELECT id, url, title, visited_at FROM pages WHERE session_id = ? ORDER BY visited_at",
      [msg.sessionId]
    );
    if (!pageRows.length) return { pages };
    for (const [id, url, title, visitedAt] of pageRows[0].values) {
      const msgRows = db.exec(
        "SELECT role, content, created_at FROM messages WHERE page_id = ? ORDER BY created_at, id",
        [id]
      );
      const messages = msgRows.length
        ? msgRows[0].values.map(([role, content, at]) => ({ role, content, at }))
        : [];
      pages.push({ url, title, visitedAt, messages });
    }
    return { pages };
  }
});

// ---------------------------------------------------------------------------
// Streaming LLM proxy (+ conversation recording)
// ---------------------------------------------------------------------------
browser.runtime.onConnect.addListener((port) => {
  if (port.name !== "page-chat-stream") return;

  let aborter = null;

  port.onMessage.addListener(async (msg) => {
    if (msg.type === "abort") {
      if (aborter) aborter.abort();
      return;
    }
    if (msg.type !== "chat") return;

    const { apiKey, messages, page } = msg;
    // Sidebar pages have no sender.tab, so they pass the tab id explicitly.
    const tabId =
      (typeof msg.tabId === "number" ? msg.tabId : port.sender?.tab?.id) ?? -1;
    const session = sessionFor(tabId);
    session.lastActive = Date.now();
    const userTurn = messages[messages.length - 1]; // last message is the question
    let answer = "";

    aborter = new AbortController();

    try {
      const resp = await fetch(OPENROUTER_URL, {
        method: "POST",
        signal: aborter.signal,
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: MODEL,
          stream: true,
          session_id: session.id,
          messages,
        }),
      });

      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        port.postMessage({
          type: "error",
          error: `OpenRouter returned ${resp.status}: ${text.slice(0, 500)}`,
        });
        return;
      }

      const record = () => {
        if (!answer) return;
        const p = pageFor(session, page?.url || "unknown", page?.title || "");
        const now = Date.now();
        p.messages.push({ role: "user", content: userTurn.content, at: now });
        p.messages.push({ role: "assistant", content: answer, at: now });
      };

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split("\n");
        buffer = lines.pop();

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (payload === "[DONE]") {
            record();
            port.postMessage({ type: "done" });
            return;
          }
          try {
            const json = JSON.parse(payload);
            const delta = json.choices?.[0]?.delta?.content;
            if (delta) {
              answer += delta;
              port.postMessage({ type: "delta", text: delta });
            }
          } catch {
            // ignore keep-alives / partial junk
          }
        }
      }
      record();
      port.postMessage({ type: "done" });
    } catch (e) {
      if (e.name === "AbortError") {
        // Keep whatever streamed before the abort.
        if (answer) {
          const p = pageFor(session, page?.url || "unknown", page?.title || "");
          const now = Date.now();
          p.messages.push({ role: "user", content: userTurn.content, at: now });
          p.messages.push({ role: "assistant", content: answer, at: now });
        }
        port.postMessage({ type: "done", aborted: true });
      } else {
        port.postMessage({ type: "error", error: String(e) });
      }
    }
  });

  port.onDisconnect.addListener(() => {
    if (aborter) aborter.abort();
  });
});
