// sidebar.js
// Chat UI hosted as an extension page in the Firefox sidebar. Used for PDFs,
// where content-script injection into the privileged viewer is impossible.
// The background does the PDF fetch + parse; we ask it for the context and
// then reuse the same port-based streaming protocol as the injected panel.

(() => {
  document.body.innerHTML = `
    <header>
      <span class="title">Page Chat · PDF</span>
      <span class="ctx" id="ctx"></span>
      <button id="histbtn" title="Past sessions">🕘</button>
      <button id="close" title="Close sidebar">✕</button>
    </header>
    <div class="keyrow" id="keyrow" style="display:none">
      <input id="apikey" type="password" placeholder="OpenRouter API key (sk-or-...)" />
      <button id="savekey">Save</button>
    </div>
    <div class="histview" id="histview">
      <div class="histbar">
        <button id="histback" style="display:none">← Back</button>
        <span id="histtitle">Past sessions</span>
        <button id="histclose">✕</button>
      </div>
      <div class="histbody" id="histbody"></div>
    </div>
    <div class="msgs" id="msgs">
      <div class="hint" id="hint">Reading PDF…</div>
    </div>
    <footer>
      <textarea id="input" placeholder="Ask about this PDF…"></textarea>
      <button id="send">Send</button>
    </footer>
  `;

  const $ = (id) => document.getElementById(id);
  const msgsEl = $("msgs"), inputEl = $("input"), sendBtn = $("send");

  marked.setOptions({ gfm: true, breaks: true });
  function renderMarkdown(el, md) {
    el.innerHTML = DOMPurify.sanitize(marked.parse(md));
    for (const a of el.querySelectorAll("a")) {
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    }
  }

  function buildSystemPrompt(ctx) {
    return [
      "You are a helpful assistant answering questions about the PDF document the user is currently viewing.",
      "Use only the document content below plus general knowledge. If the answer isn't in the document, say so.",
      "Format all responses in Markdown. Use headings, lists, tables, and fenced code blocks where they genuinely help; keep answers concise.",
      "Page markers like '--- Page N ---' indicate the original PDF pagination; cite page numbers when useful.",
      "",
      `PDF TITLE: ${ctx.title}`,
      `PDF URL: ${ctx.url}`,
      `PDF PAGES: ${ctx.numPages}`,
      "",
      "PDF TEXT:",
      ctx.text,
    ].join("\n");
  }

  // ---- state ----
  let ctx = null;
  let systemPrompt = "";
  const history = [];
  let apiKey = null;
  let streaming = false;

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

  $("close").onclick = () => browser.sidebarAction.close();

  // ---- init: key + PDF context from background ----
  browser.storage.local.get("openrouter_key").then(({ openrouter_key }) => {
    if (openrouter_key) apiKey = openrouter_key;
    else $("keyrow").style.display = "";
  });

  $("savekey").onclick = async () => {
    const v = $("apikey").value.trim();
    if (!v) return;
    apiKey = v;
    await browser.storage.local.set({ openrouter_key: v });
    $("keyrow").style.display = "none";
  };

  (async () => {
    const win = await browser.windows.getCurrent();
    const res = await browser.runtime.sendMessage({
      type: "pdf:getContext",
      windowId: win.id,
    });
    if (!res || res.error) {
      $("hint").textContent = "";
      addMsg("err", null, res?.error || "Failed to load PDF context.");
      sendBtn.disabled = true;
      return;
    }
    ctx = res;
    systemPrompt = buildSystemPrompt(ctx);
    $("ctx").textContent = ctx.title;
    $("hint").textContent =
      `Loaded PDF: ${ctx.numPages} page(s), ${ctx.text.length.toLocaleString()} chars of text` +
      (ctx.truncated ? " (truncated)" : "") + ".";
    inputEl.focus();
  })();

  // ---- send ----
  function send() {
    const q = inputEl.value.trim();
    if (!q || streaming || !ctx) return;
    if (!apiKey) {
      $("keyrow").style.display = "";
      addMsg("err", null, "Add your OpenRouter API key first.");
      return;
    }

    inputEl.value = "";
    addMsg("user", "You", q);
    history.push({ role: "user", content: q });

    const botBody = addMsg("bot", "Assistant", "");
    botBody.classList.add("cursor");
    let answer = "";
    streaming = true;
    sendBtn.disabled = true;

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
      tabId: ctx.tabId, // extension pages have no sender.tab; identify explicitly
      page: { url: ctx.url, title: ctx.title },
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

  // ---- history view (same protocol as the panel) ----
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
})();
