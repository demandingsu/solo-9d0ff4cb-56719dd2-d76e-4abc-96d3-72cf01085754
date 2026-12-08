// 段内换麦会话的 Node 单元测试（无浏览器依赖的部分）：
// - 两路不同采样率 PCM 各自重采样后按先后拼接、顺序与边界精确、不补静音
// - 未提交交接时备用麦数据绝不入段
// - 备用麦启动失败 → FAILED 且原麦不受影响、失败的备用麦被释放
// - 停录后再请求换麦 → cancelled
// - 用最小假 AudioContext/假音频事件驱动完整“等待音频→提交交接”成功路径
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SegmentSession,
  SegmentCapture,
  setSwitchGateMinChunks,
  SWITCH_PHASE,
} from '../app/static/js/recorder.js';
import { parseWav, TARGET_SAMPLE_RATE } from '../app/static/js/wav.js';

function fillChunks(cap, rate, seconds, value, chunkFrames = 4096) {
  const total = Math.floor(rate * seconds);
  let remaining = total;
  while (remaining > 0) {
    const n = Math.min(chunkFrames, remaining);
    cap.chunks.push(new Float32Array(n).fill(value));
    cap.totalSamples += n;
    cap.chunkCount += 1;
    remaining -= n;
  }
  cap.contextRate = rate;
}

async function readPcm16(blob) {
  const buf = await blob.arrayBuffer();
  const info = parseWav(buf);
  const view = new DataView(buf, info.dataOffset, info.dataSize);
  const samples = new Int16Array(info.dataSize / 2);
  for (let i = 0; i < samples.length; i += 1) samples[i] = view.getInt16(i * 2, true);
  return { info, samples };
}

/** Node 22 的 globalThis.navigator 是只读 getter，需用 defineProperty 打桩并还原。 */
function stubGlobal(key, value) {
  const desc = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  return () => {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else delete globalThis[key];
  };
}

test('换麦成功编码：原麦 48k 正电平 + 备用麦 16k 负电平，各自重采样后顺序拼接且无静音', async () => {
  const session = new SegmentSession();
  // 原麦：48kHz 下 0.1s 恒定 +0.5（4800 样 → 重采样 1600）
  fillChunks(session.primary, 48000, 0.1, 0.5);
  // 备用麦：16kHz 下 0.1s 恒定 -0.5（1600 样）
  session.backup = new SegmentCapture({ deviceId: 'mic-backup', deviceLabel: '备用' });
  fillChunks(session.backup, 16000, 0.1, -0.5);
  session.committed = true;
  session.activeRole = 'backup';

  const blob = session.encodeWav();
  const { info, samples } = await readPcm16(blob);

  assert.equal(info.fmt.sampleRate, TARGET_SAMPLE_RATE);
  assert.equal(info.fmt.channels, 1);
  assert.equal(info.fmt.bitsPerSample, 16);
  assert.equal(samples.length, 3200, '两路重采样后应为 1600+1600 个采样');
  assert.equal(info.dataSize, 6400);

  // 前 1600 样来自原麦（正），后 1600 样来自备用麦（负），分界精确落在 1600
  assert.ok(samples[0] > 16000, `首样应为正：${samples[0]}`);
  assert.ok(samples[1599] > 16000, `分界前一样应为正：${samples[1599]}`);
  assert.ok(samples[1600] < -16000, `分界后一样应为负：${samples[1600]}`);
  assert.ok(samples[3199] < -16000, `末样应为负：${samples[3199]}`);
  // 拼接点两侧没有插入零采样（不补静音）
  assert.notEqual(samples[1599], 0);
  assert.notEqual(samples[1600], 0);

  const stats = session.snapshotStats();
  assert.equal(stats.switched, true);
  assert.equal(stats.sources.length, 2);
  assert.equal(stats.sources[0].role, 'primary');
  assert.equal(stats.sources[0].included, true);
  assert.equal(stats.sources[1].role, 'backup');
  assert.equal(stats.sources[1].included, true);
});

