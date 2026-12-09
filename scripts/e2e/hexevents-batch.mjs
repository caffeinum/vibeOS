// e2e: HexEvents batches after state === 'on', collapses noisy RPC events, 202 stays on.
// Run: `node scripts/e2e/hexevents-batch.mjs` (needs Playwright).
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const WEB = process.env.VIBEOS_WEB || fileURLToPath(new URL("../../web", import.meta.url));
const PORT = Number(process.env.PORT || 5434);
const BASE = `http://127.0.0.1:${PORT}`;
let fails = 0;
const check = (name, ok, detail = "") => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + JSON.stringify(detail).slice(0, 330)}`);
  if (!ok) fails++;
};
const reply = (status, body) => ({ status, contentType: "application/json", body: JSON.stringify(body) });
const flatten = (body) => (Array.isArray(body) ? body : [body]);

const server = spawn("python3", ["-m", "http.server", String(PORT), "--bind", "127.0.0.1"], { cwd: WEB, stdio: "ignore" });
for (let i = 0; i < 100; i++) {
  try { await fetch(BASE); break; } catch { if (i === 99) throw new Error(`no server on ${PORT}`); await new Promise((r) => setTimeout(r, 100)); }
}
const browser = await chromium.launch();

async function runStep(name, fn) {
  console.log(`\n— ${name}`);
  const ctx = await browser.newContext();
  const posted = [];
  let firstCount = 0;
  try {
    await ctx.route("**/*", (route) => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== BASE || url.pathname.endsWith("/v86/libv86.js")) return route.abort();
      if (url.pathname === "/_vercel/insights/script.js") return route.fulfill({ status: 200, contentType: "text/javascript", body: "" });
      if (url.pathname === "/api/events") {
        const body = JSON.parse(req.postData() || "null");
        if (firstCount === 0) firstCount++;
        else posted.push(body);
        return route.fulfill(reply(200, { recorded: true }));
      }
      if (url.pathname.startsWith("/api/")) return route.fulfill(reply(404, ""));
      return route.continue();
    });
    await ctx.routeWebSocket(/.*/, (ws) => ws.close());
    const page = await ctx.newPage();
    await page.goto(`${BASE}/`, { waitUntil: "load" });
    await page.waitForFunction(() => typeof track === "function" && typeof HexEvents !== "undefined", null, { timeout: 60000 });
    return await fn(page, posted);
  } catch (e) {
    check("step finished", false, e.message.split("\n")[0]);
    return null;
  } finally {
    await ctx.close();
  }
}

try {
  const collapsed = await runStep("batch + collapse after mint", async (page) => {
    await page.evaluate(() => {
      HexEvents.state = "on";
      HexEvents.buffer = [];
      window.__bodies = [];
      HexEvents.post = (body) => { window.__bodies.push(body); return Promise.resolve({ ok: true }); };
      for (let i = 0; i < 7; i++) track("guest_rpc", { tool: "vm_exec" });
      for (let i = 0; i < 3; i++) track("app_ai_call", { provider: "openai", ok: "true" });
      track("chip_click", { i: "0" });
      HexEvents.flush(false);
    });
    return page.evaluate(() => window.__bodies);
  });
  check("one batched POST body", collapsed.length === 1, collapsed.length);
  const batch = flatten(collapsed[0]);
  check("collapsed guest_rpc has count 7", batch.some((e) => e.name === "guest_rpc" && e.data?.count === "7"), batch);
  check("collapsed app_ai_call has count 3", batch.some((e) => e.name === "app_ai_call" && e.data?.count === "3"), batch);
  check("chip_click is not collapsed", batch.filter((e) => e.name === "chip_click").length === 1, batch);

  await runStep("flush at 20 events", async (page) => {
    await page.evaluate(() => {
      HexEvents.state = "on";
      HexEvents.buffer = [];
      if (HexEvents.flushTimer) clearTimeout(HexEvents.flushTimer);
      HexEvents.flushTimer = null;
      const orig = HexEvents.post;
      HexEvents.post = (body) => { window.__batch20 = body; return Promise.resolve({ ok: true }); };
      for (let i = 0; i < 20; i++) track("chip_click", { i: String(i) });
      HexEvents.post = orig;
    });
    const body = await page.evaluate(() => window.__batch20);
    check("twenty chip_click in one array", Array.isArray(body) && body.length === 20, body?.length);
  });

  await runStep("202 keeps state on", async (page) => {
    await page.evaluate(async () => {
      HexEvents.state = "first";
      HexEvents.queue = [{ name: "$page-view", data: { path: "/" } }];
      HexEvents.buffer = [];
      const orig = HexEvents.post;
      HexEvents.post = () => Promise.resolve({ status: 202, ok: false });
      HexEvents.start();
      await new Promise((r) => setTimeout(r, 100));
      window.__after202 = HexEvents.state;
      HexEvents.post = orig;
    });
    const st = await page.evaluate(() => window.__after202);
    check("state stays on after 202 on first post", st === "on", st);
  });
} finally {
  await browser.close();
  server.kill();
}
console.log(fails ? `\n${fails} FAIL` : "\nALL PASS");
process.exit(fails ? 1 : 0);