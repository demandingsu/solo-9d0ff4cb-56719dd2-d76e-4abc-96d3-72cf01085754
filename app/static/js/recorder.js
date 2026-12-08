// 录音采集器与“段内换麦”会话。
//
// 两层隔离原则（对应“旧段/旧麦晚到的收音数据不能串进任何段”）：
// 1. 每一段都 new 一个独立的 SegmentSession；会话内每一路麦克风（原麦/备用麦）
//    又各有一个独立的 SegmentCapture：独立的 MediaStream、AudioContext、
//    ScriptProcessor 节点和只属于这一路的 chunks 数组；不存在跨路共享缓冲。
// 2. 音频回调是实例闭包，永远只写自己这一个 capture 的 chunks。
// 3. SegmentCapture.stop() 先把 dead 置 true 再断开节点/停止轨道/关闭上下文；
//    之后若仍有排队晚到的 audioprocess 事件，只会计入 lateChunksAfterStop 并丢弃。
// 4. SegmentSession 的换麦状态机保证：备用麦真正送来音频之前不交接，交接前 WAV
//    只含原麦；提交交接后才把备用麦分块按先后拼进同一段；任何时刻 stop() 都会
//    置 stopped 并释放两路，未提交的备用麦数据（含停录后才拿到的新麦）永不入段。
// 5. 控制器另有递增的录制代号与 live.session 引用校验，UI 电平回调也带归属检查。

import { resampleToTarget, encodeWavPcm16, TARGET_SAMPLE_RATE } from './wav.js';

/** 把一路采集器的全部分块合并，并按该路上下文采样率重采样到目标率（单声道 Float32）。 */
export function captureToMono(cap, targetRate = TARGET_SAMPLE_RATE) {
  const raw = new Float32Array(cap.totalSamples);
  let offset = 0;
  for (const chunk of cap.chunks) {
    raw.set(chunk, offset);
    offset += chunk.length;
  }
  return resampleToTarget(raw, cap.contextRate || targetRate, targetRate);
}

export class SegmentCapture {
  constructor(options = {}) {
    this.targetRate = options.targetRate ?? TARGET_SAMPLE_RATE;
    this.id = (globalThis.crypto?.randomUUID?.() ?? `cap-${Date.now()}-${Math.random().toString(16).slice(2)}`);

    /** 精确指定的音频输入设备 id；null/空串表示系统默认麦 */
    this.deviceId = options.deviceId ? String(options.deviceId) : null;
    this.deviceLabel = options.deviceLabel || '';
    this.trackSettings = null;
    this.trackEnded = false;

    /** @type {Float32Array[]} 本路原始 PCM 分块（上下文采样率、已下混单声道） */
    this.chunks = [];
    this.totalSamples = 0;
    this.chunkCount = 0;
    this.lateChunksAfterStop = 0;

    this.stream = null;
    this.ctx = null;
    this.source = null;
    this.processor = null;
    this.muteGain = null;

    this.contextRate = null;
    this.startedAt = null;
    this.endedAt = null;
    this.dead = false;
    this.stopCalled = false;
    this.startPromise = null;

    this.onLevel = null;
    /** 每收到一个有效音频块后回调（自测/交接门控可用） */
    this.onChunk = null;
  }

  /** 当前音轨上报的设备标签（授权/桩环境下可能为空，调用方回退到选择时的名称）。 */
  get label() {
    return this.deviceLabel || this.trackSettings?.label || this.stream?.getAudioTracks?.()[0]?.label || '';
  }

  get resolvedDeviceId() {
    return this.deviceId || this.trackSettings?.deviceId || null;
  }

  /** 是否已确实收到音频帧（交接门控的客观条件）。 */
  get hasAudioDelivery() {
    return this.chunkCount > 0 && this.totalSamples > 0;
  }

