import express from "express";
import archiver from "archiver";
import puppeteer from "puppeteer-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import dotenv from "dotenv";
import { isMailboxDateInRange, resolveDateRange } from "./date-range.js";
import { normalizeMailboxImageRecords } from "./mailbox-items.js";
import { collectMailboxCardsUntilStable } from "./mailbox-scroll.js";

dotenv.config();

puppeteer.use(StealthPlugin());

const app = express();
const PORT = process.env.PORT || 8080;

// Serve the browser interface from the same origin as the download route.
app.use(express.static("public", { index: "index.html" }));
app.get("/health", (_req, res) => res.status(200).json({ status: "ok" }));

const USERNAME = process.env.USERNAME_APP;
const PASSWORD = process.env.PASSWORD_APP;
const LOGIN_URL = "https://my.ipostal1.com/login";
const MAILBOX_URL = process.env.MAILBOX_URL
  || "https://my.ipostal1.com/mailbox/3001704";

if (!USERNAME || !PASSWORD) {
  throw new Error("Missing USERNAME or PASSWORD env vars");
}

/* ---------- UTILS ---------- */

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function scrollMailboxStep(page) {
  return page.evaluate(() => {
    const cardSelector = "article.mail-item-card, article[data-mail-id], article[data-mail-item-id]";
    const firstCard = document.querySelector(cardSelector);
    const documentScroller = document.scrollingElement || document.documentElement;
    let scroller = null;

    for (let element = firstCard?.parentElement; element && element !== document.documentElement; element = element.parentElement) {
      const style = window.getComputedStyle(element);
      const canScrollVertically = /(auto|scroll|overlay|hidden)/.test(style.overflowY)
        && element.scrollHeight > element.clientHeight + 2;
      if (canScrollVertically) {
        scroller = element;
        break;
      }
    }

    const isWindowScroller = !scroller
      || scroller === document.body
      || scroller === document.documentElement
      || scroller === documentScroller;
    if (isWindowScroller) scroller = documentScroller;

    const top = isWindowScroller
      ? Math.max(window.scrollY || 0, documentScroller.scrollTop || 0)
      : scroller.scrollTop;
    const height = isWindowScroller
      ? Math.max(documentScroller.scrollHeight, document.body?.scrollHeight || 0)
      : scroller.scrollHeight;
    const viewport = isWindowScroller ? (window.innerHeight || documentScroller.clientHeight) : scroller.clientHeight;
    const bottomTolerance = Math.max(2, Math.floor(viewport * 0.02));
    const atBottom = top + viewport >= height - bottomTolerance;
    let moved = false;

    if (!atBottom && viewport > 0) {
      const nextTop = Math.min(height - viewport, top + Math.max(300, Math.floor(viewport * 0.75)));
      if (isWindowScroller) window.scrollTo(0, nextTop);
      else scroller.scrollTop = nextTop;
      moved = nextTop > top;
    }

    return { atBottom, moved, top, height, viewport };
  });
}


