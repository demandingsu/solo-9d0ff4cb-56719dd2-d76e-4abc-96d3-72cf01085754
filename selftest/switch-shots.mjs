// 换麦功能界面截图：生成演示/人工核对用的各状态全页截图到
// selftest/artifacts/shots/switch-*.png。
// 运行：node selftest/switch-shots.mjs（本机沙箱默认 /tmp/pwtools + /tmp/pw-browsers）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { switchMicStub } from './switch-stub.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ART = path.join(__dirname, 'artifacts', 'shots');
fs.mkdirSync(ART, { recursive: true });

const PORT = process.env.SWITCH_SHOTS_PORT || '8126';
const BASE = `http://127.0.0.1:${PORT}`;
const PW_MODULE = process.env.PLAYWRIGHT_MODULE || '/tmp/pwtools/node_modules/playwright/index.mjs';
const CHROME_BIN = process.env.CHROME_BIN || '/tmp/pw-browsers/chromium_headless_shell-1148/chrome-linux/headless_shell';

const { chromium } = await import(PW_MODULE);

const libDirs = [];
for (const root of ['/tmp/pwlibs2', '/tmp/pwlibs']) {
  const walk = (d, depth) => {
    if (depth > 5 || !fs.existsSync(d)) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    if (entries.some((e) => e.isFile() && e.name.includes('.so'))) libDirs.push(d);
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.')) walk(path.join(d, e.name), depth + 1);
  };
  walk(root, 0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitEval(page, fn, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { if (await page.evaluate(fn)) return; } catch { /* 轮询 */ }
    await sleep(120);
  }
  throw new Error(`等待超时：${label}`);
}

const server = spawn('python3', ['-m', 'gunicorn', 'app.server:app', '-b', `127.0.0.1:${PORT}`,
  '--workers', '1', '--threads', '2'], {
  cwd: ROOT,
  env: { ...process.env, PYTHONPATH: `/tmp/pylibs:${ROOT}:${process.env.PYTHONPATH || ''}` },
  stdio: 'ignore',
});
process.on('exit', () => server.kill('SIGKILL'));
for (let i = 0; i < 60; i += 1) {
  try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* wait */ }
  await sleep(300);
}

fs.mkdirSync('/tmp/fakehome', { recursive: true });
fs.mkdirSync('/tmp/xdg-cache', { recursive: true });
const browser = await chromium.launch({
  executablePath: fs.existsSync(CHROME_BIN) ? CHROME_BIN : undefined,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-breakpad',
    '--autoplay-policy=no-user-gesture-required'],
  env: {
    ...process.env,
    LD_LIBRARY_PATH: libDirs.join(':'),
    HOME: '/tmp/fakehome',
    XDG_CACHE_HOME: '/tmp/xdg-cache',
    XDG_DATA_HOME: fs.existsSync('/tmp/pwlibs2/usr/share') ? '/tmp/pwlibs2/usr/share' : '/tmp/pwlibs/usr/share',
  },
});

async function newPage(mode) {
  const context = await browser.newContext({ viewport: { width: 1360, height: 1040 }, deviceScaleFactor: 1 });
  await context.addInitScript(switchMicStub, mode);
  await context.grantPermissions(['microphone'], { origin: BASE }).catch(() => {});
  const page = await context.newPage();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await waitEval(page, () => Boolean(window.ORAL), 'ORAL');
  await waitEval(page, () => document.querySelectorAll('#micSelect option').length === 3, 'mic options');
  return { context, page };
}
async function shot(page, name) {
  await sleep(350);
  const out = path.join(ART, name);
  await page.screenshot({ path: out, fullPage: true });
  console.log('SHOT', out);
}

// A. 选好备用麦（待机态）→ 录制中原麦标识 → 等待新麦音频（门控调大停在 waiting）
{
  const { context, page } = await newPage('ok');
  try {
    await page.selectOption('#micSelect', 'mic-backup');
    await shot(page, 'switch-01-select-backup.png');

    await page.click('#btnStart');
    await waitEval(page, () => window.ORAL.state().liveSeq === 1, 'live1');
    await sleep(1100);
    await shot(page, 'switch-02-recording-primary.png');

    await page.evaluate(() => window.ORAL.setSwitchGateChunks(100000));
    await page.click('#btnSwitchMic');
    await waitEval(page, () => window.ORAL.state().liveSwitch?.phase === 'waiting', 'waiting');
    await sleep(500);
    await shot(page, 'switch-03-waiting-audio.png');
  } finally {
    await context.close();
  }
}

// B. 正常换麦成功 → 交接后备用麦标识/绿色状态 → 停止试听卡片含换麦链路
{
  const { context, page } = await newPage('ok');
  try {
    await page.selectOption('#micSelect', 'mic-backup');
    await page.click('#btnStart');
    await waitEval(page, () => window.ORAL.state().liveSeq === 1, 'live1');
    await sleep(1100);
    await page.click('#btnSwitchMic');
    await waitEval(page, () => window.ORAL.state().liveSwitch?.phase === 'done', 'done');
    await sleep(900);
    await shot(page, 'switch-04-switched-backup.png');

    await page.click('#btnStopKeep');
    await page.waitForSelector('.seg-card[data-status="review"]');
    await waitEval(page, () => Boolean(document.querySelector('[data-testid="seg-mic-chain"]')), 'mic chain card');
    await sleep(400);
    await shot(page, 'switch-05-review-with-chain.png');
  } finally {
    await context.close();
  }
}

// C. 备用麦准备失败 → 红色原因 + 原麦仍在当前收音
{
  const { context, page } = await newPage('fail');
  try {
    await page.selectOption('#micSelect', 'mic-backup');
    await page.click('#btnStart');
    await waitEval(page, () => window.ORAL.state().liveSeq === 1, 'live1');
    await sleep(900);
    await page.click('#btnSwitchMic');
    await waitEval(page, () => window.ORAL.state().liveSwitch?.phase === 'failed', 'failed');
    await sleep(500);
    await shot(page, 'switch-06-prepare-failed.png');
  } finally {
    await context.close();
  }
}

console.log('SWITCH_SHOTS_OK', ART);
await browser.close();
server.kill('SIGTERM');
setTimeout(() => process.exit(0), 300);