test('未提交交接时，备用麦已有分块也不进入 WAV（等待期数据隔离）', async () => {
  const session = new SegmentSession();
  fillChunks(session.primary, 16000, 0.1, 0.25);
  session.backup = new SegmentCapture();
  fillChunks(session.backup, 16000, 0.1, -0.9);
  // committed 保持 false（仍在等待新麦音频/尚未交接）

  const blob = session.encodeWav();
  const { info, samples } = await readPcm16(blob);
  assert.equal(samples.length, 1600, '只应包含原麦的 1600 样');
  assert.equal(info.dataSize, 3200);
  assert.ok(samples.every((s) => s > 0), '全部应为原麦正电平');
  const stats = session.snapshotStats();
  assert.equal(stats.switched, false);
  assert.equal(stats.sources[1].included, false);
});

test('备用麦 getUserMedia 失败：相位 FAILED、错误名保留、失败路被释放、原麦未被停止', async () => {
  const restoreNavigator = stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async () => {
        const err = new Error('Requested device not found');
        err.name = 'NotFoundError';
        throw err;
      },
    },
  });
  try {
    const session = new SegmentSession();
    const result = await session.requestSwitch('mic-missing', '不存在的麦');
    assert.equal(result.ok, false);
    assert.equal(result.error.name, 'NotFoundError');
    assert.equal(session.switchPhase, SWITCH_PHASE.FAILED);
    assert.equal(session.committed, false);
    assert.ok(session.switchError);
    // 失败的备用采集器已执行清理
    assert.equal(session.backup.stopCalled, true);
    // 原麦完全未被触碰
    assert.equal(session.primary.stopCalled, false);

    await session.stop();
    assert.equal(session.primary.stopCalled, true);
  } finally {
    restoreNavigator();
  }
});

test('整段已停止后再请求换麦：直接 cancelled，不再打开任何设备', async () => {
  const session = new SegmentSession();
  await session.stop();
  const result = await session.requestSwitch('mic-x', 'X');
  assert.deepEqual(result, { ok: false, cancelled: true });
  assert.equal(session.backup, null);
});

test('门控阈值接缝可设置/复位', () => {
  assert.equal(setSwitchGateMinChunks(99), 99);
  assert.equal(setSwitchGateMinChunks(0), null);
  assert.equal(setSwitchGateMinChunks('abc'), null);
});

// 最小 Web Audio 假图：记录创建的 ScriptProcessor，测试可向其投递音频事件
function installFakeAudioStack() {
  const processors = [];

  class FakeProcessor {
    constructor() { this.onaudioprocess = null; this.connected = []; }
    connect(node) { this.connected.push(node); }
    disconnect() {}
  }
  class FakeGain {
    constructor() { this.gain = { value: 1 }; }
    connect() {}
    disconnect() {}
  }
  class FakeSource {
    constructor(stream) { this.stream = stream; }
    connect() {}
    disconnect() {}
  }
  class FakeAudioContext {
    constructor() {
      this.sampleRate = TARGET_SAMPLE_RATE;
      this.state = 'running';
      this.closed = false;
    }
    resume() { return Promise.resolve(); }
    createMediaStreamSource(stream) { return new FakeSource(stream); }
    createScriptProcessor() {
      const p = new FakeProcessor();
      processors.push(p);
      return p;
    }
    createGain() { return new FakeGain(); }
    async close() { this.closed = true; }
  }

  const fakeTrack = {
    label: '假备用麦',
    readyState: 'live',
    getSettings: () => ({ deviceId: 'mic-backup', sampleRate: TARGET_SAMPLE_RATE }),
    addEventListener() {},
    stop() { this.stopped = true; },
  };
  const fakeStream = { getAudioTracks: () => [fakeTrack], getTracks: () => [fakeTrack] };

  const restoreAudio = stubGlobal('AudioContext', FakeAudioContext);
  const restoreNav = stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async (constraints) => {
        assert.equal(constraints.audio.deviceId.exact, 'mic-backup');
        return fakeStream;
      },
    },
  });
  return {
    processors,
    fakeTrack,
    restore() {
      restoreNav();
      restoreAudio();
    },
  };
}