  /** 音频线程事件在主线程的回调；绑定到本实例，不访问任何“全局当前段”。 */
  handleAudioProcess(event) {
    this.chunkCount += 1;
    if (this.dead) {
      // 停止后才到达的旧段数据：计数并丢弃
      this.lateChunksAfterStop += 1;
      return;
    }

    const input = event?.inputBuffer;
    if (!input) return;
    const channelCount = input.numberOfChannels || 1;
    const length = input.length || 0;
    const mixed = new Float32Array(length);
    for (let c = 0; c < channelCount; c += 1) {
      const data = input.getChannelData(c);
      for (let i = 0; i < length; i += 1) {
        mixed[i] += data[i] / channelCount;
      }
    }
    this.chunks.push(mixed);
    this.totalSamples += length;

    if (typeof this.onChunk === 'function') {
      try { this.onChunk(this); } catch { /* 分块回调异常不影响录音 */ }
    }

    // 电平表（RMS），供 UI 使用
    let sumSq = 0;
    for (let i = 0; i < length; i += 1) sumSq += mixed[i] * mixed[i];
    const rms = length ? Math.sqrt(sumSq / length) : 0;
    if (typeof this.onLevel === 'function') {
      try { this.onLevel(rms); } catch { /* 电平回调异常不影响录音 */ }
    }
  }

  start() {
    this.startPromise = this._start();
    return this.startPromise;
  }

  async _start() {
    this.startedAt = Date.now();

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('当前浏览器不支持麦克风采集（navigator.mediaDevices.getUserMedia 不可用）');
    }

    const audioConstraints = {
      channelCount: { ideal: 1 },
      sampleRate: { ideal: this.targetRate },
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    };
    // 选定具体设备时用 exact，让“准备失败”如实暴露（设备不存在/被占用），
    // 而不是被浏览器悄悄替换成另一个麦——换麦语义必须指向访员选中的那只。
    if (this.deviceId) audioConstraints.deviceId = { exact: this.deviceId };

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints,
      video: false,
    });

    const track = this.stream.getAudioTracks?.()[0] || null;
    if (track) {
      try { this.trackSettings = track.getSettings?.() || null; } catch { this.trackSettings = null; }
      if (!this.deviceLabel) this.deviceLabel = track.label || '';
      track.addEventListener?.('ended', () => { this.trackEnded = true; });
    }

    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioCtx) throw new Error('当前浏览器不支持 Web Audio API');
    try {
      this.ctx = new AudioCtx({ sampleRate: this.targetRate });
    } catch {
      this.ctx = new AudioCtx();
    }
    this.contextRate = this.ctx.sampleRate;
    if (this.ctx.state === 'suspended') {
      try { await this.ctx.resume(); } catch { /* 首次点击手势内通常可恢复 */ }
    }

    this.source = this.ctx.createMediaStreamSource(this.stream);

    // ScriptProcessor 已废弃但在所有目标浏览器仍可用，且分块边界/回调归属最直观；
    // 4096 帧一块。输入 1 声道（浏览器会把多声道输入下混），输出 1 声道。
    this.processor = this.ctx.createScriptProcessor(4096, 1, 1);
    this.processor.onaudioprocess = (event) => this.handleAudioProcess(event);

    // 处理器必须连到目的地才会持续触发 onaudioprocess；
    // 经零增益节点连接，避免麦克风外放产生啸叫/监听。
    this.muteGain = this.ctx.createGain();
    this.muteGain.gain.value = 0;

    this.source.connect(this.processor);
    this.processor.connect(this.muteGain);
    this.muteGain.connect(this.ctx.destination);
  }

  /**
   * 停止采集并释放设备。可在权限弹窗尚未返回时调用：会等待 start 完成/失败。
   * 幂等。
   */
  async stop() {
    if (this.stopCalled) return;
    this.stopCalled = true;

    // 若 start 仍在等待权限，先等它落定；失败则没有节点需要清理
    if (this.startPromise) {
      try { await this.startPromise; } catch { /* 启动失败由调用方处理 */ }
    }

    // 关键：先封死回调入口，再拆图、停轨、关上下文
    this.dead = true;
    this.endedAt = Date.now();

    try { this.processor?.disconnect(); } catch { /* noop */ }
    try { this.source?.disconnect(); } catch { /* noop */ }
    try { this.muteGain?.disconnect(); } catch { /* noop */ }
    try {
      this.stream?.getTracks().forEach((track) => {
        try { track.stop(); } catch { /* noop */ }
      });
    } catch { /* noop */ }
    try { await this.ctx?.close(); } catch { /* noop */ }
  }

  /** 合并分块 → 重采样到 16k 单声道 → 编码 WAV Blob（单路采集器）。 */
  encodeWav() {
    const mono = captureToMono(this, this.targetRate);
    return encodeWavPcm16(mono, this.targetRate);
  }

  /** 释放已编码/已弃用段的原始分块内存（统计信息已快照）。 */
  releaseBuffers() {
    this.chunks = [];
    this.totalSamples = 0;
  }

  snapshotStats() {
    return {
      chunkCount: this.chunkCount,
      lateChunksAfterStop: this.lateChunksAfterStop,
      rawSamples: this.totalSamples,
      contextRate: this.contextRate,
      targetRate: this.targetRate,
      capturedMs: this.contextRate ? Math.round((this.totalSamples / this.contextRate) * 1000) : null,
    };
  }

  /** 自测用：直接投递一个伪造的晚到音频事件，验证 dead 守卫与归属隔离。 */
  injectLateEvent(value = 1) {
    const length = 64;
    const channel = new Float32Array(length).fill(value);
    const fakeEvent = {
      inputBuffer: {
        numberOfChannels: 1,
        length,
        getChannelData: () => channel,
      },
    };
    this.handleAudioProcess(fakeEvent);
  }

  get elapsedMs() {
    return (this.endedAt ?? Date.now()) - (this.startedAt ?? Date.now());
  }
}

