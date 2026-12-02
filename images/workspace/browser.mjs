// GRYFYN browser helper, run inside the agent's sandbox: `node browser.mjs <request.json>`.
// Opens a page in headless Chromium, performs simple actions, and prints one JSON result line with what a reviewer
// needs: HTTP status, title, visible text, console errors, page errors, failed requests and a PNG screenshot path.
// The sandbox has no network by default, so this is for apps the agent runs in the workspace (http://127.0.0.1:…).
import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const MAX_TEXT = 8000;

async function selfTest() {
  const browser = await chromium.launch({ args: ['--disable-dev-shm-usage'] });
  const page = await browser.newPage();
  await page.setContent('<title>ok</title><p>self-test</p>');
  const title = await page.title();
  await browser.close();
  if (title !== 'ok') throw new Error('self-test failed');
  console.log(JSON.stringify({ ok: true, chromium: browser.version() }));
}

async function main(file) {
  const req = JSON.parse(readFileSync(file, 'utf8'));
  const out = { url: req.url, status: null, finalUrl: null, title: null, text: '', consoleErrors: [], pageErrors: [], failedRequests: [], actions: [], screenshot: null, error: null };
  const browser = await chromium.launch({ args: ['--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage({ viewport: { width: req.width ?? 1280, height: req.height ?? 800 } });
    page.setDefaultTimeout(req.actionTimeoutMs ?? 10_000);
    page.on('console', (m) => { if (m.type() === 'error') out.consoleErrors.push(m.text().slice(0, 500)); });
    page.on('pageerror', (e) => out.pageErrors.push(String(e.message ?? e).slice(0, 500)));
    page.on('requestfailed', (r) => out.failedRequests.push(`${r.method()} ${r.url()}: ${r.failure()?.errorText ?? 'failed'}`.slice(0, 500)));
    page.on('response', (r) => { if (r.status() >= 400) out.failedRequests.push(`${r.request().method()} ${r.url()}: HTTP ${r.status()}`.slice(0, 500)); });
    const res = await page.goto(req.url, { waitUntil: 'load', timeout: req.navigationTimeoutMs ?? 30_000 });
    out.status = res?.status() ?? null;
    for (const a of req.actions ?? []) {
      const step = { ...a, ok: true };
      try {
        if (a.type === 'click') await page.click(a.selector);
        else if (a.type === 'fill') await page.fill(a.selector, a.text ?? '');
        else if (a.type === 'press') await (a.selector ? page.press(a.selector, a.key) : page.keyboard.press(a.key));
        else if (a.type === 'wait_for') await page.waitForSelector(a.selector);
        else if (a.type === 'wait') await page.waitForTimeout(Math.min(a.ms ?? 500, 10_000));
        else if (a.type === 'goto') await page.goto(a.url, { waitUntil: 'load' });
        else throw new Error(`unknown action ${a.type}`);
      } catch (e) {
        step.ok = false; step.error = String(e.message ?? e).split('\n')[0].slice(0, 300);
        out.actions.push(step);
        break; // later actions depend on earlier ones
      }
      out.actions.push(step);
    }
    out.finalUrl = page.url();
    out.title = await page.title();
    out.text = (await page.evaluate(() => document.body?.innerText ?? '')).slice(0, MAX_TEXT);
    if (req.screenshot) {
      mkdirSync(path.dirname(req.screenshot), { recursive: true });
      await page.screenshot({ path: req.screenshot, fullPage: !!req.fullPage });
      out.screenshot = req.screenshot;
    }
  } catch (e) {
    out.error = String(e.message ?? e).split('\n')[0].slice(0, 500);
  } finally {
    await browser.close();
  }
  console.log(JSON.stringify(out));
}

const arg = process.argv[2];
if (arg === '--self-test') await selfTest();
else if (arg) await main(arg);
else { console.error('usage: browser.mjs <request.json> | --self-test'); process.exit(2); }
