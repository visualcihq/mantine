// Screenshots every Storybook story, from storybook-static/ when it exists,
// otherwise from a Storybook dev server already running on port 6006.
// Screenshots every Storybook story (light theme) into visualci-out/.
// The clock is fixed and Math.random seeded so pickers and generated data
// render the same on every run.
import {createServer} from "node:http";
import {readFileSync, writeFileSync, existsSync, mkdirSync, statSync} from "node:fs";
import {join, extname} from "node:path";
import {chromium} from "playwright-core";

const root = "storybook-static";
const types = {".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".woff": "font/woff", ".jpg": "image/jpeg", ".webp": "image/webp", ".mp4": "video/mp4"};
const base = "http://localhost:6006";
const server = !existsSync(root) ? null : createServer((req, res) => {
  let file = join(root, decodeURIComponent(new URL(req.url, "http://x").pathname));
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  if (!existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, {"content-type": types[extname(file)] || "application/octet-stream", "cache-control": "max-age=86400"}).end(readFileSync(file));
}).listen(6006);

console.log("fetching index.json");
const index = await (await fetch(`${base}/index.json`, {signal: AbortSignal.timeout(30000)})).json();
// Stories that show the live clock, a running timer or the runner's network
// state differ on every run, so they are left out.
const live = (e) => /(^|\/)useNetwork$/.test(e.title) || (/(^|\/)useInterval$/.test(e.title) && e.name === "Auto Invoke") || (/(^|\/)Stat$/.test(e.title) && e.name === "Countdown") || (/(^|\/)Carousel$/.test(e.title) && e.name === "Auto Play");
const stories = Object.values(index.entries).filter((e) => e.type === "story" && !live(e)).sort((a, b) => a.id.localeCompare(b.id));
console.log(`${stories.length} stories (${Object.values(index.entries).filter((e) => e.type === "story" && live(e)).length} live ones left out)`);
mkdirSync("visualci-out", {recursive: true});

// Flags for deterministic rendering (as used by screenshot-testing tools).
const browser = await chromium.launch({
  executablePath: "/usr/bin/google-chrome",
  args: ["--disable-partial-raster", "--run-all-compositor-stages-before-draw", "--disable-checker-imaging", "--disable-threaded-animation", "--disable-threaded-scrolling", "--force-color-profile=srgb", "--font-render-hinting=none", "--disable-lcd-text"],
});
const context = await browser.newContext({viewport: {width: 1024, height: 768}, deviceScaleFactor: 1, reducedMotion: "reduce", locale: "en-US", timezoneId: "UTC"});
await context.addInitScript(() => {
  document.addEventListener("DOMContentLoaded", () => {
    const style = document.createElement("style");
    style.textContent = "*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}";
    document.head.append(style);
  });
  let seed = 42;
  Math.random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
});
await context.route("**/*", (route) => (/^http:\/\/(localhost|127\.0\.0\.1):6006\//.test(route.request().url()) || route.request().url().startsWith("data:") ? route.continue() : route.abort()));

await context.clock.setFixedTime(new Date("2026-01-15T10:00:00Z"));

let done = 0, failed = 0, unstable = 0;
const WORKERS = 6;
// Each worker loads Storybook once and then switches stories through its
// channel, which is far faster than reloading the preview for every story.
async function open(page, id) {
  await page.goto(`${base}/iframe.html?id=${id}&viewMode=story`, {waitUntil: "load", timeout: 60000});
  await page.waitForFunction(() => window.__STORYBOOK_ADDONS_CHANNEL__, null, {timeout: 60000});
  await page.waitForSelector("#storybook-root > *", {timeout: 15000}).catch(() => {});
}

function render(page, id) {
  return page.evaluate(
    (id) =>
      new Promise((resolve) => {
        const channel = window.__STORYBOOK_ADDONS_CHANNEL__;
        const events = ["storyRendered", "storyErrored", "storyThrewException", "storyMissing"];
        const finish = (result) => () => {
          for (const event of events) channel.off(event, handlers[event]);
          clearTimeout(timer);
          resolve(result);
        };
        const handlers = Object.fromEntries(events.map((e) => [e, finish(e === "storyRendered" ? "ok" : e)]));
        for (const event of events) channel.on(event, handlers[event]);
        const timer = setTimeout(finish("timeout"), 15000);
        channel.emit("setCurrentStory", {storyId: id, viewMode: "story"});
      }),
    id
  );
}

async function worker(n) {
  // A fixed slice per worker, so every run renders the same sequence on each page.
  const queue = stories.filter((_, i) => i % WORKERS === n);
  const page = await context.newPage();
  let loaded = false;
  for (let story; (story = queue.shift()); ) {
    try {
      let result;
      if (!loaded) {
        await open(page, story.id);
        loaded = true;
        result = "ok";
      } else {
        result = await render(page, story.id);
      }
      if (result !== "ok") {
        await open(page, story.id);
      }
      await page.evaluate(() => document.fonts.ready);
      // SVG (SMIL) animations ignore CSS: pause them at their start.
      await page.evaluate(() => document.querySelectorAll("svg").forEach((svg) => { svg.pauseAnimations?.(); svg.setCurrentTime?.(0); }));
      await page.waitForTimeout(250);
      const name = `${story.title.replace(/[^A-Za-z0-9/_-]+/g, "-")}/${story.name.replace(/[^A-Za-z0-9_-]+/g, "-")}.png`;
      mkdirSync(join("visualci-out", name, ".."), {recursive: true});
      // Like Playwright's toHaveScreenshot: capture until two shots in a row match,
      // which rules out late paints and stale tiles in full-page captures.
      const shot = () => page.screenshot({fullPage: true, animations: "disabled", caret: "hide"});
      let previous = await shot();
      for (let attempt = 0; attempt < 5; attempt++) {
        await page.waitForTimeout(150);
        const current = await shot();
        if (current.equals(previous)) break;
        previous = current;
        unstable++;
      }
      writeFileSync(join("visualci-out", name), previous);
    } catch (error) {
      failed++;
      loaded = false;
      console.log(`failed ${story.id}: ${error.message.split("\n")[0]}`);
    }
    if (++done % 250 === 0) console.log(`${done}/${stories.length}`);
  }
  await page.close();
}
await Promise.all(Array.from({length: WORKERS}, (_, n) => worker(n)));
await browser.close();
server?.close();
console.log(`shot ${done - failed} stories, ${failed} failed, ${unstable} extra captures until two matched`);
