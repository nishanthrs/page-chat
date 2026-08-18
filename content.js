// content.js
// Injected on toolbar click (after marked.js and purify.min.js, which share
// this sandbox). First click opens the panel; later clicks toggle it.

(() => {
  // ---- toggle if already injected ----
  const existing = document.getElementById("__page_chat_host__");
  if (existing) {
    existing.style.display = existing.style.display === "none" ? "" : "none";
    return;
  }

  const MAX_CONTEXT_CHARS = 60000;
  const MAX_IMAGES = 40;
  const MAX_LINKS = 100;
  const MIN_WIDTH = 300;
  const DEFAULT_WIDTH = 400;

  // ---- markdown rendering ----
  marked.setOptions({ gfm: true, breaks: true });
  function renderMarkdown(el, md) {
    // Parse then sanitize. DOMPurify strips scripts/handlers, so even if a
    // hostile page prompt-injects HTML through the LLM, it can't execute here.
    el.innerHTML = DOMPurify.sanitize(marked.parse(md));
    // Open links in a new tab instead of navigating away.
    for (const a of el.querySelectorAll("a")) {
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    }
  }

  // ---- page extraction ----
  function extractPage() {
    const title = document.title || "";
    const url = location.href;

    let text = (document.body?.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
    if (text.length > MAX_CONTEXT_CHARS) {
      text = text.slice(0, MAX_CONTEXT_CHARS) + "\n\n[... page text truncated ...]";
    }

    const images = [];
    for (const img of document.querySelectorAll("img")) {
      if (images.length >= MAX_IMAGES) break;
      const src = img.currentSrc || img.src;
      if (!src || src.startsWith("data:")) continue;
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (w > 0 && h > 0 && (w < 32 || h < 32)) continue;
      images.push({ src, alt: (img.alt || "").trim(), width: w, height: h });
    }

    // Hyperlinks: anchor text + absolute href. innerText drops hrefs, so
    // without this the model can see link text but not where it points.
    const links = [];
    const seen = new Set();
    for (const a of document.querySelectorAll("a[href]")) {
      if (links.length >= MAX_LINKS) break;
      const href = a.href; // property form is already absolutized
      if (!/^https?:/.test(href)) continue; // skip javascript:, mailto:, etc.
      // skip same-page fragment jumps
      if (href.split("#")[0] === location.href.split("#")[0] && href.includes("#")) continue;
      const label = (a.innerText || a.textContent || "").trim().replace(/\s+/g, " ").slice(0, 120);
      const key = `${label}|${href}`;
      if (seen.has(key)) continue;
      seen.add(key);
      links.push({ text: label, href });
    }

    return { title, url, text, images, links };
  }

  function buildSystemPrompt(page) {
    const imgLines = page.images.length
      ? page.images
          .map((im, i) => `${i + 1}. ${im.src}${im.alt ? ` — alt: "${im.alt}"` : ""} (${im.width}x${im.height})`)
          .join("\n")
      : "(no significant images found)";

    const linkLines = page.links.length
      ? page.links
          .map((l, i) => `${i + 1}. ${l.text ? `"${l.text}"` : "(no text)"} → ${l.href}`)
          .join("\n")
      : "(no links found)";

    return [
      "You are a helpful assistant answering questions about the web page the user is currently viewing.",
      "Use only the page content below plus general knowledge. If the answer isn't on the page, say so.",
      "Format all responses in Markdown. Use headings, lists, tables, and fenced code blocks where they genuinely help; keep answers concise.",
      "When referencing a link from the page, render it as a Markdown link using its URL from the PAGE LINKS list.",
      "",
      `PAGE TITLE: ${page.title}`,
      `PAGE URL: ${page.url}`,
      "",
      "PAGE TEXT:",
      page.text,
      "",
      "PAGE IMAGES (url — alt text):",
      imgLines,
      "",
      "PAGE LINKS (anchor text → url):",
      linkLines,
    ].join("\n");
  }

  // ---- UI (shadow DOM so page CSS can't touch us) ----
  const host = document.createElement("div");
  host.id = "__page_chat_host__";
  document.documentElement.appendChild(host);
  const root = host.attachShadow({ mode: "open" });

  const style = document.createElement("style");
  style.textContent = `
    :host { all: initial; }
    * { box-sizing: border-box; margin: 0; }
    .panel {
      position: fixed; top: 0; right: 0; height: 100vh; width: ${DEFAULT_WIDTH}px;
      z-index: 2147483647; display: flex; flex-direction: column;
      background: #16181d; color: #e8e6e1;
      font: 13.5px/1.6 -apple-system, "Segoe UI", system-ui, sans-serif;
      border-left: 1px solid #2c2f36;
      box-shadow: -12px 0 32px rgba(0,0,0,.35);
    }
    .grip {
      position: absolute; left: -3px; top: 0; width: 7px; height: 100%;
      cursor: ew-resize; z-index: 1;
    }
    .grip:hover, .grip.active { background: rgba(58,109,240,.35); }
    header {
      display: flex; align-items: center; gap: 8px;
      padding: 10px 14px; border-bottom: 1px solid #2c2f36; flex: none;
    }
    header .title { font-weight: 600; font-size: 13px; letter-spacing: .02em; }
    header .ctx {
      font-size: 11px; color: #8a8f99; margin-left: auto;
      max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    header button {
      flex: none; background: none; border: none; color: #8a8f99;
      cursor: pointer; font-size: 15px; padding: 2px 6px; border-radius: 4px;
    }
    header button:hover { color: #e8e6e1; background: #23262d; }
    .keyrow { display: flex; gap: 6px; padding: 10px 14px; border-bottom: 1px solid #2c2f36; }
    .keyrow input {
      flex: 1; background: #0f1114; border: 1px solid #2c2f36; border-radius: 6px;
      color: #e8e6e1; padding: 7px 9px; font-size: 12.5px;
    }
    .keyrow button {
      background: #3a6df0; border: none; border-radius: 6px; color: #fff;
      padding: 0 12px; cursor: pointer; font-size: 12.5px;
    }
    .msgs { flex: 1; overflow-y: auto; padding: 4px 0 12px; }
    .hint { color: #8a8f99; font-size: 12px; padding: 10px 14px; }

    /* Bubble-free messages: full-width blocks with a small role label. */
    .msg { padding: 10px 14px; }
    .msg .role {
      font-size: 10.5px; font-weight: 600; letter-spacing: .08em;
      text-transform: uppercase; margin-bottom: 4px;
    }
    .msg.user { background: #1b1e24; }
    .msg.user .role { color: #6d96ff; }
    .msg.user .body { white-space: pre-wrap; word-wrap: break-word; }
    .msg.bot .role { color: #8a8f99; }
    .msg.err { background: #3a1f22; color: #f1b8bd; font-size: 12px; }

    /* Markdown styles inside assistant messages */
    .body { word-wrap: break-word; overflow-wrap: break-word; }
    .body > * + * { margin-top: 8px; }
    .body h1, .body h2, .body h3, .body h4 {
      font-size: 13.5px; font-weight: 600; color: #fff; margin-top: 14px;
    }
    .body h1 { font-size: 15px; }
    .body h2 { font-size: 14px; }
    .body ul, .body ol { padding-left: 20px; }
    .body li + li { margin-top: 3px; }
    .body a { color: #6d96ff; }
    .body code {
      background: #0f1114; border: 1px solid #2c2f36; border-radius: 4px;
      padding: 1px 5px; font: 12px/1.5 ui-monospace, "SF Mono", Consolas, monospace;
    }
    .body pre {
      background: #0f1114; border: 1px solid #2c2f36; border-radius: 8px;
      padding: 10px 12px; overflow-x: auto;
    }
    .body pre code { background: none; border: none; padding: 0; }
    .body blockquote {
      border-left: 3px solid #3a6df0; padding-left: 10px; color: #b6bac2;
    }
    .body table { border-collapse: collapse; font-size: 12.5px; display: block; overflow-x: auto; }
    .body th, .body td { border: 1px solid #2c2f36; padding: 5px 9px; text-align: left; }
    .body th { background: #1b1e24; }
    .body hr { border: none; border-top: 1px solid #2c2f36; }
    .body img { max-width: 100%; border-radius: 6px; }

    footer { flex: none; padding: 10px 14px; border-top: 1px solid #2c2f36; display: flex; gap: 8px; }
    footer textarea {
      flex: 1; resize: none; height: 60px; background: #0f1114;
      border: 1px solid #2c2f36; border-radius: 8px; color: #e8e6e1;
      padding: 8px 10px; font: inherit;
    }
    footer textarea:focus, .keyrow input:focus { outline: 1px solid #3a6df0; }
    footer button {
      flex: none; align-self: flex-end; height: 34px; padding: 0 14px;
      background: #3a6df0; color: #fff; border: none; border-radius: 8px;
      cursor: pointer; font-size: 13px;
    }
    footer button:disabled { background: #2c2f36; color: #8a8f99; cursor: default; }
    .cursor::after { content: "▍"; opacity: .7; animation: blink 1s steps(1) infinite; }
    @keyframes blink { 50% { opacity: 0; } }

    /* ---- history overlay ---- */
    .histview {
      position: absolute; inset: 0; z-index: 2; display: flex; flex-direction: column;
      background: #16181d;
    }
    .histbar {
      display: flex; align-items: center; gap: 8px; flex: none;
      padding: 10px 14px; border-bottom: 1px solid #2c2f36;
    }
    .histbar span { font-weight: 600; font-size: 13px; flex: 1;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .histbar button {
      flex: none; background: none; border: none; color: #8a8f99;
      cursor: pointer; font-size: 13px; padding: 2px 6px; border-radius: 4px;
    }
    .histbar button:hover { color: #e8e6e1; background: #23262d; }
    .histbody { flex: 1; overflow-y: auto; }
    .sessitem {
      padding: 12px 14px; border-bottom: 1px solid #22252b; cursor: pointer;
    }
    .sessitem:hover { background: #1b1e24; }
    .sessitem .stitle {
      font-weight: 600; font-size: 13px; margin-bottom: 3px;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .sessitem .smeta { font-size: 11.5px; color: #8a8f99; }
    .histpage { border-bottom: 1px solid #22252b; }
    .histpage .phead { padding: 10px 14px 6px; background: #1b1e24; }
    .histpage .ptitle { font-weight: 600; font-size: 12.5px; }
    .histpage .purl {
      font-size: 11px; color: #6d96ff; word-break: break-all; text-decoration: none;
    }
    .histpage .purl:hover { text-decoration: underline; }
    .histpage .pmeta { font-size: 10.5px; color: #8a8f99; margin-top: 2px; }
  `;
  root.appendChild(style);

  const panel = document.createElement("div");
  panel.className = "panel";
  panel.innerHTML = `
    <div class="grip" id="grip" title="Drag to resize"></div>
    <header>
      <span class="title">Page Chat</span>
      <span class="ctx" id="ctx"></span>
      <button id="histbtn" title="Past sessions">🕘</button>
      <button id="close" title="Close">✕</button>
    </header>
    <div class="histview" id="histview" style="display:none">
      <div class="histbar">
        <button id="histback" style="display:none">← Back</button>
        <span id="histtitle">Past sessions</span>
        <button id="histclose">✕</button>
      </div>
      <div class="histbody" id="histbody"></div>
    </div>
    <div class="keyrow" id="keyrow" style="display:none">
      <input id="apikey" type="password" placeholder="OpenRouter API key (sk-or-...)" />
      <button id="savekey">Save</button>
    </div>
    <div class="msgs" id="msgs">
      <div class="hint" id="hint">Reading page…</div>
    </div>
    <footer>
      <textarea id="input" placeholder="Ask about this page…"></textarea>
      <button id="send">Send</button>
    </footer>
  `;
  root.appendChild(panel);

  const $ = (id) => root.getElementById(id);
  const msgsEl = $("msgs"), inputEl = $("input"), sendBtn = $("send");

  $("close").onclick = () => { host.style.display = "none"; };

  // ---- history view ----
  const histview = $("histview"), histbody = $("histbody"),
        histback = $("histback"), histtitle = $("histtitle");

  const fmtDate = (ts) => new Date(ts).toLocaleString(undefined, {
    dateStyle: "medium", timeStyle: "short",
  });

  async function showSessionList() {
    histback.style.display = "none";
    histtitle.textContent = "Past sessions";
    histbody.textContent = "Loading…";
    const sessions = await browser.runtime.sendMessage({ type: "history:list" });
    histbody.textContent = "";
    if (!sessions || !sessions.length) {
      const d = document.createElement("div");
      d.className = "hint";
      d.textContent = "No saved sessions yet. A session is saved when its tab closes.";
      histbody.appendChild(d);
      return;
    }
    for (const s of sessions) {
      const item = document.createElement("div");
      item.className = "sessitem";
      const title = document.createElement("div");
      title.className = "stitle";
      title.textContent = s.first_title || "(untitled session)";
      const meta = document.createElement("div");
      meta.className = "smeta";
      meta.textContent =
        `${fmtDate(s.last_active)} · ${s.page_count} page(s) · ${s.msg_count} message(s)`;
      item.append(title, meta);
      item.onclick = () => showSessionDetail(s);
      histbody.appendChild(item);
    }
  }

  async function showSessionDetail(s) {
    histback.style.display = "";
    histtitle.textContent = s.first_title || "Session";
    histbody.textContent = "Loading…";
    const { pages } = await browser.runtime.sendMessage({
      type: "history:get", sessionId: s.id,
    });
    histbody.textContent = "";
    for (const p of pages) {
      const block = document.createElement("div");
      block.className = "histpage";

      const head = document.createElement("div");
      head.className = "phead";
      const pt = document.createElement("div");
      pt.className = "ptitle";
      pt.textContent = p.title || "(untitled page)";
      const pu = document.createElement("a");
      pu.className = "purl";
      pu.href = p.url;
      pu.target = "_blank";
      pu.rel = "noopener noreferrer";
      pu.textContent = p.url;
      const pm = document.createElement("div");
      pm.className = "pmeta";
      pm.textContent = `Visited ${fmtDate(p.visitedAt)} · ${p.messages.length} message(s)`;
      head.append(pt, pu, pm);
      block.appendChild(head);

      for (const m of p.messages) {
        const div = document.createElement("div");
        div.className = `msg ${m.role === "user" ? "user" : "bot"}`;
        const role = document.createElement("div");
        role.className = "role";
        role.textContent = m.role === "user" ? "You" : "Assistant";
        const body = document.createElement("div");
        body.className = "body";
        if (m.role === "user") body.textContent = m.content;
        else renderMarkdown(body, m.content);
        div.append(role, body);
        block.appendChild(div);
      }
      histbody.appendChild(block);
    }
  }

  $("histbtn").onclick = () => {
    histview.style.display = "flex";
    showSessionList();
  };
  $("histclose").onclick = () => { histview.style.display = "none"; };
  histback.onclick = showSessionList;

  // ---- drag-to-resize ----
  const grip = $("grip");
  grip.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    grip.classList.add("active");
    const startX = e.clientX;
    const startW = panel.getBoundingClientRect().width;
    const maxW = Math.round(window.innerWidth * 0.85);

    const onMove = (ev) => {
      // Dragging left (smaller clientX) makes the panel wider.
      const w = Math.min(maxW, Math.max(MIN_WIDTH, startW + (startX - ev.clientX)));
      panel.style.width = w + "px";
    };
    const onUp = (ev) => {
      grip.classList.remove("active");
      grip.releasePointerCapture(ev.pointerId);
      grip.removeEventListener("pointermove", onMove);
      grip.removeEventListener("pointerup", onUp);
      browser.storage.local.set({ panel_width: panel.getBoundingClientRect().width });
    };
    grip.addEventListener("pointermove", onMove);
    grip.addEventListener("pointerup", onUp);
  });

  // ---- state ----
  // page + systemPrompt are refreshed on navigation (SPA routes included),
  // so questions always run against the page currently on screen.
  let page = null;
  let systemPrompt = "";
  const history = [];
  let apiKey = null;
  let streaming = false;

  function refreshContext() {
    page = extractPage();
    systemPrompt = buildSystemPrompt(page);
    $("ctx").textContent = page.title || page.url;
    $("hint").textContent =
      `Loaded ${page.text.length.toLocaleString()} chars of text, ${page.images.length} image(s), and ${page.links.length} link(s) from this page.`;
  }

  function noteContextSwitch() {
    if (!history.length) return; // mid-conversation only
    const d = document.createElement("div");
    d.className = "hint";
    d.textContent = `Context switched to: ${page.title || page.url}`;
    msgsEl.appendChild(d);
    msgsEl.scrollTop = msgsEl.scrollHeight;
  }

  refreshContext();

  // Prompt refresh on navigation. The immediate pass updates the UI right
  // away; the delayed pass re-extracts after SPA frameworks finish rendering
  // the new route's content.
  function onNavigated() {
    const changed = page && location.href !== page.url;
    refreshContext();
    if (changed) noteContextSwitch();
  }
  browser.runtime.onMessage.addListener((m) => {
    if (m?.type === "page:navigated") {
      onNavigated();
      setTimeout(refreshContext, 700);
    }
  });

  browser.storage.local.get(["openrouter_key", "panel_width"]).then((res) => {
    if (res.openrouter_key) apiKey = res.openrouter_key;
    else $("keyrow").style.display = "";
    if (res.panel_width) {
      panel.style.width =
        Math.min(Math.round(window.innerWidth * 0.85), Math.max(MIN_WIDTH, res.panel_width)) + "px";
    }
  });

  $("savekey").onclick = async () => {
    const v = $("apikey").value.trim();
    if (!v) return;
    apiKey = v;
    await browser.storage.local.set({ openrouter_key: v });
    $("keyrow").style.display = "none";
  };

  function addMsg(cls, roleLabel, text) {
    const div = document.createElement("div");
    div.className = `msg ${cls}`;
    if (roleLabel) {
      const role = document.createElement("div");
      role.className = "role";
      role.textContent = roleLabel;
      div.appendChild(role);
    }
    const body = document.createElement("div");
    body.className = "body";
    if (text) body.textContent = text;
    div.appendChild(body);
    msgsEl.appendChild(div);
    msgsEl.scrollTop = msgsEl.scrollHeight;
    return body;
  }

  // ---- send ----
  function send() {
    const q = inputEl.value.trim();
    if (!q || streaming) return;
    if (!apiKey) {
      $("keyrow").style.display = "";
      addMsg("err", null, "Add your OpenRouter API key first.");
      return;
    }

    // Backstop for missed navigation events: never send a question against a
    // snapshot of a page the user is no longer on.
    if (location.href !== page.url) {
      refreshContext();
      noteContextSwitch();
    }

    inputEl.value = "";
    addMsg("user", "You", q);
    history.push({ role: "user", content: q });

    const botBody = addMsg("bot", "Assistant", "");
    botBody.classList.add("cursor");
    let answer = "";
    streaming = true;
    sendBtn.disabled = true;

    // Only auto-scroll while the user is already near the bottom, so they can
    // scroll up to read without the stream yanking them back down.
    const nearBottom = () =>
      msgsEl.scrollHeight - msgsEl.scrollTop - msgsEl.clientHeight < 60;

    const port = browser.runtime.connect({ name: "page-chat-stream" });

    port.onMessage.addListener((m) => {
      if (m.type === "delta") {
        answer += m.text;
        const stick = nearBottom();
        renderMarkdown(botBody, answer);
        if (stick) msgsEl.scrollTop = msgsEl.scrollHeight;
      } else if (m.type === "done") {
        botBody.classList.remove("cursor");
        if (answer) {
          renderMarkdown(botBody, answer);
          history.push({ role: "assistant", content: answer });
        }
        streaming = false;
        sendBtn.disabled = false;
        port.disconnect();
      } else if (m.type === "error") {
        botBody.parentElement.remove();
        addMsg("err", null, m.error);
        history.pop();
        streaming = false;
        sendBtn.disabled = false;
        port.disconnect();
      }
    });

    port.postMessage({
      type: "chat",
      apiKey,
      page: { url: location.href, title: document.title || "" },
      messages: [{ role: "system", content: systemPrompt }, ...history],
    });
  }

  sendBtn.onclick = send;
  inputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });

  inputEl.focus();
})();
