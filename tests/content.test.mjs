// tests/content.test.mjs
// Covers requirements 1, 5 (and the client half of 2 and 4):
//   1. chat window resizing by dragging
//   5. page text + images extracted correctly and fed into the LLM payload
//   plus: markdown streaming render, history UI renders sessions from the DB

import { describe, it, expect, beforeAll, vi } from "vitest";
import { marked } from "marked";
import createDOMPurify from "dompurify";
import { makeBrowser, loadContent, tick } from "./helpers.mjs";

const DOMPurify = createDOMPurify.sanitize ? createDOMPurify : createDOMPurify(window);

// ---- fixture page ----------------------------------------------------------
const PAGE_TEXT_MARKER = "Arena allocators amortize deallocation cost";
function buildFixturePage() {
  document.title = "Allocator Deep Dive";
  document.body.innerHTML = `
    <h1>Allocator Deep Dive</h1>
    <p>${PAGE_TEXT_MARKER} by freeing whole regions at once.</p>
    <img src="http://localhost/diagram.png" alt="arena diagram" width="640" height="480" />
    <img src="http://localhost/icon.png" alt="tiny icon" width="16" height="16" />
    <img src="data:image/gif;base64,R0lGOD" alt="inline data uri" width="100" height="100" />
    <p>See the <a href="http://localhost/benchmarks">benchmark results</a> and the
       <a href="/paper.pdf">original   paper</a>.
       <a href="http://localhost/benchmarks">benchmark results</a>
       <a href="javascript:void(0)">js pseudo-link</a>
       <a href="mailto:x@y.z">email us</a>
       <a href="#section-2">jump to section 2</a></p>
  `;
}

// ---- fake port the content script will connect to --------------------------
let lastPort;
function fakeConnect() {
  const sent = [];
  let onMsg = null;
  lastPort = {
    sent,
    postMessage: (m) => sent.push(m),
    onMessage: { addListener: (f) => (onMsg = f) },
    disconnect: () => {},
    emit: (m) => onMsg(m), // test pushes background->content messages
  };
  return lastPort;
}