// ---------------------------------------------------------------- 段内换麦会话

export const SWITCH_PHASE = Object.freeze({
  IDLE: 'idle',                 // 尚未请求换麦
  STARTING: 'starting',         // 备用麦 getUserMedia / 建图中（原麦照常录）
  WAITING: 'waiting',           // 备用麦已起，等待它真正送来音频块
  COMMITTING: 'committing',     // 音频已到，正在交接（停止并释放原麦）
  DONE: 'done',                 // 交接完成：本段此后只收备用麦
  FAILED: 'failed',             // 备用麦准备失败：原因已上报，原麦继续录
  CANCELLED: 'cancelled',       // 等待/交接期间本段被停止：换麦作废、新麦释放
});

const SWITCH_BUSY_PHASES = new Set([
  SWITCH_PHASE.STARTING,
  SWITCH_PHASE.WAITING,
  SWITCH_PHASE.COMMITTING,
]);

/**
 * 自测接缝：把“收到多少个音频块才允许交接”的门控阈值调大，
 * 以便确定性地停在 WAITING 相位测试“等待中停录”。生产默认 2 块。
 */
let gateMinChunksOverride = null;
export function setSwitchGateMinChunks(value) {
  const n = Number(value);
  gateMinChunksOverride = Number.isFinite(n) && n > 0 ? n : null;
  return gateMinChunksOverride;
}

/**
 * 一段访谈录音的采集会话：包含开录时的原麦 primary，以及用户中途选择的
 * 备用麦 backup。换麦是“先等新麦音频、再原子交接”的两阶段过程：
 *
 *   primary 一直录 → requestSwitch(device)
 *     → backup 启动（失败：FAILED，primary 不受影响）
 *     → 等 backup 确实收到音频块
 *     → 提交：停掉并释放 primary，committed=true，当前源切到 backup
 *   任意时刻 stop()：stopped=true，两路都释放；未提交的 backup 数据不进 WAV。
 *
 * 最终 WAV = primary 已采集 PCM（按其上下文率重采样到 16k）
 *           + committed 后 backup 已采集 PCM（同样重采样），
 *           两段单声道 Float32 首尾直接拼接，绝不补静音。
 */
