// 换麦功能端到端自测：真实 Chromium + 注入的双麦克风（不同频率正弦），
// 覆盖任务指定的三个必测场景：
//   场景 S6 换麦成功：先选备用麦 → 换麦 → 等新麦音频才交接 →
//          同一段 WAV 前 250Hz（原麦）后 1000Hz（备用麦）顺序拼接、无静音，
//          页面当前收音标识/状态条/卡片链路正确，设备按交接/停段顺序释放；
//   场景 S7 准备失败：备用麦 getUserMedia 拒绝 NotFound → 页面给中文原因，
//          原麦继续录制（计时前进、标识不变、轨道未停）→ 本段仍可试听保留，
//          导出 WAV 只有原麦 250Hz；
//   场景 S8 等待中停录：备用麦 getUserMedia 被可控延迟（停录后才拿到），
//          停录→放行迟来的新麦 → 新麦必须被释放、其音频不进任何段；
//          分别验证「停止并试听」与「停止并弃用」两条路径。
//
// 运行：node selftest/switch-e2e.mjs
// 环境覆盖：PLAYWRIGHT_MODULE / CHROME_BIN / SWITCH_E2E_PORT(E2E_PORT)；
// 本机沙箱默认使用 /tmp/pwtools 的 Playwright 与 /tmp/pw-browsers 的
// headless shell、/tmp/pwlibs* 下解压的系统库（与 e2e.mjs 相同的可移植处理）。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeWavFile } from './analyze-wav.mjs';
import { switchMicStub } from './switch-stub.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ART = path.join(__dirname, 'artifacts');
fs.mkdirSync(ART, { recursive: true });

const PORT = process.env.SWITCH_E2E_PORT || process.env.E2E_PORT || '8125';
const BASE = `http://127.0.0.1:${PORT}`;
const PYTHONPATH = [ROOT, '/tmp/pylibs', '/tmp/pyuser/lib/python3.11/site-packages', process.env.PYTHONPATH]
  .filter(Boolean)
  .join(':');

const LOCAL_PW_MODULE = '/tmp/pwtools/node_modules/playwright/index.mjs';
const LOCAL_CHROME = '/tmp/pw-browsers/chromium_headless_shell-1148/chrome-linux/headless_shell';
const HAS_LOCAL_TOOLCHAIN = fs.existsSync(LOCAL_CHROME);

async function loadPlaywright() {
  if (process.env.PLAYWRIGHT_MODULE) return import(process.env.PLAYWRIGHT_MODULE);
  try {
    return await import('playwright');
  } catch {
    if (fs.existsSync(LOCAL_PW_MODULE)) return import(LOCAL_PW_MODULE);
    throw new Error('找不到 playwright：请 npm install playwright，或设置 PLAYWRIGHT_MODULE');
  }
}
const { chromium } = await loadPlaywright();
const CHROME_BIN = process.env.CHROME_BIN || (HAS_LOCAL_TOOLCHAIN ? LOCAL_CHROME : undefined);

// ---------------------------------------------------------------- 测试框架
const results = [];
function check(name, cond, detail = '') {
  const ok = Boolean(cond);
  results.push({ name, ok, detail: detail === '' ? '' : String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  :: ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 20000, interval = 120, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) { lastErr = err; }
    await sleep(interval);
  }
  throw new Error(`等待超时：${label}${lastErr ? `（${lastErr.message}）` : ''}`);
}

async function oralState(page) {
  return page.evaluate(() => window.ORAL.state());
}
async function waitSegment(page, seq, status, opts) {
  return waitFor(async () => {
    const s = await oralState(page);
    return s.segments.find((x) => x.seq === seq && x.status === status) ? s : null;
  }, { label: `seg${seq}=${status}`, ...opts });
}
async function waitSwitchPhase(page, phase, opts) {
  return waitFor(async () => {
    const sw = (await oralState(page)).liveSwitch;
    return sw && sw.phase === phase ? sw : null;
  }, { label: `switch=${phase}`, ...opts });
}