function fireChunk(processor, value = 0.4, length = 128) {
  const channel = new Float32Array(length).fill(value);
  processor.onaudioprocess({
    inputBuffer: {
      numberOfChannels: 1,
      length,
      getChannelData: () => channel,
    },
  });
}

test('完整换麦成功路径：备用麦到达 2 个音频块后提交交接，原麦释放，WAV 含新麦数据', async () => {
  const stack = installFakeAudioStack();
  setSwitchGateMinChunks(2);
  try {
    const session = new SegmentSession();
    // 原麦已有一点内容（模拟交接前的录音）
    fillChunks(session.primary, TARGET_SAMPLE_RATE, 0.05, 0.1);

    const switchPromise = session.requestSwitch('mic-backup', '假备用麦');

    // 等待会话进入 waiting 且假处理器已挂回调
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (session.switchPhase === SWITCH_PHASE.WAITING && stack.processors.length > 0
        && typeof stack.processors[0].onaudioprocess === 'function') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(session.switchPhase, SWITCH_PHASE.WAITING);

    // 新麦送来两块音频
    fireChunk(stack.processors[0], 0.6, 128);
    fireChunk(stack.processors[0], 0.6, 128);

    const result = await switchPromise;
    assert.deepEqual(result, { ok: true });
    assert.equal(session.switchPhase, SWITCH_PHASE.DONE);
    assert.equal(session.committed, true);
    assert.equal(session.activeRole, 'backup');
    assert.equal(session.primary.stopCalled, true, '交接时原麦应被停止释放');
    assert.equal(session.backup.stopCalled, false, '交接后备用麦仍在录');
    assert.equal(session.backup.chunkCount, 2);

    const blob = session.encodeWav();
    const { samples } = await readPcm16(blob);
    // 原麦 800 样（0.05s*16k）+ 备用麦 256 样（2*128）
    assert.equal(samples.length, 800 + 256);
    assert.ok(samples[800] > 10000, '交接后的样本来自备用麦正电平');

    await session.stop();
    assert.equal(session.backup.stopCalled, true, '停段后备用麦也释放');
    assert.equal(stack.fakeTrack.stopped, true);
  } finally {
    setSwitchGateMinChunks(null);
    stack.restore();
  }
});

test('等待门控期间停录：换麦取消，已到达的备用麦数据不进 WAV，两路均释放', async () => {
  const stack = installFakeAudioStack();
  setSwitchGateMinChunks(100000); // 门控永远不满足，确定性停在 waiting
  try {
    const session = new SegmentSession();
    fillChunks(session.primary, TARGET_SAMPLE_RATE, 0.1, 0.3);

    const switchPromise = session.requestSwitch('mic-backup', '假备用麦');
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (session.switchPhase === SWITCH_PHASE.WAITING && stack.processors.length > 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(session.switchPhase, SWITCH_PHASE.WAITING);

    // 备用麦其实已经送了几块音频，但门控阈值被调高
    fireChunk(stack.processors[0], 0.9, 128);
    fireChunk(stack.processors[0], 0.9, 128);

    // 用户在等待中立即停录
    await session.stop();
    // 门控 tick 最迟 60ms 后看到 stopped 并结束 requestSwitch
    const result = await Promise.race([
      switchPromise,
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 1000)),
    ]);
    assert.equal(result.cancelled, true);
    assert.equal(session.committed, false);

    const blob = session.encodeWav();
    const { samples } = await readPcm16(blob);
    assert.equal(samples.length, 1600, 'WAV 只含原麦 0.1s，备用麦数据被排除');
    assert.ok(samples[0] > 8000 && samples[0] < 12000, '原麦电平 0.3 对应约 9830');
    assert.equal(session.backup.stopCalled, true);
    assert.equal(stack.fakeTrack.stopped, true);
  } finally {
    setSwitchGateMinChunks(null);
    stack.restore();
  }
});