export class SegmentSession {
  constructor(options = {}) {
    this.targetRate = options.targetRate ?? TARGET_SAMPLE_RATE;
    this.id = (globalThis.crypto?.randomUUID?.() ?? `session-${Date.now()}-${Math.random().toString(16).slice(2)}`);

    /** 第一路：开始录制时的麦克风（默认设备或开录前选定的设备） */
    this.primary = new SegmentCapture({
      targetRate: this.targetRate,
      deviceId: options.primaryDeviceId ?? null,
      deviceLabel: options.primaryLabel || '',
    });
    this.primary.onLevel = (rms) => {
      // 交接前电平表只反映原麦
      if (this.activeRole === 'primary' && !this.stopped && typeof this.onLevel === 'function') {
        this.onLevel(rms, 'primary');
      }
    };

    /** 第二路：换麦目标，请求换麦时才创建；失败/取消/停录都会释放 */
    this.backup = null;

    this.activeRole = 'primary'; // 'primary' | 'backup'
    this.committed = false;     // 是否已完成交接（只有提交后 backup 才入段）
    this.stopped = false;       // 整段是否已请求停止
    this.stopCalled = false;

    this.switchPhase = SWITCH_PHASE.IDLE;
    this.switchError = null;
    this.switchRequestedAt = null;
    this.switchCommittedAt = null;

    this.endedAt = null;
    this._gateTimer = null;

    /** @type {(rms:number, role:'primary'|'backup')=>void|null} */
    this.onLevel = null;
    /** 换麦相位/状态变化回调（驱动 UI） */
    this.onSwitchChange = null;
  }

  get startedAt() {
    return this.primary.startedAt;
  }

  start() {
    return this.primary.start();
  }

  isSwitchBusy() {
    return SWITCH_BUSY_PHASES.has(this.switchPhase);
  }

  _emit(detail) {
    if (typeof this.onSwitchChange === 'function') {
      try { this.onSwitchChange(this.switchSnapshot(), detail); } catch { /* UI 回调异常不影响采集 */ }
    }
  }

  _sourceInfo(cap, role, included) {
    if (!cap) return null;
    const stats = cap.snapshotStats();
    return {
      role,
      included,
      label: cap.label || (role === 'primary' ? '系统默认麦克风' : '备用麦克风'),
      deviceId: cap.resolvedDeviceId,
      chunkCount: stats.chunkCount,
      totalSamples: stats.rawSamples,
      contextRate: stats.contextRate,
      capturedMs: stats.capturedMs,
      lateChunksAfterStop: stats.lateChunksAfterStop,
      trackEnded: cap.trackEnded,
    };
  }

  switchSnapshot() {
    return {
      phase: this.switchPhase,
      committed: this.committed,
      activeRole: this.activeRole,
      requestedAt: this.switchRequestedAt,
      committedAt: this.switchCommittedAt,
      error: this.switchError
        ? { name: this.switchError.name || 'Error', message: this.switchError.message || String(this.switchError) }
        : null,
      primary: this._sourceInfo(this.primary, 'primary', true),
      backup: this.backup ? this._sourceInfo(this.backup, 'backup', this.committed) : null,
    };
  }

