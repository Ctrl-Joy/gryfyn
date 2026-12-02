// Stage 5: the web UI in a real browser (Playwright's Chromium) against GRYFYN, live NAV workspaces and a scripted
// agent. Covers sign-in, creating a session, the live timeline, plan, answering a question, denying an approval,
// delivery, the terminal, the editor, the browser view, automations, and the page's security headers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { App } from '../src/app.ts';
import { lastUser, resultsOf, RoutedModel, text, toolUse } from './scripted-model.ts';
import { TEST_TOKEN, api, makeFixtureRepo, resetDatabase, startApp, testConfig, waitFor } from './helpers.ts';

const enabled = !!(process.env.NAV_TOKEN && process.env.GRYFYN_DATABASE_URL);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
// Playwright is provided by the environment (not a project dependency).
const loadPlaywright = () => createRequire(import.meta.url)('playwright') as { chromium: { launch(): Promise<any> } };

describe('stage 5: web UI', { skip: !enabled && 'set NAV_* and GRYFYN_DATABASE_URL to run', timeout: 30 * 60_000 }, () => {
  let app: App;
  let base = '';
  let browser: any;
  let page: any;
  const answers: string[] = [];
  const consoleLines: string[] = [];
  /** Screenshots for humans, only when GRYFYN_TEST_SCREENSHOT_DIR is set. */
  const shot = async (name: string) => {
    const dir = process.env.GRYFYN_TEST_SCREENSHOT_DIR;
    if (dir) await page.screenshot({ path: path.join(dir, `${name}.png`) }).catch(() => {});
  };

  before(async () => {
    if (!existsSync(path.join(ROOT, 'apps/web/dist/index.html'))) execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
    await resetDatabase(testConfig().GRYFYN_DATABASE_URL);
    const model = new RoutedModel({
      'UI-TASK': [
        () => [text('Let me look at the repository first.'), toolUse('update_plan', { steps: [{ title: 'Read the README', status: 'in_progress' }, { title: 'Ask about the greeting', status: 'pending' }] }), toolUse('shell', { command: 'cat README.md' })],
        () => [toolUse('update_plan', { steps: [{ title: 'Read the README', status: 'done' }, { title: 'Ask about the greeting', status: 'in_progress' }] }), toolUse('ask_human', { question: 'Which greeting should I use?' })],
        (m) => {
          answers.push(resultsOf(lastUser(m)).map((r) => r.content).join("\n"));
          return [toolUse('shell', { command: 'git push origin HEAD' })];
        },
        (m) => {
          answers.push(resultsOf(lastUser(m)).map((r) => r.content).join("\n"));
          return [toolUse('update_plan', { steps: [{ title: 'Read the README', status: 'done' }, { title: 'Ask about the greeting', status: 'done' }] }), toolUse('finish', { outcome: 'completed', summary: 'Nothing to change: the greeting is fine.' })];
        },
      ],
    });
    ({ app, base } = await startApp(testConfig({ GRYFYN_AUTO_DELIVER: '1' }), { model, engine: { leaseMs: 3000, retryDelaysMs: [] } }));
    browser = await loadPlaywright().chromium.launch();
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('console', (m: { text(): string }) => consoleLines.push(m.text()));
    page.on('websocket', (ws: any) => { consoleLines.push(`ws open ${ws.url().replace(/ticket=[^&]+/, 'ticket=…')}`); ws.on('framereceived', (f: any) => { if (consoleLines.length < 200) consoleLines.push(`rx ${typeof f.payload === 'string' ? f.payload.slice(0, 80) : `${f.payload.length}b`}`); }); ws.on('close', () => consoleLines.push('ws closed')); });
  });

  after(async () => {
    await browser?.close().catch(() => {});
    if (app) {
      const { rows } = await app.db.query(`SELECT id FROM sessions WHERE status NOT IN ('stopped','failed')`);
      for (const r of rows) await app.sessions.stop(r.id, 'test cleanup').catch(() => {});
      await app.close().catch(() => {});
    }
  });

  test('the page is served with strict headers; the API still needs the token', async () => {
    const res = await fetch(`${base}/sessions/anything`);
    assert.equal(res.status, 200, 'client-side routes get the app');
    assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'self'.*frame-ancestors 'none'/);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.match(await res.text(), /<div id="root">/);
    assert.equal((await fetch(`${base}/api/v1/sessions`)).status, 401);
    const missing = await fetch(`${base}/api/v1/nope`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, 'not_found');
    assert.equal((await fetch(`${base}/../../etc/passwd`)).status, 200, 'traversal falls back to the app, never a file outside dist');
    // The landing page: a folder page with its own policy (inline script by hash, the hero video's host only).
    const bare = await fetch(`${base}/landing`, { redirect: 'manual' });
    assert.equal(bare.status, 301);
    assert.equal(bare.headers.get('location'), '/landing/');
    const landing = await fetch(`${base}/landing/`);
    const csp = landing.headers.get('content-security-policy') ?? '';
    assert.match(csp, /script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/);
    assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
    assert.match(csp, /media-src 'self' https:\/\/d8j0ntlcm91z4\.cloudfront\.net/);
    assert.match(await landing.text(), /<title>GRYFYN — Autonomous AI Software Engineer<\/title>/);
    assert.equal((await fetch(`${base}/landing/inter.woff2`)).headers.get('content-type'), 'font/woff2');
  });

  test('sign in, start a session, follow it live, answer, deny an approval, see the delivery', async () => {
    // A visitor who is not signed in lands on the public landing page; "Start for Free" leads to sign-in.
    await page.goto(base);
    await page.waitForURL(/\/landing\/$/);
    assert.equal(await page.title(), 'GRYFYN — Autonomous AI Software Engineer');
    await page.locator('.hero h1').getByText('backlog, ship reviewed PRs.').waitFor();
    await waitFor('entrance animations settle', async () => (await page.locator('.appear.is-in').count()) >= 15, 10_000);
    assert.equal(await page.locator('.stat').count(), 3);
    assert.equal(await page.locator('.hero-photo video').getAttribute('src'),
      'https://d8j0ntlcm91z4.cloudfront.net/user_38xzZboKViGWJOttwIXH07lWA1P/hf_20260818_072341_50851634-bbc3-4c33-9acc-7647d4db44aa.mp4');
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(0, 0, 0)');
    assert.match(await page.evaluate(() => getComputedStyle(document.querySelector('.hero h1 em')!).fontFamily), /^"Instrument Serif"/);
    assert.match(await page.evaluate(() => getComputedStyle(document.querySelector('.hero h1')!).fontFamily), /^Inter/);
    assert.ok(await page.evaluate(() => document.fonts.check('500 48px Inter') && document.fonts.check('italic 400 48px "Instrument Serif"')), 'self-hosted fonts loaded');
    assert.equal(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight + 1), true, 'one frame, no scroll on desktop');
    await shot('landing');
    // Phone: the burger opens the full-screen menu; Escape and a nav click close it.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click('.burger');
    assert.equal(await page.getAttribute('.burger', 'aria-expanded'), 'true');
    await shot('landing-phone-menu');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.body.classList.contains('menu-open')), false);
    await page.click('.burger');
    await page.click('#site-nav a[href="#faqs"]');
    assert.equal(await page.getAttribute('.burger', 'aria-label'), 'Open menu');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.click('.header-cta');
    await page.waitForURL(/\/login$/);
    await page.fill('[data-testid=token-input]', 'wrong-token-wrong-token-wrong');
    await page.click('[data-testid=sign-in]');
    await page.getByText('That token was not accepted.').waitFor();
    await page.fill('[data-testid=token-input]', TEST_TOKEN);
    await page.click('[data-testid=sign-in]');
    await page.waitForSelector('[data-testid=session-list]');

    const fixture = makeFixtureRepo();
    await shot('sessions');
    await page.click('[data-testid=new-session]');
    await page.fill('[data-testid=prompt-input]', 'UI-TASK: check the greeting in the README.');
    await page.fill('[data-testid=repo-input]', fixture.url);
    await page.click('[data-testid=create-session]');
    await page.waitForURL(/\/sessions\/ses_/);
    const sessionId = page.url().split('/').pop();
    await page.getByTestId('stream-state').getByText('live').waitFor();

    // The agent's message, its shell call and its plan arrive live.
    await page.getByTestId('agent-message').getByText('Let me look at the repository first.').waitFor({ timeout: 300_000 });
    // Follow mode puts the agent's command and its output in the workspace's shell view.
    await page.getByTestId('shell-view').getByText('cat README.md').waitFor();
    await page.getByTestId('shell-view').getByText('# fixture').waitFor();
    // The work is folded into a work log; expanded, it lists the step.
    await page.getByTestId('work-log').first().locator('button').first().click();
    await page.locator('[data-testid=tool-entry][data-tool=shell][data-status=ok]').first().waitFor();

    // The question shows above the composer; answering it continues the run.
    await page.getByTestId('pending-question').getByText('Which greeting should I use?').waitFor();
    assert.equal(await page.locator('[data-testid=plan-step][data-status=done]').count(), 1);
    await page.fill('[data-testid=message-input]', 'Keep "fixture".');
    await page.click('[data-testid=send-message]');
    await page.getByTestId('human-message').getByText('Keep "fixture".').waitFor();

    // git push needs approval: deny it from the panel.
    await page.getByTestId('approvals-card').waitFor({ timeout: 120_000 });
    await shot('session-approval');
    await page.click('[data-testid=deny]');
    await page.getByTestId('approvals-card').waitFor({ state: 'detached' });
    await page.getByTestId('run-ended').getByText('Nothing to change: the greeting is fine.').waitFor({ timeout: 120_000 });
    await page.getByTestId('delivery-status').getByText('no changes').waitFor({ timeout: 120_000 });
    await shot('session-finished');
    assert.equal(await page.locator('[data-testid=plan-step][data-status=done]').count(), 2);
    assert.match(answers[0], /Keep "fixture"\./);
    assert.match(answers[1], /A human denied this command/);

    // Terminal: a real shell in the workspace.
    await page.click('[data-testid=tab-shell]');
    await page.click('[data-testid=open-terminal]');
    await page.locator('[data-testid=terminal][data-state=open]').waitFor({ timeout: 60_000 });
    const screen = () => page.locator('.xterm-rows').innerText() as Promise<string>;
    // Wait for the shell's prompt before typing.
    await waitFor('shell prompt', async () => /[$#]\s*$/m.test(await screen()), 60_000)
      .catch(async (err) => { throw new Error(`${(err as Error).message}; status: ${await page.getByTestId('terminal').innerText()}; console: ${consoleLines.join(' | ')}`); });
    await page.locator('.xterm-helper-textarea').focus();
    await page.keyboard.type('cd repo && echo ui-$((6*7)) && whoami');
    await page.keyboard.press('Enter');
    await waitFor('terminal output', async () => /ui-42/.test(await screen()), 30_000)
      .then(() => shot('session-terminal'))
      .catch(async (err) => { throw new Error(`${(err as Error).message}; terminal shows:\n${await screen()}`); });

    // Editor: open the README from the tree, change it, save; the workspace has the change.
    await page.click('[data-testid=tab-editor]');
    await page.locator('[data-testid=tree-entry][data-path="/workspace/repo/README.md"]').click();
    await page.getByTestId('editor-path').getByText('/workspace/repo/README.md').waitFor();
    await page.locator('.cm-content').getByText('# fixture').waitFor();
    await page.locator('.cm-content').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('\nEdited in the GRYFYN UI.');
    await page.getByTestId('editor-dirty').waitFor();
    await page.keyboard.press('Control+s');
    await page.getByTestId('editor-saved').waitFor();
    await shot('session-editor');
    const cat = await api<{ stdout: string }>(base, 'POST', `/api/v1/sessions/${sessionId}/exec`, { command: 'tail -1 README.md; echo; stat -c %U README.md' });
    assert.match(cat.body.stdout, /^Edited in the GRYFYN UI\.\n/);

    // Browser view: nothing yet in this session (no browser tool used).
    await page.click('[data-testid=tab-browser]');
    await page.getByTestId('browser-view').getByText('has not used its browser').waitFor();

    // Changes: the saved README shows up in the diff against the base commit.
    await page.click('[data-testid=tab-changes]');
    await page.locator('[data-testid=diff-file]').getByText('README.md').waitFor({ timeout: 30_000 });
    await page.getByTestId('diff-view').getByText('+Edited in the GRYFYN UI.').waitFor();
    await shot('session-changes');

    // The conversation recorded the human's action too.
    await page.getByTestId('timeline').getByText('You saved /workspace/repo/README.md').waitFor();
    await shot('session-timeline');
  });

  test('automations: create a webhook automation, see its secret once, run it now, see the event', async () => {
    await page.goto(`${base}/automations`);
    await page.click('[data-testid=new-automation]');
    await page.fill('[data-testid=automation-name]', 'deploy failures');
    await page.selectOption('[data-testid=automation-type]', 'webhook');
    await page.fill('[data-testid=automation-prompt]', 'Investigate the failed deploy.');
    await page.fill('[data-testid=automation-repo]', makeFixtureRepo().url);
    await page.click('[data-testid=create-automation]');
    const secret = await page.getByTestId('webhook-secret').locator('code').first().innerText();
    assert.match(secret, /^gwh_/);
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByTestId('automation-list').getByText('deploy failures').click();
    await page.getByTestId('automation-title').getByText('deploy failures').waitFor();
    await page.click('[data-testid=run-now]');
    await page.locator('[data-testid=automation-event]').first().waitFor({ timeout: 30_000 });
    await shot('automation');
    await page.click('[data-testid=toggle-enabled]');
    await page.getByTestId('automation-enabled').getByText('disabled').waitFor();
  });
});
