// tests/e2e/run-e2e.mjs
// End-to-end tests against REAL Firefox. Run locally:
//
//   npm run build          # produces page-chat.xpi
//   npm run e2e            # needs firefox + geckodriver on PATH
//
// Optional: OPENROUTER_KEY=sk-or-...  enables the live LLM streaming test
// and the tab-close -> history persistence test (they need a real answer).
//
// Not runnable in a sandboxed CI without a Firefox binary — this script is
// meant for a dev machine.

import { Builder, By, until } from "selenium-webdriver";
import firefox from "selenium-webdriver/firefox.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const XPI = path.join(ROOT, "page-chat.xpi");
const KEY = process.env.OPENROUTER_KEY || "";

// Widget id Firefox derives from the addon id in manifest.json
// ("page-chat@example.com" -> "page-chat_example_com-browser-action").
const TOOLBAR_BUTTON_ID = "page-chat_example_com-browser-action";

const TEST_PAGE =
  "data:text/html," +
  encodeURIComponent(`
    <html><head><title>E2E Fixture</title></head><body>
      <h1>Arena Allocators</h1>
      <p>The magic marker phrase is XYZZY-PLUGH-42.</p>
      <img src="https://upload.wikimedia.org/wikipedia/commons/4/47/PNG_transparency_demonstration_1.png" width="200" height="150">
    </body></html>`);

let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.error(`  ✗ ${name}`); }
}

async function clickToolbarButton(driver) {
  await driver.setContext(firefox.Context.CHROME);
  const btn = await driver.wait(until.elementLocated(By.id(TOOLBAR_BUTTON_ID)), 5000);
  await btn.click();
  await driver.setContext(firefox.Context.CONTENT);
}

// All panel interaction happens through the shadow root via executeScript.
const inPanel = (driver, script, ...args) =>
  driver.executeScript(
    `const root = document.getElementById("__page_chat_host__")?.shadowRoot;
     return (${script})(root, ...arguments);`,
    ...args
  );

async function main() {
  const options = new firefox.Options();
  if (process.env.HEADLESS !== "0") options.addArguments("-headless");

  const driver = await new Builder().forBrowser("firefox").setFirefoxOptions(options).build();

  try {
    await driver.installAddon(XPI, true /* temporary */);

    // ---- open fixture + panel ----
    await driver.get(TEST_PAGE);
    await clickToolbarButton(driver);
    await driver.sleep(500);

    console.log("\nPanel injection");
    check("panel exists in shadow DOM",
      await inPanel(driver, `(r) => !!r?.querySelector(".panel")`));

    // ---- requirement 5: extraction ----
    console.log("\nExtraction");
    const hint = await inPanel(driver, `(r) => r.getElementById("hint").textContent`);
    check("hint reports extracted chars + images", /Loaded [\d,]+ chars/.test(hint));
    check("hint counts exactly 1 image", /1 image\(s\)/.test(hint));

    // ---- toolbar toggle ----
    console.log("\nToggle");
    await clickToolbarButton(driver);
    check("second toolbar click hides the panel",
      (await driver.executeScript(
        `return document.getElementById("__page_chat_host__").style.display`)) === "none");
    await clickToolbarButton(driver);
    check("third click shows it again",
      (await driver.executeScript(
        `return document.getElementById("__page_chat_host__").style.display`)) !== "none");

    // ---- requirement 1: resize by dragging ----
    console.log("\nResize");
    const widthBefore = await inPanel(driver,
      `(r) => r.querySelector(".panel").getBoundingClientRect().width`);
    await inPanel(driver, `(r) => {
      const grip = r.getElementById("grip");
      const fire = (type, x) => grip.dispatchEvent(
        new PointerEvent(type, { clientX: x, pointerId: 1, bubbles: true }));
      fire("pointerdown", 900); fire("pointermove", 700); fire("pointerup", 700);
    }`);
    const widthAfter = await inPanel(driver,
      `(r) => r.querySelector(".panel").getBoundingClientRect().width`);
    check(`drag widened panel (${widthBefore} -> ${widthAfter})`,
      widthAfter > widthBefore + 150);

    check("width clamps at minimum 300",
      await inPanel(driver, `(r) => {
        const grip = r.getElementById("grip");
        const fire = (type, x) => grip.dispatchEvent(
          new PointerEvent(type, { clientX: x, pointerId: 1, bubbles: true }));
        fire("pointerdown", 500); fire("pointermove", 5000); fire("pointerup", 5000);
        return r.querySelector(".panel").getBoundingClientRect().width === 300;
      }`));

    // ---- live LLM + persistence tests (need a key) ----
    if (!KEY) {
      console.log("\n(skipping live LLM + tab-close persistence tests: set OPENROUTER_KEY to enable)");
    } else {
      console.log("\nLive LLM request (requirement 2, end to end)");
      await inPanel(driver, `(r, key) => {
        r.getElementById("keyrow").style.display = "";
        r.getElementById("apikey").value = key;
        r.getElementById("savekey").click();
      }`, KEY);
      await inPanel(driver, `(r) => {
        r.getElementById("input").value =
          "Reply with only the magic marker phrase from this page.";
        r.getElementById("send").click();
      }`);
      // wait for a completed answer (cursor removed) containing the marker
      await driver.wait(async () =>
        inPanel(driver, `(r) => {
          const b = [...r.querySelectorAll(".msg.bot .body")].pop();
          return b && !b.classList.contains("cursor") && b.textContent.length > 0;
        }`), 30000);
      const answer = await inPanel(driver,
        `(r) => [...r.querySelectorAll(".msg.bot .body")].pop().textContent`);
      check("streamed answer contains page-derived marker",
        answer.includes("XYZZY-PLUGH-42"));

      // ---- requirements 3 + 4: close tab, session appears in history ----
      console.log("\nTab close -> SQLite -> history (requirements 3, 4)");
      const first = (await driver.getAllWindowHandles())[0];
      await driver.switchTo().newWindow("tab");
      const fresh = await driver.getWindowHandle();
      await driver.switchTo().window(first);
      await driver.close(); // fires tabs.onRemoved -> flushSession
      await driver.switchTo().window(fresh);
      await driver.sleep(1500); // let the flush + IDB persist finish

      await driver.get(TEST_PAGE);
      await clickToolbarButton(driver);
      await driver.sleep(500);
      await inPanel(driver, `(r) => r.getElementById("histbtn").click()`);
      await driver.wait(async () =>
        inPanel(driver, `(r) => r.querySelectorAll(".sessitem").length > 0`), 5000);

      check("closed session listed with metadata",
        await inPanel(driver, `(r) => {
          const item = r.querySelector(".sessitem");
          return item.querySelector(".stitle").textContent === "E2E Fixture" &&
                 /1 page\\(s\\) · 2 message\\(s\\)/.test(
                   item.querySelector(".smeta").textContent);
        }`));

      await inPanel(driver, `(r) => r.querySelector(".sessitem").click()`);
      await driver.wait(async () =>
        inPanel(driver, `(r) => r.querySelectorAll(".histpage").length > 0`), 5000);
      check("session detail shows page url + conversation",
        await inPanel(driver, `(r) => {
          const p = r.querySelector(".histpage");
          const userMsg = p.querySelector(".msg.user .body").textContent;
          const botMsg = p.querySelector(".msg.bot .body").textContent;
          return p.querySelector(".purl").textContent.startsWith("data:text/html") &&
                 userMsg.includes("magic marker") && botMsg.includes("XYZZY-PLUGH-42");
        }`));
    }
  } finally {
    await driver.quit();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