  /**
   * 请求把本段收音交接给 deviceId 指定的备用麦。
   * 成功返回 { ok:true }；准备失败返回 { ok:false, error }（原麦继续录）；
   * 若期间整段被停止，返回 { ok:false, cancelled:true }，新麦已释放且不入段。
   */
  async requestSwitch(deviceId, label = '') {
    if (this.stopped || this.stopCalled) return { ok: false, cancelled: true };
    if (this.committed) return { ok: false, done: true };
    if (this.isSwitchBusy()) return { ok: false, busy: true };

    const targetId = deviceId ? String(deviceId) : null;
    this.switchError = null;
    this.switchRequestedAt = Date.now();
    this.switchPhase = SWITCH_PHASE.STARTING;

    const backup = new SegmentCapture({ targetRate: this.targetRate, deviceId: targetId, deviceLabel: label || '' });
    backup.onLevel = (rms) => {
      // 只有真正交接后，备用麦电平才驱动电平表
      if (this.committed && this.activeRole === 'backup' && !this.stopped
        && typeof this.onLevel === 'function') {
        this.onLevel(rms, 'backup');
      }
    };
    this.backup = backup;
    this._emit();

    // ---- 1) 启动备用麦（getUserMedia + 图）。失败不触碰原麦 ----
    try {
      await backup.start();
    } catch (err) {
      if (this.stopped) {
        this.switchPhase = SWITCH_PHASE.CANCELLED;
        this._emit({ cancelled: true });
        return { ok: false, cancelled: true };
      }
      this.switchPhase = SWITCH_PHASE.FAILED;
      this.switchError = err;
      try { await backup.stop(); } catch { /* noop */ }
      this._emit({ ok: false, error: err });
      return { ok: false, error: err };
    }

    // 启动期间本段已被停止（典型：权限/设备打开耗时，用户先点了停录）
    if (this.stopped) {
      await backup.stop().catch(() => {});
      this.switchPhase = SWITCH_PHASE.CANCELLED;
      this._emit({ cancelled: true });
      return { ok: false, cancelled: true };
    }

    // ---- 2) 等新麦真正送来音频块；等待期间原麦照常采集 ----
    this.switchPhase = SWITCH_PHASE.WAITING;
    this._emit();
    const minChunks = gateMinChunksOverride ?? 2;
    const delivered = await this._waitForAudio(backup, minChunks, 10000);

    if (this.stopped) {
      await backup.stop().catch(() => {});
      this.switchPhase = SWITCH_PHASE.CANCELLED;
      this._emit({ cancelled: true });
      return { ok: false, cancelled: true };
    }
    if (!delivered) {
      const err = new Error('备用麦克风已打开，但 10 秒内没有送来音频；请检查设备连接或是否被其他应用占用');
      this.switchPhase = SWITCH_PHASE.FAILED;
      this.switchError = err;
      try { await backup.stop(); } catch { /* noop */ }
      this._emit({ ok: false, error: err });
      return { ok: false, error: err };
    }

    // ---- 3) 提交交接：先翻相位，再释放原麦。提交点之后只收新麦 ----
    this.switchPhase = SWITCH_PHASE.COMMITTING;
    this._emit();
    try {
      await this.primary.stop();
    } catch { /* 原麦清理异常不阻断交接 */ }

    // 与用户停录竞速：若 stop() 已介入，绝不提交备用麦
    if (this.stopped || this.stopCalled) {
      await backup.stop().catch(() => {});
      this.switchPhase = SWITCH_PHASE.CANCELLED;
      this._emit({ cancelled: true });
      return { ok: false, cancelled: true };
    }

    this.committed = true;
    this.activeRole = 'backup';
    this.switchCommittedAt = Date.now();
    this.switchPhase = SWITCH_PHASE.DONE;
    this._emit({ ok: true });
    return { ok: true };
  }

  /** 轮询等待备用麦音频块到达；stop() 会立即唤醒并返回 false。 */
  _waitForAudio(cap, minChunks, timeoutMs) {
    return new Promise((resolve) => {
      const started = Date.now();
      const tick = () => {
        if (this.stopped) {
          clearInterval(timer);
          this._gateTimer = null;
          resolve(false);
          return;
        }
        if (cap.chunkCount >= minChunks && cap.totalSamples > 0) {
          clearInterval(timer);
          this._gateTimer = null;
          resolve(true);
          return;
        }
        if (Date.now() - started >= timeoutMs) {
          clearInterval(timer);
          this._gateTimer = null;
          resolve(false);
        }
      };
      const timer = setInterval(tick, 60);
      this._gateTimer = timer;
      tick();
    });
  }

