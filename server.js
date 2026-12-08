// server.js
//
// Screenshots of web pages, for Open Graph images. One shared Chrome serves
// every request; each request gets its own browser context, which is closed
// whatever happens, so a page that fails or hangs can't leave Chrome running.
// Only public http(s) addresses are loaded, for the page and everything it
// pulls in, so the service can't be used to look inside the server it runs on.

const express = require("express");
const puppeteer = require("puppeteer");
const NodeCache = require("node-cache");
const cors = require("cors");
const dns = require("node:dns/promises");
const net = require("node:net");

const port = Number(process.env.PORT || 3000);
// How long a page gets to go quiet before the screenshot is taken anyway.
const PAGE_TIMEOUT = 15_000;
// A render that takes longer than this means Chrome is stuck: it's restarted.
const RENDER_DEADLINE = 45_000;
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 2);
const MAX_WAITING = 20;
// Optional: a comma-separated list of hosts to allow (subdomains included),
// e.g. "quartzo.studio,bukvalno.com". Unset, any public address is allowed.
const ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS || "")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);

const app = express();
app.use(cors());

const cache = new NodeCache({ stdTTL: 600 });
const inFlight = new Map();

const getCacheKey = (url, width, height, dpi) => [url, width, height, dpi].join("|");

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// --- Addresses ------------------------------------------------------------

const privateRanges = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT, Tailscale
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // Docker networks
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
]) {
  privateRanges.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
]) {
  privateRanges.addSubnet(address, prefix, "ipv6");
}

function isPrivateAddress(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return privateRanges.check(mapped[1], "ipv4");
  const family = net.isIP(address);
  if (family === 4) return privateRanges.check(address, "ipv4");
  if (family === 6) return privateRanges.check(address, "ipv6");
  return true;
}

const hostChecks = new NodeCache({ stdTTL: 60 });

/** "public" when a host resolves only to public addresses, "private" when any is internal, "unknown" when it doesn't resolve. */
async function hostStatus(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIP(host)) return isPrivateAddress(host) ? "private" : "public";
  const known = hostChecks.get(host);
  if (known !== undefined) return known;
  let status = "unknown";
  try {
    const addresses = await dns.lookup(host, { all: true, verbatim: true });
    if (addresses.length) status = addresses.some((a) => isPrivateAddress(a.address)) ? "private" : "public";
  } catch {
    status = "unknown";
  }
  hostChecks.set(host, status);
  return status;
}

function isAllowedHost(hostname) {
  if (!ALLOWED_HOSTS.length) return true;
  const host = hostname.toLowerCase();
  return ALLOWED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

async function checkPageUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new HttpError(400, "A valid URL is required, with http:// or https://");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new HttpError(400, "Only http:// and https:// URLs are supported");
  }
  if (!isAllowedHost(url.hostname)) throw new HttpError(403, "This host isn't allowed");
  const status = await hostStatus(url.hostname);
  if (status === "unknown") throw new HttpError(502, `Couldn't find ${url.hostname}`);
  if (status === "private") throw new HttpError(403, "Only public addresses can be captured");
  return url.href;
}

/** Every request a page makes (redirects, images, scripts) goes through the same check. */
async function guardRequest(request) {
  if (request.isInterceptResolutionHandled()) return;
  let allowed = false;
  try {
    const url = new URL(request.url());
    if (url.protocol === "data:" || url.protocol === "blob:") allowed = true;
    else if (url.protocol === "http:" || url.protocol === "https:") {
      allowed = (await hostStatus(url.hostname)) === "public";
    }
  } catch {
    allowed = false;
  }
  if (request.isInterceptResolutionHandled()) return;
  try {
    if (allowed) await request.continue();
    else await request.abort("blockedbyclient");
  } catch {
    // The page closed while we were checking: nothing left to answer.
  }
}

// --- Chrome ---------------------------------------------------------------

let browserPromise = null;