function collectLibDirs() {
  const dirs = new Set();
  const walk = (dir, depth) => {
    if (depth > 5 || !fs.existsSync(dir)) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some((e) => e.isFile() && e.name.includes('.so'))) dirs.add(dir);
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.')) walk(path.join(dir, e.name), depth + 1);
    }
  };
  for (const root of ['/tmp/pwlibs2', '/tmp/pwlibs']) walk(root, 0);
  return [...dirs];
}

// ---------------------------------------------------------------- 启动服务器
console.log(`[switch-e2e] 启动 gunicorn: ${BASE} (cwd=${ROOT})`);
const serverEnv = { ...process.env, PYTHONPATH };
const server = spawn('python3', ['-m', 'gunicorn', 'app.server:app', '-b', `127.0.0.1:${PORT}`,
  '--workers', '1', '--threads', '4', '--timeout', '60',
  '--access-logfile', '-', '--error-logfile', '-'], { cwd: ROOT, env: serverEnv });
server.stdout.on('data', (d) => process.stdout.write(`[gunicorn] ${d}`));
server.stderr.on('data', (d) => process.stderr.write(`[gunicorn] ${d}`));
let serverExited = null;
server.on('exit', (code, signal) => { serverExited = { code, signal }; });

async function waitServer() {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (serverExited) throw new Error(`gunicorn 提前退出：${JSON.stringify(serverExited)}`);
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return;
    } catch { /* 继续等 */ }
    await sleep(300);
  }
  throw new Error('gunicorn 健康检查超时');
}

const libDirs = collectLibDirs();
console.log(`[switch-e2e] Chromium=${CHROME_BIN || '(Playwright 自带)'}; LD dirs=${libDirs.length}`);