  /**
   * 停止整段会话并释放全部麦克风。幂等。
   * 可在换麦尚未返回时调用：两路 capture 的 stop() 都会等待各自 start 落定后清理，
   * 因此“停录后才拿到的新麦”也会被立即停止轨道、关闭上下文。
   */
  async stop() {
    if (this.stopCalled) return;
    this.stopCalled = true;
    this.stopped = true;
    this.endedAt = Date.now();
    // 注意：不清空 _gateTimer——等待门控的轮询 tick 会先看到 stopped 并自行
    // clearInterval + resolve(false)，让 requestSwitch 的取消分支完成清理与回调。
    const jobs = [this.primary.stop()];
    if (this.backup) jobs.push(this.backup.stop());
    await Promise.allSettled(jobs);
  }

  /**
   * 编码整段 WAV：交接前的原麦 PCM 与交接后的备用麦 PCM 分别重采样到
   * 16 kHz 单声道，再按先后拼接成一条 Float32 流编码；不插入任何静音。
   * 未提交交接时 backup 即使已有分块也不包含在内。
   */
  encodeWav() {
    const parts = [captureToMono(this.primary, this.targetRate)];
    if (this.committed && this.backup) {
      parts.push(captureToMono(this.backup, this.targetRate));
    }
    const totalSamples = parts.reduce((n, part) => n + part.length, 0);
    const merged = new Float32Array(totalSamples);
    let offset = 0;
    for (const part of parts) {
      merged.set(part, offset);
      offset += part.length;
    }
    return encodeWavPcm16(merged, this.targetRate);
  }

  releaseBuffers() {
    this.primary.releaseBuffers();
    this.backup?.releaseBuffers();
  }

  _capturedMs() {
    const msOf = (cap, included) => {
      if (!included || !cap?.contextRate) return 0;
      return Math.round((cap.totalSamples / cap.contextRate) * 1000);
    };
    return msOf(this.primary, true) + msOf(this.backup, this.committed);
  }

  snapshotStats() {
    const primaryStats = this.primary.snapshotStats();
    const backupStats = this.backup ? this.backup.snapshotStats() : null;
    const backupInSegment = this.committed && Boolean(this.backup);
    return {
      switched: this.committed,
      switchPhase: this.switchPhase,
      switchError: this.switchError
        ? `${this.switchError.name || 'Error'}: ${this.switchError.message || String(this.switchError)}`
        : null,
      switchRequestedAt: this.switchRequestedAt,
      switchCommittedAt: this.switchCommittedAt,
      sources: [
        this._sourceInfo(this.primary, 'primary', true),
        ...(this.backup ? [this._sourceInfo(this.backup, 'backup', this.committed)] : []),
      ],
      // 以下聚合字段保持与旧版 SegmentCapture 快照同形，供卡片与既有自测读取
      chunkCount: primaryStats.chunkCount
        + (backupInSegment && backupStats ? backupStats.chunkCount : 0),
      lateChunksAfterStop: primaryStats.lateChunksAfterStop
        + (backupStats ? backupStats.lateChunksAfterStop : 0),
      rawSamples: primaryStats.rawSamples
        + (backupInSegment && backupStats ? backupStats.rawSamples : 0),
      contextRate: primaryStats.contextRate,
      targetRate: this.targetRate,
      capturedMs: this._capturedMs(),
    };
  }

  /** 自测兼容：向原麦投递伪造晚到事件（旧 E2E 的 fireLateCallback(seq) 走这里）。 */
  injectLateEvent(value = 1) {
    this.primary.injectLateEvent(value);
    return this.primary.snapshotStats();
  }

  /** 自测用：向备用麦投递伪造晚到事件，验证停录后的新麦数据被 dead 守卫丢弃。 */
  injectBackupLateEvent(value = 1) {
    if (!this.backup) return null;
    this.backup.injectLateEvent(value);
    return this.backup.snapshotStats();
  }

  get elapsedMs() {
    return (this.endedAt ?? Date.now()) - (this.startedAt ?? Date.now());
  }
}