function getBrowser() {
  if (!browserPromise) {
    browserPromise = puppeteer
      .launch({
        headless: true,
        protocolTimeout: 30_000,
        args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
      })
      .then((browser) => {
        browser.on("disconnected", () => {
          browserPromise = null;
        });
        return browser;
      })
      .catch((error) => {
        browserPromise = null;
        throw error;
      });
  }
  return browserPromise;
}

/** Kills Chrome outright; the next request starts a fresh one. */
async function resetBrowser() {
  const pending = browserPromise;
  browserPromise = null;
  if (!pending) return;
  try {
    const browser = await pending;
    browser.process()?.kill("SIGKILL");
    await browser.close().catch(() => {});
  } catch {
    // It never started; nothing to kill.
  }
}

// --- Rendering ------------------------------------------------------------

let active = 0;
const waiting = [];

function acquireSlot() {
  if (active < MAX_CONCURRENT) {
    active++;
    return Promise.resolve();
  }
  if (waiting.length >= MAX_WAITING) throw new HttpError(503, "Busy, try again shortly");
  return new Promise((resolve) => waiting.push(resolve));
}

function releaseSlot() {
  const next = waiting.shift();
  // The slot passes straight to the next request in line.
  if (next) next();
  else active--;
}

async function render(url, viewport) {
  const browser = await getBrowser();
  const context = await browser.createBrowserContext();
  try {
    const page = await context.newPage();
    await page.setViewport(viewport);
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      guardRequest(request);
    });
    page.setDefaultTimeout(PAGE_TIMEOUT);

    console.info("Generating screenshot for", url);
    try {
      await page.goto(url, { waitUntil: "networkidle0", timeout: PAGE_TIMEOUT });
    } catch (error) {
      // A page that never goes quiet (analytics, long polling) has still drawn itself.
      if (error.name !== "TimeoutError") throw new HttpError(502, `Couldn't load the page: ${error.message}`);
    }
    return Buffer.from(await page.screenshot());
  } finally {
    await context.close().catch(() => {});
  }
}

async function renderWithDeadline(url, viewport) {
  await acquireSlot();
  let timer;
  try {
    return await Promise.race([
      render(url, viewport),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          resetBrowser();
          reject(new HttpError(504, "The page took too long to capture"));
        }, RENDER_DEADLINE);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    releaseSlot();
  }
}

const toInt = (value, fallback, min, max) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

app.get("/", async (req, res) => {
  try {
    if (!req.query.url || typeof req.query.url !== "string") {
      throw new HttpError(400, "A valid URL is required");
    }
    const viewport = {
      width: toInt(req.query.width, 1280, 100, 3840),
      height: toInt(req.query.height, 800, 100, 3840),
      deviceScaleFactor: toInt(req.query.dpi, 1, 1, 3),
    };
    const url = await checkPageUrl(req.query.url);
    const cacheKey = getCacheKey(url, viewport.width, viewport.height, viewport.deviceScaleFactor);

    let screenshot = cache.get(cacheKey);
    if (!screenshot) {
      // Crawlers often ask for the same image at once: they share one render.
      let job = inFlight.get(cacheKey);
      if (!job) {
        job = renderWithDeadline(url, viewport).finally(() => inFlight.delete(cacheKey));
        inFlight.set(cacheKey, job);
      }
      screenshot = await job;
      cache.set(cacheKey, screenshot);
    }

    res.set("Content-Type", "image/png").set("Cache-Control", "public, max-age=600").send(screenshot);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    if (status >= 500) console.error(`[${status}]`, req.query.url, "-", error.message);
    if (!res.headersSent) {
      res.status(status).json({ error: status === 500 ? "Failed to capture screenshot" : error.message });
    }
  }
});

app.get("/healthz", (req, res) => res.json({ ok: true }));

if (require.main === module) {
  const server = app.listen(port, () => {
    console.info(`Server is running on http://localhost:${port}`);
  });

  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, async () => {
      server.close();
      await resetBrowser();
      process.exit(0);
    });
  }
}

module.exports = { app, checkPageUrl, guardRequest, hostStatus };