let browser;
const pageErrors = [];
try {
  await waitServer();

  const launchEnv = { ...process.env };
  const launchOptions = {
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-breakpad',
      '--autoplay-policy=no-user-gesture-required'],
    env: launchEnv,
  };
  if (CHROME_BIN) launchOptions.executablePath = CHROME_BIN;
  if (libDirs.length) launchEnv.LD_LIBRARY_PATH = libDirs.join(':');
  if (HAS_LOCAL_TOOLCHAIN) {
    fs.mkdirSync('/tmp/fakehome', { recursive: true });
    fs.mkdirSync('/tmp/xdg-cache', { recursive: true });
    launchEnv.HOME = '/tmp/fakehome';
    launchEnv.XDG_CACHE_HOME = '/tmp/xdg-cache';
    if (fs.existsSync('/tmp/pwlibs2/usr/share')) launchEnv.XDG_DATA_HOME = '/tmp/pwlibs2/usr/share';
    else if (fs.existsSync('/tmp/pwlibs/usr/share')) launchEnv.XDG_DATA_HOME = '/tmp/pwlibs/usr/share';
  }
  browser = await chromium.launch(launchOptions);

  async function newPage(mode) {
    const context = await browser.newContext({ viewport: { width: 1360, height: 1000 } });
    await context.addInitScript(switchMicStub, mode);
    await context.grantPermissions(['microphone'], { origin: BASE }).catch(() => {});
    const page = await context.newPage();
    page.on('pageerror', (err) => pageErrors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') pageErrors.push(`console.error: ${msg.text()}`);
    });
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await waitFor(async () => page.evaluate(() => Boolean(window.ORAL)), { label: 'ORAL 句柄' });
    await waitFor(async () => {
      const t = await page.textContent('#capBadgeText');
      return /可以开录|不能开录/.test(t || '') ? t : null;
    }, { label: '能力徽标' });
    await waitFor(async () => (await page.$$eval('#micSelect option', (os) => os.length)) === 3, { label: '备用麦下拉 2 个设备' });
    return { context, page };
  }

  async function saveAndWait(page, seq) {
    await page.click(`.seg-card[data-seq="${seq}"] [data-action="keep"]`);
    await waitSegment(page, seq, 'saved');
  }
  async function waitMergedReady(page) {
    await waitFor(async () => (await oralState(page)).merged?.hasUrl, { label: 'merged url' });
    await waitFor(async () => {
      const d = await page.$eval('#mergedPlayer', (p) => (Number.isFinite(p.duration) ? p.duration : null));
      return d && d > 0.5 ? d : null;
    }, { label: 'merged duration' });
  }
  async function downloadMerged(page, outName) {
    const outPath = path.join(ART, outName);
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.click('#btnDownload'),
    ]);
    await download.saveAs(outPath);
    return { outPath, suggested: download.suggestedFilename() };
  }
  const medianFreq = (track, lo, hi) => {
    const v = track.filter((f) => f.t >= lo && f.t <= hi).map((f) => f.freq).sort((a, b) => a - b);
    return v[Math.floor(v.length / 2)] || 0;
  };

  // ================================================================ 场景 S6：换麦成功
  console.log('\n=== 场景 S6：换麦成功（等新麦音频才交接，两路顺序接成同段 WAV）===');
  {
    const { context, page } = await newPage('ok');
    try {
      const badge = await page.textContent('#capBadgeText');
      check('S6 页面显示可以开录', /可以开录/.test(badge || ''), badge);

      // 开录前就先选好备用麦
      await page.selectOption('#micSelect', 'mic-backup');
      const selected = await page.$eval('#micSelect', (s) => s.value);
      check('S6 可在开录前选好备用麦', selected === 'mic-backup', `value=${selected}`);
      const switchBtnIdle = await page.$eval('#btnSwitchMic', (b) => b.disabled);
      check('S6 未录制时换麦按钮禁用', switchBtnIdle === true, `disabled=${switchBtnIdle}`);

      await page.click('#btnStart');
      await waitFor(async () => (await oralState(page)).liveSeq === 1, { label: 'live seq 1' });
      await sleep(1200);

      let st = await oralState(page);
      check('S6 录制中当前收音标识为原麦', /主麦-USB-A/.test(st.liveSwitch?.primary?.label || ''),
        JSON.stringify(st.liveSwitch?.primary));
      const curPrimary = await page.textContent('#currentMicLabel');
      check('S6 页面标明当前收音麦克风（原麦名称）', /主麦-USB-A-250/.test(curPrimary || ''), curPrimary);
      const roleTag = await page.textContent('#currentMicRole');
      check('S6 当前麦角色标签为“原麦”', /原麦/.test(roleTag || ''), roleTag);

      // 按换麦
      await page.click('#btnSwitchMic');
      await waitSwitchPhase(page, 'done', { timeout: 20000 });
      st = await oralState(page);
      const sw = st.liveSwitch;
      check('S6 状态机到达 done 且 committed/activeRole=backup',
        sw.phase === 'done' && sw.committed === true && sw.activeRole === 'backup', JSON.stringify(sw));
      check('S6 交接快照含两路且备用麦已收到音频块',
        sw.primary.chunkCount >= 2 && sw.backup.chunkCount >= 1 && sw.backup.totalSamples > 0,
        `primary chunks=${sw.primary.chunkCount}, backup chunks=${sw.backup.chunkCount}, samples=${sw.backup.totalSamples}`);

      const curBackup = await page.textContent('#currentMicLabel');
      check('S6 交接后页面当前收音变为备用麦', /备用麦-USB-B-1000/.test(curBackup || ''), curBackup);
      const roleTagAfter = await page.textContent('#currentMicRole');
      check('S6 角色标签变为“备用麦”', /备用麦/.test(roleTagAfter || ''), roleTagAfter);
      const statusText = await page.textContent('#switchStatus');
      check('S6 成功状态条说明已交接且两路接成同段、不补静音',
        /已交接/.test(statusText || '') && /不补静音|接成同一段/.test(statusText || ''), (statusText || '').slice(0, 160));
      const btnDone = await page.$eval('#btnSwitchMic', (b) => ({ disabled: b.disabled, text: b.textContent }));
      const selDisabled = await page.$eval('#micSelect', (s) => s.disabled);
      check('S6 交接后换麦按钮与下拉禁用（本段此后只收新麦）',
        btnDone.disabled === true && selDisabled === true && /已切换到备用麦/.test(btnDone.text),
        JSON.stringify(btnDone) + ` selDisabled=${selDisabled}`);

      // 交接后备用麦录一段，然后停止试听
      await sleep(1200);
      await page.click('#btnStopKeep');
      await waitSegment(page, 1, 'review');
      st = await oralState(page);
      const seg1 = st.segments.find((s) => s.seq === 1);
      check('S6 段落标记 switched 且 micChain 含两路且均入段',
        seg1.switched === true && Array.isArray(seg1.micChain) && seg1.micChain.length === 2
        && seg1.micChain.every((s) => s.included), JSON.stringify(seg1.micChain));
      const chainText = await page.textContent('.seg-card[data-seq="1"] [data-testid="seg-mic-chain"]');
      check('S6 试听卡片显示“原麦 → 备用麦”链路与无静音说明',
        /原麦「主麦-USB-A-250」/.test(chainText || '') && /备用麦「备用麦-USB-B-1000」/.test(chainText || '')
        && /未补静音/.test(chainText || ''), (chainText || '').slice(0, 200));
      const audioSrc = await page.$eval('.seg-card[data-seq="1"] audio', (a) => a.src);
      check('S6 试听播放器已绑定本段 WAV ObjectURL', /^blob:/.test(audioSrc || ''), audioSrc);

      await saveAndWait(page, 1);
      await waitMergedReady(page);
      const dl = await downloadMerged(page, 'switch-success.wav');
      check('S6 整场 WAV 下载成功', fs.existsSync(dl.outPath) && fs.statSync(dl.outPath).size > 40000,
        `${dl.suggested} -> ${dl.outPath}`);
      const a = analyzeWavFile(dl.outPath);
      check('S6 导出 WAV 为 16kHz/mono/16bit', a.sampleRate === 16000 && a.channels === 1 && a.bitsPerSample === 16,
        `${a.sampleRate}/${a.channels}/${a.bitsPerSample}`);

      const src0 = seg1.captureStats.sources[0];
      const src1 = seg1.captureStats.sources[1];
      const expectedSamples = src0.totalSamples + src1.totalSamples; // 测试中两路上下文均为 16k
      check('S6 WAV 采样数=两路采集采样数之和（拼接不增删采样）',
        a.sampleCount === expectedSamples, `wav=${a.sampleCount}, srcSum=${expectedSamples} (${src0.totalSamples}+${src1.totalSamples})`);
      check('S6 换麦段总时长覆盖两路（约 2.0~4.0s）', a.durationSec > 1.9 && a.durationSec < 4.2,
        `dur=${a.durationSec.toFixed(2)}s`);

      const medEarly = medianFreq(a.freqTrack, 0.15, Math.min(1.0, a.durationSec * 0.35));
      const medLate = medianFreq(a.freqTrack, Math.max(a.durationSec - 1.0, a.durationSec * 0.62), a.durationSec - 0.12);
      check('S6 频率顺序正确：前段≈250Hz 原麦、后段≈1000Hz 备用麦',
        medEarly > 180 && medEarly < 340 && medLate > 700 && medLate < 1300,
        `early=${medEarly.toFixed(0)}Hz late=${medLate.toFixed(0)}Hz dur=${a.durationSec.toFixed(2)}s`);
      const share1000 = a.goertzel[1000] / Math.max(1e-9, a.goertzel[250] + a.goertzel[1000]);
      check('S6 两路频率能量都显著（确为两路内容接成一段）', share1000 > 0.2 && share1000 < 0.85,
        `P1000 占比=${share1000.toFixed(2)}`);
      const boundaryMs = src0.totalSamples / 16;
      const boundarySilence = a.silenceRuns.find((r) => r.lenMs >= 80 && r.startMs < boundaryMs + 250 && r.endMs > boundaryMs - 250);
      check('S6 交接边界无 >=80ms 静音段（不补静音）', !boundarySilence && a.maxSilenceMs <= 200,
        `boundary=${boundaryMs.toFixed(0)}ms maxSilence=${a.maxSilenceMs}ms near=${JSON.stringify(boundarySilence || null)}`);

      const stub = await page.evaluate(() => window.__switchStub.snapshot());
      const stopRoles = stub.stops.map((s) => s.role);
      const primaryStopIdx = stopRoles.indexOf('primary');
      const backupStopIdx = stopRoles.lastIndexOf('backup');
      check('S6 设备释放顺序：原麦在交接时先停、备用麦在停段后停',
        primaryStopIdx >= 0 && backupStopIdx > primaryStopIdx, `stops=${JSON.stringify(stopRoles)}`);
      const gumRoles = stub.calls.map((c) => c.role);
      check('S6 getUserMedia 仅调用原麦 1 次 + 备用麦 1 次（无多余占用）',
        gumRoles.filter((r) => r === 'primary').length === 1 && gumRoles.filter((r) => r === 'backup').length === 1,
        JSON.stringify(gumRoles));
    } finally {
      await context.close();
    }
  }

  // ================================================================ 场景 S7：准备失败
  console.log('\n=== 场景 S7：备用麦准备失败 → 中文原因，原麦继续录，本段仍可用 ===');
  {
    const { context, page } = await newPage('fail');
    try {
      await page.selectOption('#micSelect', 'mic-backup');
      await page.click('#btnStart');
      await waitFor(async () => (await oralState(page)).liveSeq === 1, { label: 'live seq 1' });
      await sleep(1000);
      const timerBefore = await page.textContent('#timer');

      await page.click('#btnSwitchMic');
      await waitSwitchPhase(page, 'failed', { timeout: 15000 });
      const st = await oralState(page);
      const sw = st.liveSwitch;
      check('S7 相位 failed 且未提交交接', sw.phase === 'failed' && sw.committed === false && sw.error?.name === 'NotFoundError',
        JSON.stringify({ phase: sw.phase, error: sw.error }));
      const statusText = await page.textContent('#switchStatus');
      check('S7 状态条给出失败中文原因与“原麦继续”',
        /没有检测到麦克风设备/.test(statusText || '') && /原麦/.test(statusText || ''), (statusText || '').slice(0, 180));

      const cur = await page.textContent('#currentMicLabel');
      check('S7 失败后当前收音仍是原麦', /主麦-USB-A-250/.test(cur || ''), cur);
      const liveSeq = (await oralState(page)).liveSeq;
      check('S7 原麦仍在录制（liveSeq=1）', liveSeq === 1, `live=${liveSeq}`);
      const btnState = await page.$eval('#btnSwitchMic', (b) => ({ disabled: b.disabled, text: b.textContent }));
      const selDisabled = await page.$eval('#micSelect', (s) => s.disabled);
      check('S7 失败后换麦按钮与下拉恢复可用（可改选/重试）',
        btnState.disabled === false && selDisabled === false && /换麦/.test(btnState.text), JSON.stringify(btnState));
      await sleep(700);
      const timerAfter = await page.textContent('#timer');
      check('S7 失败后计时继续前进（原麦录音未中断）', timerBefore !== timerAfter && /00:0[1-9]/.test(timerAfter || ''),
        `${timerBefore} -> ${timerAfter}`);

      const stub = await page.evaluate(() => window.__switchStub.snapshot());
      check('S7 备用麦 GUM 被拒绝且原麦轨道始终未停止',
        stub.calls.some((c) => c.role === 'backup') && stub.events.some((e) => e.type === 'gum-reject')
        && !stub.stops.some((s) => s.role === 'primary'),
        JSON.stringify({ calls: stub.calls.map((c) => c.role), stops: stub.stops }));

      // 原麦继续录 → 停止试听 → 保留，链路与导出都只有原麦
      await page.click('#btnStopKeep');
      await waitSegment(page, 1, 'review');
      const st2 = await oralState(page);
      const seg1 = st2.segments.find((s) => s.seq === 1);
      check('S7 本段无换麦标记、实际入段链路只有原麦一路（失败备用麦仅作诊断记录 included=false）',
        seg1.switched === false && Array.isArray(seg1.micChain) && seg1.micChain.length === 1
        && seg1.micChain[0].role === 'primary'
        && seg1.captureStats.sources.some((s) => s.role === 'backup' && s.included === false),
        JSON.stringify({ chain: seg1.micChain, sources: seg1.captureStats?.sources?.map((s) => ({ role: s.role, included: s.included })) }));
      await saveAndWait(page, 1);
      await waitMergedReady(page);
      const dl = await downloadMerged(page, 'switch-prepare-fail.wav');
      const a = analyzeWavFile(dl.outPath);
      const ratio = a.goertzel[1000] / Math.max(1e-9, a.goertzel[250]);
      check('S7 导出 WAV 只含原麦 250Hz，无失败备用麦 1000Hz',
        a.dominantFreq === 250 && ratio < 0.02 && a.durationSec > 1.2,
        `dom=${a.dominantFreq}, P1000/P250=${ratio.toExponential(2)}, dur=${a.durationSec.toFixed(2)}`);
    } finally {
      await context.close();
    }
  }

  // ================================================================ 场景 S8：等待中停录
  console.log('\n=== 场景 S8：等待新麦时停录（试听/弃段）；迟来新麦释放且不入段 ===');

  // S8a：等待中 → 停止并试听 → 保留；停录后才放行的新麦必须释放、音频不进 WAV
  {
    const { context, page } = await newPage('late');
    try {
      await page.selectOption('#micSelect', 'mic-backup');
      await page.click('#btnStart');
      await waitFor(async () => (await oralState(page)).liveSeq === 1, { label: 'live seq 1' });
      await sleep(1000);
      await page.click('#btnSwitchMic');
      await waitSwitchPhase(page, 'starting', { timeout: 10000 });
      await sleep(200); // 确认备用麦 GUM 仍挂起

      // 用户在等待中立即点“停止并试听”
      await page.click('#btnStopKeep');
      await sleep(250);
      const resolved = await page.evaluate(() => window.__switchStub.resolveBackup());
      check('S8a 测试控制：停录后放行延迟的备用麦 GUM（模拟新麦迟来）', resolved === true, `resolved=${resolved}`);

      await waitSegment(page, 1, 'review', { timeout: 15000 });
      const stub = await page.evaluate(() => window.__switchStub.snapshot());
      check('S8a 迟来的备用麦确实被打开过', stub.calls.some((c) => c.role === 'backup') && stub.events.some((e) => e.type === 'gum-resolved-late'),
        JSON.stringify(stub.calls.map((c) => c.role)));
      check('S8a 迟来的备用麦轨道已被释放（track.stop）', stub.stops.some((s) => s.role === 'backup'),
        JSON.stringify(stub.stops));
      check('S8a 原麦轨道也已释放', stub.stops.some((s) => s.role === 'primary'), JSON.stringify(stub.stops));

      const st = await oralState(page);
      const seg1 = st.segments.find((s) => s.seq === 1);
      check('S8a 等待期停录未提交换麦：实际入段链路只含原麦（迟来备用麦标记 included=false）',
        seg1.switched === false && Array.isArray(seg1.micChain) && seg1.micChain.length === 1
        && seg1.micChain[0].role === 'primary'
        && seg1.captureStats.sources.some((s) => s.role === 'backup' && s.included === false),
        JSON.stringify({ chain: seg1.micChain, sources: seg1.captureStats?.sources?.map((s) => ({ role: s.role, included: s.included })) }));

      // 向停录后的备用麦投递伪造晚到音频块：必须被 dead 守卫计数丢弃
      const lateStats = await page.evaluate((seq) => window.ORAL.fireBackupLate(seq), 1);
      check('S8a 停录后备用麦的晚到音频块被 dead 守卫计数并丢弃',
        lateStats && lateStats.lateChunksAfterStop >= 1, JSON.stringify(lateStats));

      await saveAndWait(page, 1);
      await waitMergedReady(page);
      const dl = await downloadMerged(page, 'switch-stop-wait-review.wav');
      const a = analyzeWavFile(dl.outPath);
      const ratio = a.goertzel[1000] / Math.max(1e-9, a.goertzel[250]);
      check('S8a 试听保留的 WAV 只有原麦 250Hz，迟来新麦 1000Hz 未写入',
        a.dominantFreq === 250 && ratio < 0.02 && a.durationSec > 1.0,
        `dom=${a.dominantFreq}, P1000/P250=${ratio.toExponential(2)}, dur=${a.durationSec.toFixed(2)}`);
    } finally {
      await context.close();
    }
  }

  // S8b：等待中 → 停止并弃用；随后可立即开新段，迟来新麦同样释放
  {
    const { context, page } = await newPage('late');
    try {
      await page.selectOption('#micSelect', 'mic-backup');
      await page.click('#btnStart');
      await waitFor(async () => (await oralState(page)).liveSeq === 1, { label: 'live seq 1 (discard)' });
      await sleep(800);
      await page.click('#btnSwitchMic');
      await waitSwitchPhase(page, 'starting', { timeout: 10000 });

      await page.click('#btnStopDiscard');
      await sleep(250);
      const resolved = await page.evaluate(() => window.__switchStub.resolveBackup());
      check('S8b 测试控制：弃段后放行延迟备用麦', resolved === true, `resolved=${resolved}`);
      await waitSegment(page, 1, 'discarded', { timeout: 15000 });

      const stub = await page.evaluate(() => window.__switchStub.snapshot());
      check('S8b 弃段后迟来的备用麦被释放', stub.stops.some((s) => s.role === 'backup') && stub.stops.some((s) => s.role === 'primary'),
        JSON.stringify(stub.stops));
      const startReady = await page.$eval('#btnStart', (b) => !b.disabled && !b.hidden);
      check('S8b 等待中弃段后“开始录制”立即恢复可用', startReady);

      // 立刻再录一段并弃用，验证整条链路可继续工作、无串扰
      await page.click('#btnStart');
      await waitFor(async () => (await oralState(page)).liveSeq === 2, { label: 'live seq 2' });
      await sleep(700);
      await page.click('#btnStopDiscard');
      await waitSegment(page, 2, 'discarded');
      const st = await oralState(page);
      check('S8b 弃段后可立即录第 2 段并正常弃用',
        st.segments.filter((s) => s.status === 'discarded').map((s) => s.seq).join(',') === '1,2',
        JSON.stringify(st.segments.map((s) => ({ seq: s.seq, status: s.status }))));
    } finally {
      await context.close();
    }
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  server.kill('SIGTERM');
  await sleep(500);
  if (!serverExited) server.kill('SIGKILL');
}

// ---------------------------------------------------------------- 汇总
const failedChecks = results.filter((r) => !r.ok);
console.log(`\n[switch-e2e] 浏览器/页面错误计数：${pageErrors.length}`);
for (const e of pageErrors.slice(0, 20)) console.log(`[page-error] ${e}`);

const summary = {
  suite: 'switch-e2e',
  total: results.length,
  passed: results.length - failedChecks.length,
  failed: failedChecks.length,
  pageErrors,
  results,
  artifacts: fs.readdirSync(ART).filter((f) => f.startsWith('switch-') && f.endsWith('.wav'))
    .map((f) => ({ file: f, bytes: fs.statSync(path.join(ART, f)).size })),
};
fs.writeFileSync(path.join(ART, 'switch-e2e-summary.json'), JSON.stringify(summary, null, 2));
console.log(`\n[switch-e2e] 结果：${summary.passed}/${summary.total} 通过，${summary.failed} 失败`);
console.log(`[switch-e2e] 明细：${path.join(ART, 'switch-e2e-summary.json')}`);
process.exit(failedChecks.length === 0 && pageErrors.length === 0 ? 0 : 1);