describe("content script", () => {
  let env, root, panel, grip;

  beforeAll(async () => {
    // jsdom lacks pointer capture; the grip calls these during drag
    Element.prototype.setPointerCapture = () => {};
    Element.prototype.releasePointerCapture = () => {};

    // jsdom doesn't implement innerText (it requires layout); mirror
    // textContent, which is equivalent for our all-visible fixture.
    Object.defineProperty(HTMLElement.prototype, "innerText", {
      configurable: true,
      get() { return this.textContent; },
    });

    buildFixturePage();

    env = makeBrowser();
    env.storageData["openrouter_key"] = "sk-or-test-key-123";
    env.browser.runtime.connect = fakeConnect;
    env.browser.runtime.sendMessage = vi.fn();

    loadContent({ browser: env.browser, marked, DOMPurify });
    await tick(); // let the async storage read resolve

    root = document.getElementById("__page_chat_host__").shadowRoot;
    panel = root.querySelector(".panel");
    grip = root.getElementById("grip");

    // jsdom does no layout; derive rect width from the style the code sets
    panel.getBoundingClientRect = () => ({
      width: parseFloat(panel.style.width) || 400,
    });
  });

  // ---- requirement 5: extraction -------------------------------------------
  it("reports extracted text, image, and link counts in the hint", () => {
    const hint = root.getElementById("hint").textContent;
    // 1 real image (16px icon + data: URI filtered); 2 links (dupe,
    // javascript:, mailto:, and #fragment filtered)
    expect(hint).toMatch(/Loaded [\d,]+ chars of text, 1 image\(s\), and 2 link\(s\)/);
  });

  it("feeds extracted page text, title, url and images into the LLM payload", async () => {
    const input = root.getElementById("input");
    input.value = "Why free whole regions?";
    root.getElementById("send").click();
    await tick();

    expect(lastPort.sent).toHaveLength(1);
    const msg = lastPort.sent[0];

    expect(msg.type).toBe("chat");
    expect(msg.apiKey).toBe("sk-or-test-key-123");
    expect(msg.page).toEqual({
      url: "http://localhost/testpage",
      title: "Allocator Deep Dive",
    });

    const sys = msg.messages[0];
    expect(sys.role).toBe("system");
    expect(sys.content).toContain(PAGE_TEXT_MARKER); // page text present
    expect(sys.content).toContain("PAGE TITLE: Allocator Deep Dive");
    expect(sys.content).toContain("PAGE URL: http://localhost/testpage");
    expect(sys.content).toContain("http://localhost/diagram.png"); // kept
    expect(sys.content).toContain('alt: "arena diagram"');
    expect(sys.content).not.toContain("icon.png"); // 16px icon filtered
    expect(sys.content).not.toContain("data:image"); // data uris filtered

    // links: kept with anchor text, hrefs absolutized, whitespace collapsed
    expect(sys.content).toContain('"benchmark results" → http://localhost/benchmarks');
    expect(sys.content).toContain('"original paper" → http://localhost/paper.pdf');
    // duplicate link listed once
    expect(sys.content.match(/http:\/\/localhost\/benchmarks/g)).toHaveLength(1);
    // non-navigational links filtered
    expect(sys.content).not.toContain("javascript:");
    expect(sys.content).not.toContain("mailto:");
    expect(sys.content).not.toContain("#section-2");

    expect(msg.messages.at(-1)).toEqual({
      role: "user",
      content: "Why free whole regions?",
    });
  });

  // ---- hyperlink extraction (dedicated) -------------------------------------
  it("extracts each page hyperlink into the PAGE LINKS section, exactly", () => {
    // The system prompt is built once at injection and reused verbatim for
    // every request, so the previously captured payload carries it.
    const sys = lastPort.sent[0].messages[0].content;

    // parse the PAGE LINKS block: numbered lines until end of prompt
    const section = sys.split("PAGE LINKS (anchor text → url):\n")[1];
    expect(section).toBeDefined();
    const lines = section.trim().split("\n");

    // exact expected list: kept links only, in document order, absolutized,
    // whitespace-normalized anchor text, duplicates collapsed
    expect(lines).toEqual([
      '1. "benchmark results" → http://localhost/benchmarks',
      '2. "original paper" → http://localhost/paper.pdf',
    ]);
  });

  it("renders streamed markdown into the answer body", async () => {
    lastPort.emit({ type: "delta", text: "Because `munmap` is " });
    lastPort.emit({ type: "delta", text: "**one syscall**." });
    lastPort.emit({ type: "done" });
    await tick();

    const bodies = root.querySelectorAll(".msg.bot .body");
    const body = bodies[bodies.length - 1];
    expect(body.innerHTML).toContain("<strong>one syscall</strong>");
    expect(body.innerHTML).toContain("<code>munmap</code>");
  });

  it("sanitizes hostile markdown from the model", async () => {
    const input = root.getElementById("input");
    input.value = "Second question";
    root.getElementById("send").click();
    await tick();

    lastPort.emit({
      type: "delta",
      text: 'Hi <img src=x onerror="alert(1)"> <script>alert(2)</script>',
    });
    lastPort.emit({ type: "done" });
    await tick();

    const bodies = root.querySelectorAll(".msg.bot .body");
    const html = bodies[bodies.length - 1].innerHTML;
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("<script>");
  });

  // ---- requirement 1: resizing ----------------------------------------------
  it("resizes the panel by dragging the grip left/right, with clamping", async () => {
    const down = (x) =>
      grip.dispatchEvent(new MouseEvent("pointerdown", { clientX: x, bubbles: true }));
    const move = (x) =>
      grip.dispatchEvent(new MouseEvent("pointermove", { clientX: x, bubbles: true }));
    const up = (x) =>
      grip.dispatchEvent(new MouseEvent("pointerup", { clientX: x, bubbles: true }));

    // drag left by 250px: 400 -> 650
    down(900); move(650); up(650);
    expect(panel.style.width).toBe("650px");

    // persisted for next open
    await tick();
    expect(env.storageData["panel_width"]).toBe(650);

    // drag right far past the minimum: clamps at 300
    down(500); move(2000); up(2000);
    expect(panel.style.width).toBe("300px");

    // drag left far past the maximum: clamps at 85% of viewport (1024 -> 870)
    down(900); move(-2000); up(-2000);
    expect(panel.style.width).toBe(`${Math.round(window.innerWidth * 0.85)}px`);
  });

  it("ignores pointermove without a preceding pointerdown", () => {
    const before = panel.style.width;
    grip.dispatchEvent(new MouseEvent("pointermove", { clientX: 100, bubbles: true }));
    expect(panel.style.width).toBe(before);
  });

  // ---- requirement 4 (client half): history UI ------------------------------
  it("lists sessions from the DB when the history button is clicked", async () => {
    env.browser.runtime.sendMessage = vi.fn(async (m) => {
      if (m.type === "history:list") {
        return [
          {
            id: "s-1", created_at: 1723900000000, last_active: 1723903600000,
            page_count: 2, msg_count: 6, first_title: "Allocator Deep Dive",
          },
        ];
      }
    });

    root.getElementById("histbtn").click();
    await vi.waitFor(() => {
      expect(root.querySelectorAll(".sessitem")).toHaveLength(1);
    });

    const item = root.querySelector(".sessitem");
    expect(item.querySelector(".stitle").textContent).toBe("Allocator Deep Dive");
    expect(item.querySelector(".smeta").textContent).toMatch(/2 page\(s\) · 6 message\(s\)/);
  });

  it("shows pages + conversation + metadata when a session is opened", async () => {
    env.browser.runtime.sendMessage = vi.fn(async (m) => {
      if (m.type === "history:get") {
        expect(m.sessionId).toBe("s-1");
        return {
          pages: [
            {
              url: "http://localhost/a", title: "Page A", visitedAt: 1723900000000,
              messages: [
                { role: "user", content: "Q1", at: 1 },
                { role: "assistant", content: "**A1**", at: 2 },
              ],
            },
            {
              url: "http://localhost/b", title: "Page B", visitedAt: 1723903600000,
              messages: [{ role: "user", content: "Q2", at: 3 },
                         { role: "assistant", content: "A2", at: 4 }],
            },
          ],
        };
      }
      return [];
    });

    root.querySelector(".sessitem").click();
    await vi.waitFor(() => {
      expect(root.querySelectorAll(".histpage")).toHaveLength(2);
    });

    const [pa] = root.querySelectorAll(".histpage");
    expect(pa.querySelector(".ptitle").textContent).toBe("Page A");
    expect(pa.querySelector(".purl").getAttribute("href")).toBe("http://localhost/a");
    expect(pa.querySelector(".pmeta").textContent).toMatch(/Visited .* 2 message\(s\)/);
    expect(pa.querySelector(".msg.user .body").textContent).toBe("Q1");
    expect(pa.querySelector(".msg.bot .body").innerHTML).toContain("<strong>A1</strong>");
  });

  // ---- navigation / re-extraction (must run last: they mutate the page) ----
  it("re-extracts on the background's navigation notice (SPA pushState)", async () => {
    window.history.pushState({}, "", "/spa-route");
    document.title = "SPA Route";
    document.body.innerHTML = `<p>Fresh SPA content about lock-free queues.</p>`;

    // deliver the background's page:navigated message to the content listener
    env.listeners.message.forEach((f) =>
      f({ type: "page:navigated", url: window.location.href })
    );
    await tick();

    expect(root.getElementById("ctx").textContent).toBe("SPA Route");
    expect(root.getElementById("hint").textContent).toMatch(/0 image\(s\), and 0 link\(s\)/);
    // mid-conversation, so the switch is announced in the transcript
    const hints = [...root.querySelectorAll(".msgs .hint")].map((h) => h.textContent);
    expect(hints.some((t) => t.includes("Context switched to: SPA Route"))).toBe(true);
  });

  it("sends the freshly extracted context after navigation", async () => {
    root.getElementById("input").value = "What is this page about now?";
    root.getElementById("send").click();
    await tick();

    const msg = lastPort.sent[0];
    expect(msg.page.url).toBe("http://localhost/spa-route");
    expect(msg.page.title).toBe("SPA Route");
    const sys = msg.messages[0].content;
    expect(sys).toContain("lock-free queues");
    expect(sys).toContain("PAGE URL: http://localhost/spa-route");
    expect(sys).not.toContain(PAGE_TEXT_MARKER); // old page gone from context

    lastPort.emit({ type: "done" });
    await tick();
  });

  it("send-time backstop: re-extracts even when no navigation event arrived", async () => {
    // navigate again WITHOUT delivering page:navigated
    window.history.pushState({}, "", "/silent-route");
    document.title = "Silent Route";
    document.body.innerHTML = `<p>Deferred destruction amortizes free() latency.</p>`;

    root.getElementById("input").value = "And now?";
    root.getElementById("send").click();
    await tick();

    const msg = lastPort.sent[0];
    expect(msg.page.url).toBe("http://localhost/silent-route");
    const sys = msg.messages[0].content;
    expect(sys).toContain("Deferred destruction");
    expect(sys).not.toContain("lock-free queues");

    lastPort.emit({ type: "done" });
    await tick();
  });
});