async function typeLikeHuman(page, field, text) {
  // The login form has changed IDs over time. Locate fields by semantic type
  // and attributes rather than relying on #username/#password selectors.
  const handle = await page.waitForFunction((kind) => {
    const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    const inputs = Array.from(document.querySelectorAll("input")).filter(visible);
    if (kind === "password") return inputs.find((el) => el.type === "password") || null;

    const score = (el) => {
      const attrs = `${el.id} ${el.name} ${el.autocomplete} ${el.placeholder} ${el.getAttribute("aria-label") || ""}`.toLowerCase();
      if (el.type === "hidden" || el.type === "password" || el.disabled) return -1;
      if (/user(name)?|e-?mail|login|account/.test(attrs)) return 4;
      if (el.type === "email") return 3;
      if (el.type === "text") return 2;
      return 0;
    };
    return inputs.map((el) => ({ el, score: score(el) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)[0]?.el || null;
  }, { timeout: 20000 }, field);

  const input = handle.asElement();
  if (!input) throw new Error(`Could not find visible iPostal ${field} field`);
  await input.click({ clickCount: 3 });
  await page.keyboard.press("Backspace");
  await sleep(300);
  await input.type(String(text), { delay: 70 + Math.random() * 80 });
  await input.evaluate((el) => {
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await handle.dispose();
}

/* ---------- CORE SCRAPER ---------- */

async function scrapeMailbox(page, archive, dateRange) {

  // Use domcontentloaded -- networkidle2 never fires behind Cloudflare
  // iPostal's SPA boot is flaky behind Cloudflare: the API host can answer an
  // interstitial 403 for a moment, which leaves Nuxt on its "Something went
  // wrong" shell with no fields. Retry the boot instead of failing the run.
  const shellUp = () => page.waitForFunction(() => {
    const hasPortalShell = document.querySelector("#locations-selector-btn, #inbox-btn");
    const hasPasswordField = document.querySelector('input[type="password"]');
    return !!hasPortalShell && !hasPasswordField;
  }, { timeout: 10000 }).then(() => true).catch(() => false);

  // Warm path: the persisted profile usually still holds a valid session, so
  // try the mailbox before paying for a login round trip.
  await page.goto(MAILBOX_URL, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
  await sleep(2000);
  const alreadyIn = await shellUp();

  const bootOnce = async () => {
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 20000 });
    await page.waitForFunction(() => {
      const title = document.querySelector("title");
      return title && !title.textContent.includes("Just a moment");
    }, { timeout: 12000 }).catch(() => {
      console.log("Cloudflare check timed out, proceeding anyway");
    });
    // The SPA can land on its own error shell ("Something went wrong loading
    // this page") when a bootstrap API call is challenged. That page offers a
    // "Try again" action which retries in place, so use it before reloading.
    for (let i = 0; i < 8; i++) {
      const state = await page.evaluate(() => {
        const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
        const inputs = Array.from(document.querySelectorAll("input")).filter(visible);
        if (inputs.some((el) => el.type === "password")) return "ready";
        if (/something went wrong/i.test(document.body?.innerText || "")) return "error";
        return "loading";
      }).catch(() => "loading");

      if (state === "ready") return true;
      if (state === "error") {
        const retried = await page.evaluate(() => {
          const el = Array.from(document.querySelectorAll("button, a, [role=button]"))
            .find((e) => /try again|retry/i.test(e.innerText || ""));
          if (!el) return false;
          el.click();
          return true;
        }).catch(() => false);
        console.log(retried ? "SPA error shell, clicked Try again" : "SPA error shell, reloading");
        if (!retried) await page.reload({ waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
        await sleep(2500);
        continue;
      }
      await sleep(1500);
    }
    return false;
  };

  const loginOnce = async () => {
  let booted = false;
  for (let attempt = 1; attempt <= 3 && !booted; attempt++) {
    try {
      booted = await bootOnce();
    } catch (err) {
      console.log(`Login page boot attempt ${attempt} failed: ${err.message}`);
    }
    if (!booted) {
      console.log(`Login page did not render fields (attempt ${attempt}/3), reloading`);
      await sleep(2000);
    }
  }
  if (!booted) throw new Error("iPostal login page never rendered input fields");

  // The form hydrates late: an early input exists before Nuxt has wired the
  // component, and anything typed then is thrown away when it re-renders. Only
  // type once BOTH fields exist, then verify the values actually stuck.
  let filled = false;
  for (let attempt = 1; attempt <= 3 && !filled; attempt++) {
    await page.waitForFunction(() => {
      const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
      const inputs = Array.from(document.querySelectorAll("input")).filter(visible);
      return inputs.some((el) => el.type === "password") && inputs.some((el) => el.type !== "password");
    }, { timeout: 30000 });

    await typeLikeHuman(page, "username", USERNAME);
    await typeLikeHuman(page, "password", PASSWORD);

    filled = await page.evaluate(() => {
      const password = document.querySelector('input[type="password"]');
      const username = Array.from(document.querySelectorAll("input"))
        .find((el) => el.type !== "password" && /user|email|login|account/i.test(`${el.id} ${el.name} ${el.autocomplete}`));
      return !!password?.value && !!username?.value;
    });
    if (!filled) {
      console.log(`Login fields did not keep their values (attempt ${attempt}/3), retrying`);
      await sleep(2500);
    }
  }
  if (!filled) throw new Error("Could not fill the iPostal login form");

  // Prefer the password field's own form, independent of button markup. If the
  // site renders a form-less control, click its accessible login action.
  const submitted = await page.evaluate(() => {
    const password = document.querySelector('input[type="password"]');
    const form = password?.form || password?.closest("form");
    if (form) {
      form.requestSubmit();
      return "form";
    }

    const selector = 'button, input[type="submit"], [role="button"], a[href], [tabindex="0"]';
    const candidates = Array.from(document.querySelectorAll(selector));
    const submit = candidates.find((el) => {
      const label = `${el.innerText || ""} ${el.value || ""} ${el.getAttribute("aria-label") || ""}`;
      return !el.disabled && /log\s*in|sign\s*in|continue/i.test(label);
    });
    if (submit) {
      submit.click();
      return "click";
    }
    return "enter";
  });
  if (submitted === "enter") {
    await page.focus('input[type="password"]');
    await page.keyboard.press("Enter");
  }

  // Wait for the authenticated portal shell, not an arbitrary URL transition.
  // iPostal completes login asynchronously and can keep a stale page title.
  await page.waitForFunction(() => {
    const hasPortalShell = document.querySelector("#locations-selector-btn, #inbox-btn");
    const hasPasswordField = document.querySelector('input[type="password"]');
    return !!hasPortalShell && !hasPasswordField;
  }, { timeout: 18000 });

  };

  // Three full login attempts: a submit that silently does nothing (stale
  // hydration, re-rendered form) costs 60s, so retry instead of failing.
  // Cloudflare drops the origin connection at ~100s, so the whole login must
  // fit in a hard budget: attempts are cheap once each step is bounded.
  if (!alreadyIn) {
  const deadline = Date.now() + 70000;
  let loggedIn = false;
  for (let attempt = 1; attempt <= 3 && !loggedIn; attempt++) {
    try {
      await loginOnce();
      loggedIn = true;
    } catch (err) {
      console.log(`Login attempt ${attempt}/3 failed: ${err.message}`);
      if (Date.now() > deadline) {
        console.log("Login deadline reached, giving up on further attempts");
        break;
      }
      await sleep(1500);
    }
  }
  if (!loggedIn) throw new Error("iPostal login did not reach the mailbox");
  } else {
    console.log("Reused existing iPostal session");
  }

  // Keep the authenticated SPA session intact when login already landed on the
  // requested mailbox. Only navigate if the current route differs.
  const targetMailbox = new URL(MAILBOX_URL);
  const currentMailbox = new URL(page.url());
  if (currentMailbox.hostname !== targetMailbox.hostname
      || currentMailbox.pathname !== targetMailbox.pathname) {
    await page.goto(MAILBOX_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
  }

  console.log("Mailbox loaded —", page.url());

  // iPostal now renders each message as a mail-item card. Read the card's
  // thumbnail and received date directly instead of assuming a specific API URL.
  await page.waitForSelector(
    "article.mail-item-card, article[data-mail-id], article[data-mail-item-id]",
    { timeout: 20000 }
  ).catch(() => {});

  const readCards = () => page.evaluate(() => {
    const elements = Array.from(document.querySelectorAll(
      "article.mail-item-card, article[data-mail-id], article[data-mail-item-id]"
    ));

    return elements.map((card) => ({
      id: card.id || card.getAttribute("data-mail-id") || card.getAttribute("data-mail-item-id"),
      received: card.querySelector(".received-date")?.innerText?.trim() || null,
      status: card.getAttribute("data-mail-status") || null,
      fingerprint: card.innerText?.trim() || null,
      images: Array.from(card.querySelectorAll("img.item-img, img.item-images"))
        .map((image) => image.currentSrc || image.src || image.getAttribute("data-src"))
        .filter(Boolean),
    }));
  });

  let cards = await readCards();
  if (cards.length === 0) {
    // The portal can load the mailbox shell before activating the Inbox tab.
    const inboxButton = await page.$("#inbox-btn");
    if (inboxButton) {
      await inboxButton.click();
      await page.waitForSelector(
        "article.mail-item-card, article[data-mail-id], article[data-mail-item-id]",
        { timeout: 15000 }
      ).catch(() => {});
      cards = await readCards();
    }
  }

  if (cards.length > 0) {
    let scrollSteps = 0;
    cards = await collectMailboxCardsUntilStable({
      readCards,
      scroll: async () => {
        const state = await scrollMailboxStep(page);
        if (state.moved) scrollSteps += 1;
        return state;
      },
      wait: () => sleep(750),
      stableBottomPasses: 3,
      maxPasses: 500,
    });
    console.log("Collected", cards.length, "unique mail cards after", scrollSteps, "scroll steps");
  }

  const imageRecords = normalizeMailboxImageRecords(cards);

  if (imageRecords.length === 0) {
    console.log("No mail item images found; visible cards:", cards.length);
    archive.append(
      cards.length
        ? `Found ${cards.length} mail item card(s), but none had a downloadable image.`
        : "No mail items found.",
      { name: "empty.txt" }
    );
    return;
  }

  console.log("Found mailbox images:", imageRecords.length, "across", cards.length, "mail cards");

  // Fetch in parallel batches inside the page: one CDP round trip per image was
  // ~1.7s, which alone blew past Cloudflare's 100s origin timeout.
  const pending = imageRecords.filter(({ received }) => !dateRange || (received && isMailboxDateInRange(received, dateRange)));
  const BATCH_SIZE = 8;

  for (let start = 0; start < pending.length; start += BATCH_SIZE) {
    const batch = pending.slice(start, start + BATCH_SIZE);

    const results = await page.evaluate(async (items) => {
      const toBase64 = async (url) => {
        const res = await fetch(url, { credentials: "include" });
        if (!res.ok) throw new Error("Fetch failed: " + res.status);
        const bytes = new Uint8Array(await (await res.blob()).arrayBuffer());
        let binary = "";
        const CHUNK = 0x8000;
        for (let i = 0; i < bytes.length; i += CHUNK) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
        }
        return btoa(binary);
      };

      return Promise.all(items.map(async (item) => {
        try {
          return { id: item.id, b64: await toBase64(item.url) };
        } catch (err) {
          return { id: item.id, error: err.message };
        }
      }));
    }, batch);

    for (const { id, b64, error } of results) {
      if (error) {
        console.log("Failed:", id, error);
        continue;
      }
      const record = batch.find((item) => item.id === id);
      const extension = /\.([a-z0-9]{2,5})$/i.exec(new URL(record.url, MAILBOX_URL).pathname)?.[1] || "jpg";
      archive.append(Buffer.from(b64, "base64"), { name: `${id}.${extension}` });
    }
    console.log(`Downloaded batch ${start / BATCH_SIZE + 1}: ${results.length} item(s)`);
  }
}

/* ---------- ONE SCRAPE AT A TIME ---------- */
/* Every request drives the same Chromium profile, and two concurrent browsers
   fight over its SingletonLock and knock the iPostal session out. Requests that
   arrive mid-scrape wait their turn with the keep-alive placeholder already on
   the wire, then run in order. */
let runningScrapes = 0;
const scrapeWaiters = [];

function acquireScrapeSlot() {
  if (runningScrapes === 0) {
    runningScrapes = 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => scrapeWaiters.push(resolve));
}

function releaseScrapeSlot() {
  const next = scrapeWaiters.shift();
  if (next) next();
  else runningScrapes = 0;
}

/* ---------- API ROUTE ---------- */

app.get("/mailbox", async (req, res) => {

  let browser;
  let dateRange;
  let archive;
  let slotHeld = false;

  try {
    const hasDateQuery = ["start_date", "end_date", "startDate", "endDate", "from", "to"]
      .some((key) => req.query[key] !== undefined);
    const downloadAll = req.query.all === "true" || req.query.date === "all";

    if (!downloadAll) {
      dateRange = resolveDateRange(req.query);
    }

    const filename = downloadAll
      ? "mailbox_all.zip"
      : !hasDateQuery
      ? "mailbox_today.zip"
      : dateRange.start === dateRange.end
      ? `mailbox_${dateRange.start}.zip`
      : `mailbox_${dateRange.start}_to_${dateRange.end}.zip`;

    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename=${filename}`
    );

    archive = archiver("zip", { zlib: { level: 9 } });
    archive.pipe(res);

    // A scrape takes ~100s. Cloudflare closes a proxied origin at 100s if no
    // body byte has arrived yet, so push the zip header and a placeholder file
    // immediately to keep the connection alive while the browser works.
    archive.append("Scrape in progress. Mail images follow this file.\n", { name: "_preparing.txt" });
    archive.flush ? archive.flush() : null;

    await acquireScrapeSlot();
    slotHeld = true;

    const chromePath = process.env.PUPPETEER_EXECUTABLE_PATH
      || "/mnt/HC_Volume_105739285/playwright/chromium-1223/chrome-linux/chrome";

    browser = await puppeteer.launch({
      headless: process.env.HEADLESS === "false" ? false : "new",
      executablePath: chromePath,
      userDataDir: process.env.BROWSER_PROFILE_DIR || undefined,
      timeout: 60000,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
        "--disable-gpu",
        "--window-size=1440,1000"
      ]
    });

    const page = await browser.newPage();

    await page.setViewport({ width: 1366, height: 768 });

    await scrapeMailbox(page, archive, dateRange);

    await archive.finalize();

  } catch (err) {

    console.error(err);

    if (!res.headersSent) {
      const isBadDateRequest = /Dates must use|Invalid date:|start date cannot be after/i.test(err.message);
      res.status(isBadDateRequest ? 400 : 500).send(err.toString());
    } else {
      // Headers already went out with the keep-alive placeholder, so close the
      // stream instead of leaving the client (and Cloudflare) hanging.
      if (archive) archive.abort();
      res.end();
    }

  } finally {

    if (browser) await browser.close().catch(() => {});
    if (slotHeld) releaseScrapeSlot();
  }

});

/* ---------- START SERVER ---------- */

app.listen(PORT, "0.0.0.0", () => {
  console.log("Server running on port", PORT);
});