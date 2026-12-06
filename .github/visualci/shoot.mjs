// Screenshots every Storybook story, from storybook-static/ when it exists,
// otherwise from a Storybook dev server already running on port 6006.
// Screenshots every Storybook story (light theme) into visualci-out/.
// The clock is fixed and Math.random seeded so pickers and generated data
// render the same on every run.
import {createServer} from "node:http";
import {readFileSync, existsSync, mkdirSync, statSync} from "node:fs";
import {join, extname} from "node:path";
import {chromium} from "playwright-core";

const root = "storybook-static";
const types = {".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".woff": "font/woff", ".jpg": "image/jpeg", ".webp": "image/webp", ".mp4": "video/mp4"};
const base = "http://localhost:6006";
const server = !existsSync(root) ? null : createServer((req, res) => {
  let file = join(root, decodeURIComponent(new URL(req.url, "http://x").pathname));
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  if (!existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, {"content-type": types[extname(file)] || "application/octet-stream"}).end(readFileSync(file));
}).listen(6006);

console.log("fetching index.json");
const index = await (await fetch(`${base}/index.json`, {signal: AbortSignal.timeout(30000)})).json();
const stories = Object.values(index.entries).filter((e) => e.type === "story").sort((a, b) => a.id.localeCompare(b.id));
console.log(`${stories.length} stories`);
mkdirSync("visualci-out", {recursive: true});

const browser = await chromium.launch({executablePath: "/usr/bin/google-chrome"});
const context = await browser.newContext({viewport: {width: 1024, height: 768}, deviceScaleFactor: 1, reducedMotion: "reduce", locale: "en-US", timezoneId: "UTC"});
await context.addInitScript(() => {
  let seed = 42;
  Math.random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
});
await context.route("**/*", (route) => (/^http:\/\/(localhost|127\.0\.0\.1):6006\//.test(route.request().url()) || route.request().url().startsWith("data:") ? route.continue() : route.abort()));

await context.clock.setFixedTime(new Date("2026-01-15T10:00:00Z"));

let done = 0, failed = 0;
const queue = [...stories];
async function worker() {
  const page = await context.newPage();
  for (let story; (story = queue.shift()); ) {
    try {
      await page.goto(`http://localhost:6006/iframe.html?id=${story.id}&viewMode=story`, {waitUntil: "load", timeout: 30000});
      await page.waitForSelector("#storybook-root > *, #storybook-docs > *", {timeout: 10000}).catch(() => {});
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(400);
      const name = `${story.title.replace(/[^A-Za-z0-9/_-]+/g, "-")}/${story.name.replace(/[^A-Za-z0-9_-]+/g, "-")}.png`;
      mkdirSync(join("visualci-out", name, ".."), {recursive: true});
      await page.screenshot({path: join("visualci-out", name), fullPage: true, animations: "disabled", caret: "hide"});
    } catch (error) {
      failed++;
      console.log(`failed ${story.id}: ${error.message.split("\n")[0]}`);
    }
    if (++done % 250 === 0) console.log(`${done}/${stories.length}`);
  }
  await page.close();
}
await Promise.all(Array.from({length: 6}, worker));
await browser.close();
server?.close();
console.log(`shot ${done - failed} stories, ${failed} failed`);
