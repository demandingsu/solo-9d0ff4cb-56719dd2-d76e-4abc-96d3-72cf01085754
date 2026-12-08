// 换麦自测共享的“双麦克风”注入脚本（在浏览器页面上下文执行）。
// 用法：context.addInitScript(switchMicStub, mode)
//   mode='ok'   两次 GUM 成功：primary=250Hz，backup=1000Hz（按 deviceId 路由）
//   mode='fail' 备用麦 GUM 延迟后抛 NotFoundError（模拟设备打不开）
//   mode='late' 备用麦 GUM 返回受控 Promise，页面里调
//               window.__switchStub.resolveBackup() 才完成（模拟新麦迟来）
//
// 桩同时伪造 enumerateDevices（两个带中文名的 audioinput）与轨道 stop 记录，
// 供频谱归属、释放顺序、迟来数据隔离等客观断言使用。

export function switchMicStub(mode) {
  const DEVICES = [
    { deviceId: 'mic-primary', kind: 'audioinput', label: '主麦-USB-A-250' },
    { deviceId: 'mic-backup', kind: 'audioinput', label: '备用麦-USB-B-1000' },
  ];
  const state = { calls: [], stops: [], events: [], backupResolve: null, backupAttempts: 0 };
  window.__switchStub = state;
  const stubSleep = (ms) => new Promise((r) => setTimeout(r, ms));

  Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
    configurable: true,
    value: async () => DEVICES.map((d) => ({ ...d, groupId: 'grp' })),
  });

  function makeToneStream(role, freq) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const actx = new Ctx();
    const dest = actx.createMediaStreamDestination();
    const osc = actx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = freq;
    const gain = actx.createGain();
    gain.gain.value = 0.9;
    osc.connect(gain);
    gain.connect(dest);
    osc.start();
    const stream = dest.stream;
    const track = stream.getAudioTracks()[0];
    if (track) {
      const label = role === 'primary' ? DEVICES[0].label : DEVICES[1].label;
      try { Object.defineProperty(track, 'label', { configurable: true, value: label }); } catch { /* noop */ }
      track.getSettings = () => ({
        deviceId: role === 'primary' ? 'mic-primary' : 'mic-backup',
        sampleRate: actx.sampleRate,
        channelCount: 1,
      });
      const origStop = track.stop.bind(track);
      track.stop = function wrappedStop() {
        state.stops.push({ role, at: Date.now() });
        state.events.push({ type: 'track-stop', role, at: Date.now() });
        try { osc.stop(); } catch { /* noop */ }
        try { actx.close(); } catch { /* noop */ }
        return origStop();
      };
      track.addEventListener('ended', () => {
        try { osc.stop(); } catch { /* noop */ }
        try { actx.close(); } catch { /* noop */ }
      });
    }
    return stream;
  }

  Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
    configurable: true,
    value: async function getUserMedia(constraints) {
      const audio = constraints && constraints.audio;
      const deviceId = (audio && audio.deviceId && (audio.deviceId.exact || audio.deviceId)) || null;
      const role = deviceId === 'mic-backup' ? 'backup' : 'primary';
      state.calls.push({ role, deviceId, at: Date.now() });
      state.events.push({ type: 'gum-call', role, deviceId, at: Date.now() });

      if (role === 'backup') {
        state.backupAttempts += 1;
        if (mode === 'fail') {
          await stubSleep(250);
          state.events.push({ type: 'gum-reject', role, name: 'NotFoundError', at: Date.now() });
          const err = new Error('Requested device not found (switch stub)');
          err.name = 'NotFoundError';
          throw err;
        }
        if (mode === 'late') {
          await new Promise((resolve) => { state.backupResolve = resolve; });
          state.events.push({ type: 'gum-resolved-late', role, at: Date.now() });
        }
      }

      const freq = role === 'primary' ? 250 : 1000;
      const stream = makeToneStream(role, freq);
      state.events.push({ type: 'gum-ok', role, freq, at: Date.now() });
      return stream;
    },
  });

  state.resolveBackup = () => {
    if (state.backupResolve) {
      const resolve = state.backupResolve;
      state.backupResolve = null;
      resolve();
      return true;
    }
    return false;
  };
  state.snapshot = () => ({
    calls: state.calls.map((c) => ({ ...c })),
    stops: state.stops.map((s) => ({ ...s })),
    events: state.events.map((e) => ({ ...e })),
    backupAttempts: state.backupAttempts,
  });
}
