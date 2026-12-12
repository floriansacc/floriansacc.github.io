// Exports the portfolio as one PDF per language.
//
// Usage:
//   npm run pdf          -> every language
//   npm run pdf:ko       -> Korean only (same for :en / :fr)
//   node scripts/export-pdf.mjs ko en
//
// Builds the site, serves it with `vite preview`, renders the home page and
// every project page in headless Chrome, then prints them as a single document
// (one print keeps images embedded once, so the file stays small).
// Output: pdf/portfolio_<lang>.pdf (git-ignored).
// Requires Node 22+ (global WebSocket) and Google Chrome. Set CHROME_PATH if
// Chrome is not in its default macOS location.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build, preview } from "vite";

const root = resolve(import.meta.dirname, "..");
const outDir = join(root, "pdf");
const supportedLanguages = ["ko", "en", "fr"];
const pages = [
  "/",
  "/project/smile",
  "/project/place",
  "/project/naro",
  "/project/weather",
];
const chromePath =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const debugPort = 9333;

// 1100 CSS px wide keeps the desktop (lg) layout; the height keeps the A4 ratio.
const paperWidth = 1100 / 96;
const paperHeight = (1100 * Math.SQRT2) / 96;

const requested = process.argv.slice(2);
const languages = requested.length > 0 ? requested : supportedLanguages;
const unknown = languages.filter((lang) => !supportedLanguages.includes(lang));
if (unknown.length > 0) {
  console.error(
    `Unknown language: ${unknown.join(", ")} (use ${supportedLanguages.join(", ")})`,
  );
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getPageSocketUrl() {
  for (let i = 0; i < 50; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const page = (await response.json()).find((t) => t.type === "page");
      if (page !== undefined) {
        return page.webSocketDebuggerUrl;
      }
    } catch {
      // Chrome is still starting.
    }
    await sleep(200);
  }
  throw new Error("Chrome did not start");
}

// Minimal Chrome DevTools Protocol client.
function connect(url) {
  const ws = new WebSocket(url);
  let lastId = 0;
  const pending = new Map();
  const waiters = new Map();

  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error !== undefined) {
        reject(new Error(message.error.message));
      } else {
        resolve(message.result);
      }
    } else if (message.method !== undefined && waiters.has(message.method)) {
      waiters.get(message.method)();
      waiters.delete(message.method);
    }
  };

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      lastId += 1;
      pending.set(lastId, { resolve, reject });
      ws.send(JSON.stringify({ id: lastId, method, params }));
    });
  const waitFor = (method) =>
    new Promise((resolve) => waiters.set(method, resolve));

  return new Promise((resolve) => {
    ws.onopen = () => resolve({ send, waitFor, close: () => ws.close() });
  });
}

async function exportLanguage(cdp, baseUrl, lang) {
  const evaluate = async (expression) => {
    const { result } = await cdp.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    return result.value;
  };
  const navigate = async (path) => {
    const loaded = cdp.waitFor("Page.loadEventFired");
    await cdp.send("Page.navigate", { url: `${baseUrl}${path}` });
    await loaded;
    await evaluate("document.fonts.ready.then(() => true)");
    // Let images and Vue rendering settle.
    await sleep(1500);
  };

  // The site reads its language and theme from localStorage on load.
  await navigate("/");
  await evaluate(
    `localStorage.setItem("lang", "${lang}"); localStorage.setItem("theme", "light");`,
  );

  const parts = [];
  for (const path of pages) {
    await navigate(path);
    parts.push(await evaluate('document.getElementById("app").innerHTML'));
  }

  await navigate("/");
  await evaluate(`(() => {
    const app = document.getElementById("app");
    app.innerHTML = ${JSON.stringify(parts)}
      .map((html, i) => \`<div style="\${i > 0 ? "break-before: page;" : ""}">\${html}</div>\`)
      .join("");
    // Keep the contact footer only at the end of the document.
    [...app.children].slice(0, -1).forEach((part) => {
      part.querySelector("main")?.lastElementChild?.remove();
    });
    return Promise.all(
      [...document.images].map((img) =>
        img.complete
          ? null
          : new Promise((r) => {
              img.onload = r;
              img.onerror = r;
            }),
      ),
    );
  })()`);
  await sleep(1000);

  const { data } = await cdp.send("Page.printToPDF", {
    paperWidth,
    paperHeight,
    marginTop: 0,
    marginBottom: 0,
    marginLeft: 0,
    marginRight: 0,
    printBackground: true,
  });
  const file = join(outDir, `portfolio_${lang}.pdf`);
  writeFileSync(file, Buffer.from(data, "base64"));
  console.log(`wrote ${file}`);
}

await build({ root, logLevel: "warn" });
const server = await preview({ root, preview: { port: 4179 } });
const baseUrl = server.resolvedUrls.local[0].replace(/\/$/, "");

const profileDir = mkdtempSync(join(tmpdir(), "portfolio-pdf-"));
const chrome = spawn(
  chromePath,
  [
    "--headless",
    "--disable-gpu",
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profileDir}`,
    "about:blank",
  ],
  { stdio: "ignore" },
);

try {
  mkdirSync(outDir, { recursive: true });
  const cdp = await connect(await getPageSocketUrl());
  await cdp.send("Page.enable");
  for (const lang of languages) {
    await exportLanguage(cdp, baseUrl, lang);
  }
  cdp.close();
} finally {
  const exited = new Promise((r) => chrome.once("exit", r));
  chrome.kill();
  await exited;
  await server.close();
  rmSync(profileDir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  });
}
