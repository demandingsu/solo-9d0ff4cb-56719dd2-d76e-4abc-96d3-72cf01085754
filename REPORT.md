# 交付说明与自测报告：口述访谈分段录音台

- **v1.1（2026-12-08）：段内备用麦切换** —— 实现、实测与未完成项见下文「**第二部分：换麦功能 v1.1 报告**」。本轮全部自测通过：Python 6 项、Node 12 项、原 E2E 回归 43/43、换麦专项 E2E 44/44，浏览器 0 页面错误。
- 第一部分（第 1–6 节，日期 2026-12-07）为分段录音台基线 v1.0 的交付报告，仍然有效；其 43 项 E2E 在本轮重构后**原样回归通过**。

---

# 第二部分：换麦功能 v1.1 报告（2026-12-08）

## S1. 任务要求与实现对照

| 任务要求 | 实现 | 实测证据 |
|---|---|---|
| 访谈录到一半，访员可先选好备用麦，需要时再按换麦 | 录音面板新增「备用麦」下拉（`#micSelect`，来自 `enumerateDevices`，授权/`devicechange`/手动「刷新设备」后更新，选项标注「（当前原麦）」）与「⇄ 换麦到备用麦」按钮（`#btnSwitchMic`）。下拉在开录前即可选择，选择在本页会话内保留；录制中选好后随时可按 | S6：开录前 `selectOption('mic-backup')` 值正确；未录制时按钮禁用；录制后按钮可用 |
| 等新麦送来音频才接手，等待时原麦照常录 | `SegmentSession.requestSwitch()` 状态机 `idle→starting→waiting→committing→done`：备用麦 `SegmentCapture` 启动成功后进入 `waiting`，轮询到备用麦收到 ≥2 个音频块（`chunkCount≥2 && totalSamples>0`，门控阈值有自测接缝）才提交；等待期间电平表/计时只归属原麦，原麦采集不中断 | S6：交接快照 `primary chunks=7/1792ms`、`backup chunks=2/512ms` 时才 `done`；S7 失败前计时 `00:01.0→00:02.1`；截图 `switch-03-waiting-audio.png` 琥珀等待态 |
| 新麦开不了就提示原因，原麦继续录 | 备用麦启动失败（`NotFound/NotReadable/NotAllowed/Overconstrained` 等）→ 相位 `failed`、错误经 `describeMicError()` 翻成中文显示在 `#switchStatus` 红色状态条；失败的备用采集器立即 `stop()` 释放；**不触碰原麦**；按钮/下拉恢复可用，可改选设备重试 | S7：桩抛 `NotFoundError` → 状态条「没有检测到麦克风设备，请连接麦克风后重试。原麦没有中断、仍在继续录制…」；`liveSeq=1`、当前麦仍「主麦-USB-A-250」、桩记录原麦无 `track-stop`；截图 `switch-06-prepare-failed.png` |
| 交接前只收原麦，交接后只收新麦；两路按先后接成同一段 WAV，不补静音；照常试听保留 | 提交时先翻 `committing`，再 `await primary.stop()` 释放原麦，然后置 `committed=true、activeRole='backup'`；`SegmentSession.encodeWav()` 把原麦、（仅 committed 时的）备用麦分块**各自按自身上下文采样率重采样到 16k 单声道**，再按顺序拼成一条 Float32 流编码一个 WAV。review 卡新增青色「段内换麦链路」行；保留/IndexedDB/整场合并链路零改动 | S6：下载 `switch-success.wav`（114732 B，3.584s），16k/mono/s16；**采样数 57344 = 原麦 28672 + 备用麦 28672，拼接不增删采样**；频率轨迹中位数前段 250 Hz、后段 1000 Hz；边界 `maxSilence=60ms`、边界附近无 ≥80ms 静音段；卡片链路文字含两路名称与时长；保留后进入整场下载 |
| 还在等新麦时也能马上停录试听或弃段 | 换麦进行中**不设置 `uiBusy`**，两个停止钮始终可用；`onStopToReview/onStopAndDiscard` 调 `session.stop()`（置 `stopped`、并发停止两路），停止流程不等待换麦状态机走完 | S8a（试听）/S8b（弃段）：相位 `starting` 挂起时点击停止立即被接受；S8b 弃段后 `#btnStart` 立即恢复并可录第 2 段 |
| 停录后才拿到的新麦要释放，迟来收音不能写进任何段 | 三重保证：① `session.stop()` 置 `stopped`，`requestSwitch` 在每个 await 后检查该标志，未提交即走取消分支，**`committed` 永不为 true → `encodeWav` 不含备用麦**；② `SegmentCapture.stop()` 会 `await startPromise`，故 GUM 权限/设备延迟返回时，新麦一拿到就被 `dead=true` + 停轨 + 关上下文；③ 音频回调 dead 守卫把晚到块计入 `lateChunksAfterStop` 丢弃。新增 `ORAL.fireBackupLate(seq)` 与单元测试覆盖竞态 | S8a：受控延迟 GUM 在点停止 250ms 后才放行，桩记录备用麦 `gum-resolved-late` 与 `track-stop`（时间戳晚于停止点击）；`fireBackupLate(1)` 返回 `lateChunksAfterStop=1`；`switch-stop-wait-review.wav`（41004 B）主频 250、`P1000/P250=3.78e-8`；S8b 弃段路径同样记录两路 stop |
| 页面标明当前收音的麦克风 | 录音舞台新增当前麦行：状态圆点（原麦红色脉冲/备用麦青色）、`#currentMicLabel` 设备名、`#currentMicRole` 角色标签（当前收音·原麦／原麦录制中·等待新麦音频／原麦录制中·备用麦失败／当前收音·备用麦）；名称取轨道 `label`/`getSettings().deviceId`，回退到下拉所选名称/「系统默认麦克风」 | S6/S7/S8 断言全部通过；6 张截图人工目检中文与状态色正确 |
| 音频在本机浏览器处理和保存 | 架构不变：无任何音频上传路由；换麦两路 PCM 均在浏览器内拼接编码，点「保留」才写 IndexedDB；Compose 仍无数据卷 | `tests.test_server` 6 项通过，含 `test_no_audio_upload_routes`；E2E 全程 0 pageerror |
| 用 Docker Compose 启动，从录音页演示 | `docker-compose.yml`/`Dockerfile` 拓扑未变（仅前端 JS/CSS/HTML 增量，Dockerfile 拷贝 `app/` 自动包含）；用与 Dockerfile **完全相同的 CMD**（`gunicorn -w 2 --threads 4 -b 0.0.0.0:8000 app.server:app`）在本机 8000 端口实测 `/healthz` 200、页面含新换麦元素、`recorder.js` 22528 B / `app.js` 42442 B 且 CSP 200；演示脚本与 6 张状态截图见 README 与 `selftest/artifacts/shots/switch-*.png` | 见 S4.4；**本沙箱无 docker CLI/daemon 且无 root，未能真正 `docker compose up --build`**（见 S6.1） |
| 完工前核对改动；自测换麦成功、准备失败、等待中停录；交代实现/实测/未完成 | 新增 `tests/switch.test.mjs`（7 项）与 `selftest/switch-e2e.mjs`（44 项，三场景）；`run_checks.sh` 升级为四层；全量 runner 退出码 0；本报告如实记录 | `selftest/artifacts/run-checks-switch.log`、`switch-e2e-summary.json`、`switch-e2e-run.log`、6 张截图 |

## S2. 实现说明

### S2.1 代码结构（本轮新增/修改）

- `app/static/js/recorder.js`（199→598 行）
  - `SegmentCapture` 增加 `deviceId/deviceLabel`：选定设备时 getUserMedia 约束用 `deviceId: { exact }`（不允许浏览器悄悄换成别的麦，失败必须如实暴露）；启动后记录轨道 `label` 与 `getSettings()`、监听 `track ended`；新增 `hasAudioDelivery`、`onChunk` 钩子、`label/resolvedDeviceId` getter；`stop()` 幂等且先封 `dead` 再拆图停轨。
  - 新增纯函数 `captureToMono(cap, targetRate)`：合并一路分块并按**该路自己的 contextRate** 重采样到 16k（两路上下文率可能不同，不能共用一个重采样率）。
  - 新增 `SegmentSession`（一段录音一个会话，内含 primary/backup 两个独立 `SegmentCapture`）与 `SWITCH_PHASE` 状态机；`encodeWav()` 按 `primary → (committed ? backup)` 顺序输出拼接 WAV；`snapshotStats()` 输出 `sources[]`（角色/名称/设备/块数/采样/时长/晚到丢弃/是否入段）与兼容旧卡片的聚合字段；`injectLateEvent()` 转发原麦（旧 E2E 句柄兼容）、`injectBackupLateEvent()` 供新测试。
  - 导出 `setSwitchGateMinChunks()` 自测接缝（默认门控 2 块）。
- `app/static/js/app.js`（830→1145 行）
  - 设备枚举集中到 `refreshMicDevices()/renderMicSelect()`（`checkCapabilities`、开录成功后（拿权限后才有标签）、`devicechange`、手动刷新都走它），保留当前选择。
  - `onStart()` 改为创建 `SegmentSession`，电平回调带会话归属校验，`onSwitchChange → renderMicPanel()`。
  - 新增 `onSwitchMic()`、`renderMicPanel()`（当前麦标识/角色标签/按钮与下拉可用性/四色状态文案）、`showSwitchStatus()/clearSwitchStatus()`、`renderMicChain()`（SVG 麦克风图标 + 链路文案）、`micIconSvg()`。
  - 两条停止路径改用 `session.stop()/encodeWav()/snapshotStats()`，落 `rec.switched/rec.micChain`；review/saved/discarded 卡片渲染换麦链路行。
  - `debugState()` 增加 `mic{devices,backupDeviceId}` 与 `liveSwitch`；`window.ORAL` 增加 `setSwitchGateChunks()`、`fireBackupLate(seq)`，版本 1.1.0。
- `app/templates/index.html`：录音舞台内新增 `.mic-switch` 面板（当前麦行、备用麦下拉、刷新设备、换麦按钮（内联 SVG 交换图标，无内联脚本）、`#switchStatus` aria-live 状态条）；更新面板说明与 6 步工作流提示；所有新元素带稳定 id/`data-testid`。
- `app/static/css/styles.css`：新增换麦面板、圆点/角色标签四态、下拉/小按钮/青色换麦按钮（含 done 绿态）、状态条 info/waiting/ok/error 四色与 spinner、卡片链路行（flex + SVG）样式；沿用既有设计变量与 `[hidden]{display:none!important}` 约定。
- 测试与自测：`tests/switch.test.mjs`（新，7 项 node:test，含假 Web Audio 图驱动完整提交竞态）；`tests/test_server.py` 标记增至 13 个并新增 `test_recorder_module_exports_switch_session`（共 6 项）；`selftest/switch-stub.mjs`（新，共享双麦注入桩 `ok/fail/late` 三模式）；`selftest/switch-e2e.mjs`（新，44 断言）；`selftest/switch-shots.mjs`（新，6 截图）；`selftest/e2e.mjs` 的库目录收集兼容 `/tmp/pwlibs2`；`selftest/run_checks.sh` 升级为四层；`package.json` 增 `test:unit/selftest:switch/selftest:shots`，版本 1.1.0；`README.md` 更新特性说明、10 步演示脚本、目录结构与自测说明。
- 未改 `app/server.py`、`wav.js`、`idb-store.js`、`Dockerfile`、`docker-compose.yml`、`requirements.txt`（换麦复用既有 WAV/存储/容器链路）。

### S2.2 关键竞态与安全边界

1. **交接提交是单点开关**：只有 `requestSwitch` 在「备用麦已收到音频」且未 `stopped` 时才置 `committed=true`；`encodeWav` 是备用麦数据进入 WAV 的唯一通道，而它以 `committed` 为条件。等待期备用麦分块即使已采集也被排除（单测第 2 项与 S8 频谱证明）。
2. **停录与交接竞速**：`session.stop()` 先置 `stopped` 再并发停止两路；提交路径在 `await primary.stop()` 后再次检查 `stopped`，竞速失败则取消提交并释放备用麦。JS 单线程 + 相位同步翻转保证不会出现「已提交但 stop 已执行」的中间态。
3. **延迟拿到的新麦**：`SegmentCapture.stop()` 会等待 `startPromise` 落定再封 `dead`/拆图/停轨/关上下文，所以「权限弹窗/设备打开耗时超过停录」时新麦一旦返回就被清理；之后的音频回调只走 dead 计数。
4. **两路不同采样率**：每路独立重采样后拼接，输出仍是统一 16 kHz/mono/s16，`concatWavBlobs` 的整场合并格式校验对换麦段同样适用。
5. **设备选择精确化**：`deviceId:{exact}` 使「选了一只不存在/被占用的备用麦」必然失败并提示，而不是被浏览器静默替换——这是「新麦开不了就提示原因」语义成立的前提。
6. **隐私边界不变**：换麦不产生任何网络请求；CSP 仍为 `default-src 'self'`（无新增脚本/样式/外链），SVG 为页面内静态标记与 DOM 命名空间创建。

## S3. 实测环境（本轮真实环境）

- 工作目录 `/workspace`（Debian 12 bookworm 容器，uid 1001，**无 root、无 sudo、无 docker CLI/daemon、无 `/var/run/docker.sock`**；`docker/podman/nerdctl/ctr/dockerd` 均不存在）。
- Python 3.11.2 系统无 pip 且 PEP 668 拦截系统安装：用 get-pip 装到 `/tmp/pylibs`（`--target`），安装 Flask 3.0.3、gunicorn 23.0.0、PyYAML；测试以 `PYTHONPATH=/tmp/pylibs:/workspace` 运行。
- Node v22.23.4；在 `/tmp/pwtools` 安装 Playwright 1.49.1，浏览器 `/tmp/pw-browsers/chromium-1148` 与 `chromium_headless_shell-1148`（Chromium 131.0.6778.33）；用 `apt-get download`（自定义 `Dir::State/Lists` 到 `/tmp/apt`，免 root）拉取 90 个 bookworm 依赖 deb 解压到 `/tmp/pwlibs2`，`ldd` 缺库数归 0；另解压 `fonts-noto-cjk` 供中文截图（图标最终改用内联 SVG，不依赖 emoji 字体）。
- 被测服务均以 Compose 同款 gunicorn 命令启动；E2E 脚本自行拉起/回收服务（端口 8123/8125/8126）。

## S4. 实测结果（均为本会话真实执行，日志/产物在 `selftest/artifacts/`）

### S4.1 单元与服务层

```
$ PYTHONPATH=/tmp/pylibs python3 -m unittest tests.test_server -v
Ran 6 tests in 0.038s — OK

$ node --test tests/wav.test.mjs tests/switch.test.mjs
# tests 12 / pass 12 / fail 0
```

新增 7 个换麦单测全过：① 原麦 48k +0.5 / 备用麦 16k −0.5 双率拼接，1600+1600 分界精确、无零采样；② 未提交时备用麦数据不入 WAV；③ 备用麦 GUM 抛 NotFound → FAILED、错误名保留、失败路 `stopCalled`、原麦未停；④ 停后请求换麦直接 cancelled；⑤ 门控接缝；⑥ 假 AudioContext 完整驱动「2 块音频→提交→原麦释放→WAV 含新麦」；⑦ 门控调大停在 waiting 时 `session.stop()` 取消、WAV 只含原麦、两路轨道停止。

### S4.2 一键 runner（四层全绿）

```
$ PYTHONPATH=/tmp/pylibs bash selftest/run_checks.sh
== [1/4] Flask 服务测试 ==        Ran 6 tests ... OK
== [2/4] WAV + 换麦单元测试 ==     # tests 12 / pass 12 / fail 0
== [3/4] 原 E2E 回归 ==           [e2e] 结果：43/43 通过，0 失败
== [4/4] 换麦专项 E2E ==          [switch-e2e] 结果：44/44 通过，0 失败
全部自测完成。
RUNNER_EXIT=0
```

完整日志：`selftest/artifacts/run-checks-switch.log`；机器明细：`e2e-summary.json`、`switch-e2e-summary.json`；换麦运行日志：`switch-e2e-run.log`。两个 E2E 套件的 `pageerror/console.error` 计数均为 **0**。

### S4.3 三个指定场景的关键证据

**A. 换麦成功（S6，22 项断言全 PASS）**

- 开录前选好 `mic-backup`；录制中当前麦 `主麦-USB-A-250`（红圆点/「当前收音 · 原麦」）。
- 按换麦后状态机：`starting → waiting`（备用麦 `chunkCount=2,totalSamples=8192` 才放行）→ `done`；交接快照原麦 7 块/28672 样/1792ms、备用麦 7 块/28672 样/1792ms（停止时统计）。
- 页面标识切到 `备用麦-USB-B-1000`（青色点/「当前收音 · 备用麦」），绿色状态条文案含「交接前只收原麦、交接后只收新麦…（不补静音）」，按钮变绿「已切换到备用麦」且按钮/下拉禁用。
- 下载 `switch-success.wav`（114732 B）：16 kHz/mono/s16，3.584 s；**`sampleCount=57344` 恰等于两路 `totalSamples` 之和**；过零率频率轨迹中位数 `early=250Hz / late=1000Hz`；Goertzel P1000 占比 0.57；`maxSilenceMs=60`，交接边界 1792ms 附近无 ≥80ms 静音段。
- 桩记录设备事件：`getUserMedia` 角色序列 `["primary","backup"]` 各一次；`track.stop` 角色序列 `["primary","backup"]`——原麦在交接时释放、备用麦在停段后释放。
- 试听卡链路行文本：`原麦「主麦-USB-A-250」（约 1.79s） → 备用麦「备用麦-USB-B-1000」（约 1.79s）；两路 PCM 按交接先后直接接成同一段 WAV，未补静音。`

**B. 准备失败（S7，12 项断言全 PASS）**

- 备用麦 GUM 延迟 250ms 后抛 `NotFoundError` → `liveSwitch.phase=failed`、`committed=false`、`error.name=NotFoundError`；状态条中文原因完整；当前麦仍为原麦、`liveSeq=1`；按钮/下拉恢复可用；计时 `00:01.0 → 00:02.1`。
- 桩事件含 `gum-reject`，`stops=[]`（原麦轨道全程未停；失败的备用采集器由会话清理）。
- 本段停止→试听→保留→下载 `switch-prepare-fail.wav`（57388 B，2.05s）：`dominantFreq=250`，`P1000/P250=1.43e-8`——失败的备用麦没有任何音频进入段落；卡片实际入段链路 `micChain` 仅原麦，诊断 `sources` 中备用麦 `included=false`。

**C. 等待中停录（S8a 试听 11 项 + S8b 弃段 7 项，全 PASS）**

- S8a：备用麦 GUM 被 `__switchStub.resolveBackup()` 受控挂起；进入 `starting` 后点「停止并试听」，250ms 后放行迟来 GUM；review 卡正常出现。桩记录迟来 backup `gum-resolved-late` 且 backup/primary 均有 `track-stop`（backup stop 时间戳晚于停止点击）。
- 段状态 `switched=false`、`micChain` 仅原麦；`ORAL.fireBackupLate(1)` 对停录后的备用麦投递伪造事件 → `lateChunksAfterStop=1`（dead 守卫丢弃）。
- 保留后下载 `switch-stop-wait-review.wav`（41004 B，1.28s）：主频 250、`P1000/P250=3.78e-8`——停录后才拿到的新麦音频未写入任何段。
- S8b：同样的延迟竞态下点「停止并弃用」→ seq1 `discarded`、两路释放、开始按钮立即恢复；再录 seq2 并弃用成功（`discarded seq=[1,2]`），证明后续录制链路干净。

### S4.4 容器编排与页面演示核对

- `docker-compose.yml` 经 PyYAML 解析：服务 `oral-recorder`、`build.context=.`、`image=oral-interview-recorder:latest`、`ports=['8000:8000']`、healthcheck 访问 `/healthz`、无数据卷；`Dockerfile` 关键指令（python:3.12-slim、`COPY app ./app`、CMD `gunicorn ... app.server:app`）核对无误。
- 以 Dockerfile **完全相同的 CMD** 在 `0.0.0.0:8000` 起 gunicorn（2 workers/4 threads）实测：`GET /healthz` → `{"status":"ok",...}`；`GET /` → 200 且 HTML 含 `micSelect/btnSwitchMic/switchStatus/currentMicLabel/换麦到备用麦`；`/static/js/recorder.js` 22528 B、`/static/js/app.js` 42442 B 正常分发（模块 MIME 由 Flask 提供，E2E 中浏览器实际执行无错误）。
- 截图（真实 Chromium 131 渲染、Noto CJK 中文目检）：`selftest/artifacts/shots/switch-01-select-backup.png`（待机选好备用麦）、`02-recording-primary.png`（原麦标识/计时/电平）、`03-waiting-audio.png`（琥珀等待态）、`04-switched-backup.png`（绿色交接成功 + Toast）、`05-review-with-chain.png`（试听卡换麦链路 + 播放器 0:00/0:03）、`06-prepare-failed.png`（红色失败原因 + 原麦继续）。截图过程中发现并修复两个真实 UI 问题：① 换麦按钮/链路行初版用 🔀/🎙 emoji，在无彩色 emoji 字体的 Linux 环境显示为缺字方框——改为内联 SVG 交换/麦克风图标（用户本机有 emoji 字体时也不依赖）；② 停段后绿色交接状态条残留而面板已回待机、语义矛盾——停段时由 `renderMicPanel` 空 live 分支清除状态条（结果由试听卡链路行承接）。

## S5. 改动核对

- 交付物全部在 `/workspace` 内：修改 `app/static/js/recorder.js`、`app/static/js/app.js`、`app/templates/index.html`、`app/static/css/styles.css`、`tests/test_server.py`、`selftest/e2e.mjs`、`selftest/run_checks.sh`、`package.json`、`README.md`、`REPORT.md`；新增 `tests/switch.test.mjs`、`selftest/switch-e2e.mjs`、`selftest/switch-stub.mjs`、`selftest/switch-shots.mjs`。未改服务端与存储/WAV 核心模块，`Dockerfile`/`docker-compose.yml`/`requirements.txt` 无需改动。
- 自测产物（WAV/JSON/日志/截图）位于 `selftest/artifacts/`（被 `.gitignore` 的 `selftest/`、`*.log`、`*.wav` 规则覆盖），作为本机实测证据保留；未运行 git commit（用户未要求提交）。
- 最终核对命令：`PYTHONPATH=/tmp/pylibs bash selftest/run_checks.sh` → `RUNNER_EXIT=0`；四个层次计数 6 / 12 / 43 / 44，合计 105 项断言全部通过，两个浏览器套件 0 页面错误。

## S6. 未完成项 / 限制（如实说明）

1. **本环境仍无法真正执行 `docker compose up --build`**：沙箱无 docker CLI/守护进程、无 root，也没有 podman 等替代运行时；已做 Compose YAML/Dockerfile 静态核对 + 与容器内完全相同的 gunicorn CMD 在 8000 端口的 HTTP 实测 + 浏览器全链路 E2E。在有 Docker 的机器上按 README `docker compose up --build` 预期可直接启动（前端为无构建的原生 ES 模块，镜像仅含 Python 依赖与 `app/`）。这是本轮最大的未在真实容器中验证项。
2. **未做真人/真机麦克风访谈**：三项指定自测均由 Playwright + 注入的双频率合成音源（含失败/延迟/晚到桩）客观验证逻辑与音频数据链路；没有真人用真实 USB 麦/蓝牙麦朗读。真实设备的名称标签（首次授权前为空，已做回退）、蓝牙设备握手延迟、热插拔 `devicechange`、Firefox/Safari 对 `deviceId:{exact}` 与 ScriptProcessor 的行为未在本机逐一实测；代码保留 `webkitAudioContext` 回退与全套中文错误提示。
3. **交接门控是「收到音频帧」而非「检测到人声」**：默认要求备用麦 ≥2 个 4096 帧块（16k 下约 0.5s 内）以确认新麦确实在送数据；刻意不做静音/语音判定，以免把安静的访谈间隙误判为「新麦没准备好」。若新麦设备打开但只送静音，门控会通过（符合「送来音频」的字面与采集语义）；10 秒无任何帧则按准备失败提示。
4. **每段只支持一次「原麦→备用麦」交接**，未做「换回原麦」或多次换麦的 UI；`SegmentSession` 的 parts 式结构与 `encodeWav` 已按有序多路设计，后续扩展多次交接只需把 commit 改为追加 source 并保持当前 capture 路由。
5. 沿用 v1.0 已知限制：`ScriptProcessorNode` 已废弃但主流浏览器仍支持，未来可平滑换 AudioWorklet；IndexedDB 清除站点数据会丢失段落；未做云端同步（符合本机留存约束）。
6. 自测工具链依赖较新 Node 与 Playwright Chromium；`run_checks.sh` 已做 `/tmp/pwtools`、`/tmp/pw-browsers`、`/tmp/pwlibs*` 与 `PLAYWRIGHT_MODULE/CHROME_BIN` 的可移植处理，标准环境按 README 安装 Playwright 即可；截图中文依赖系统 CJK 字体（目标用户的 Windows/macOS/常见 Linux 通常自带）。

---

# 第一部分：v1.0 基线交付报告（2026-12-07，存档）

日期：2026-12-07

## 1. 任务要求与实现对照

| 要求 | 实现 | 验证 |
|---|---|---|
| Flask 提供网页 | `app/server.py` 提供 `/`（录音页）、`/healthz`，并加 CSP 等安全头；无音频接口 | `tests/test_server.py` 5 项通过；curl 实测 200 与响应头 |
| 录音只留在本机浏览器 | 音频在浏览器内采集/编码，仅在点「保留」后写入 IndexedDB；服务器不接收音频（无上传路由） | 路由断言 `test_no_audio_upload_routes`；E2E 全程 0 个页面错误 |
| 麦克风分段录 | `getUserMedia` + Web Audio 分块 PCM，统一 16 kHz/单声道/16-bit WAV；计时与电平表 | E2E 真实 Chromium 采集到音频块（chunkCount=6/7，contextRate=16000） |
| 按停就能弃用 | 录制中「✕ 停止并弃用」一键结束并丢弃，不编码、不入库 | 场景 1：seq1 弃用后状态 `discarded`，开始按钮立即恢复 |
| 收音结束后试听再保留 | 「■ 停止并试听」→ 黄色确认卡含原生播放器 →「保留本段」/「弃用本段」 | 场景 1/3：review 卡与音频元素均出现，保留后变 saved |
| 弃用后可接着录 | 每次录制新建独立采集器；开始门控只看当前无 live/无待确认 | 场景 1：弃 seq1 后录 seq2 成功 |
| 旧段晚到数据不串进新段 | 每段独立 `SegmentCapture`（独立 stream/AudioContext/processor/闭包缓冲）；`dead` 守卫把停止后晚到事件计数丢弃；控制器归属校验 | 向旧段注入晚到块（计数 1→2）；频谱证明新段 P1000/P250 ≈ 2.97×10⁷，无旧段 250 Hz 串音 |
| 页面显示能否开录 | 顶栏徽标 + 环境明细：安全上下文、API 支持、麦克风权限状态、音频输入设备数；不可用时禁用开始按钮并给中文原因 | 场景 1 徽标「可以开录」；场景 4 拒绝态禁用按钮并提示 |
| 保存失败不进整场，可重试/弃用 | IDB 写入失败 → `failed` 卡片（原因 + 重试保存/弃用本段）；合并只取 `saved` | 场景 2：故障注入后 player/download 均 hidden；重试成功后进入整场；失败段弃用后整场大小不变 |
| 刷新只恢复已确认且保存成功的段 | 仅「保留/重试成功」才 `put` 进 IndexedDB；加载时 `getAll` 按 seq 恢复 | 场景 3 恢复 2 段；场景 5：未保留的 review 段、保存失败段刷新后均为 0 段 |
| 按录制顺序连续回听 | 单个 `<audio>` 播放按 seq 排序、PCM 首尾拼接的同一份合并 WAV | 场景 3：播放器 currentTime 实际前进；频率跟踪前段 250 Hz、后段 1000 Hz，顺序正确 |
| 下载同一份 WAV | 合并 Blob 生成一个 ObjectURL，同时赋给播放器 `src` 与下载锚 `href`；文件名带时间戳 | 刷新前/后两次下载字节完全相同（65580 = 65580，`equals` true） |
| 段间不补静音 | `concatWavBlobs` 直接拼接各段 `data` PCM 字节并重写一个 44 字节头，不插入采样 | Node 单测：直流正负两段分界点精确翻转、零采样数=0；E2E：合并时长=各段 WAV 时长之和（2.048=1.024+1.024） |
| Docker Compose 启动 | `Dockerfile`（python:3.12-slim + gunicorn）、`docker-compose.yml`（端口 8000、healthcheck、无数据卷） | YAML 解析通过；Compose 的启动命令 `gunicorn app.server:app` 被 E2E 与 curl 实测 |
| 自测弃段后续录、刷新后导出 | Playwright 五场景 43 项断言全绿 | 见第 4 节 |

## 2. 实现说明

### 2.1 运行架构与数据边界

```
浏览器（录音页，http://localhost:8000）
  麦克风 → getUserMedia → AudioContext(16k) → ScriptProcessor(4096)
        → 每段独立 Float32 分块缓冲 → 线性重采样 → PCM16 WAV Blob
  停止并试听：内存 ObjectURL 试听
  保留：IndexedDB(oral-interview-recorder/segments) 持久化 WAV Blob
  整场：按 seq 取 saved 段 → 解析 WAV → 拼接 data 块 → 一个合并 WAV Blob
        → 同一 ObjectURL 供 <audio> 回听与 <a download> 下载
Flask（容器/本机）
  GET /            渲染 templates/index.html
  GET /static/**  css/js
  GET /healthz     健康检查（Compose healthcheck 使用）
  无任何音频上传/接收接口
```

音频数据的生命周期完全在浏览器内；Flask 只分发静态页面。Compose 不挂载数据卷，容器磁盘上不存在录音文件。

### 2.2 关键机制

- **分段隔离（防串段）**：`app/static/js/recorder.js` 的 `SegmentCapture` 每段一个实例，拥有独立 `MediaStream`、`AudioContext`、`ScriptProcessorNode`、零增益监听节点和自己的 `chunks` 数组。音频回调是实例闭包，不访问任何「当前段」共享缓冲。`stop()` 先置 `dead=true`，再 disconnect、停轨道、`ctx.close()`；停止后到达的 `onaudioprocess` 只增加 `lateChunksAfterStop` 并丢弃。控制器另用 `this.live.capture === capture` 校验电平回调归属，并用 `captures: Map<seq, capture>` 保留统计/注入句柄。
- **两条结束路径**：`onStopToReview()`（停采→编码 WAV→建 ObjectURL→`review` 卡）与 `onStopAndDiscard()`（停采→不编码→`discarded` 行→释放分块）。review 未处理时开始按钮禁用，保证同一时刻只有一段待决；保存失败的 `failed` 卡不阻断继续录制。
- **保存状态机**：`recording → review → saving → saved`；任一持久化失败 → `failed`（带中文错误），可 `retrySave`（含极端情况下从保留的采集分块重新编码）或 `discardFailed`。`discarded` 行仅存在于当前页面内存，可一键清空。
- **持久化与刷新恢复**：`idb-store.js` 封装 IndexedDB；存储记录为 `{id, seq, startedAt, endedAt, durationMs, sampleRate, channels, encoding, size, wav: Blob, savedAt}`。只有显式「保留/重试成功」才 `put`。页面初始化 `getAll` 后按 `seq` 排序重建卡片与 ObjectURL，`attemptSeq` 取历史最大号，保证新段序号不回退。
- **无缝整场 WAV**：所有段在编码时统一为 16 kHz/单声道/16-bit PCM（采集上下文若为 48k 则线性重采样），因此 `wav.js::concatWavBlobs` 可校验格式后直接拼接 `data` 区间并生成单个标准头；不做任何静音填充。合并 Blob 的 URL 同时绑定播放器与下载锚，确保「同一份 WAV」。
- **能力提示**：`checkCapabilities()` 检查 `window.isSecureContext`、`navigator.mediaDevices.getUserMedia`、`navigator.permissions.query({name:'microphone'})`、`enumerateDevices()`；徽标三态（检测中/可开录/不能开录），不可用时禁用开始按钮并在明细中给出可操作原因（localhost、权限重置、设备连接、占用等）。
- **安全响应头**：严格 CSP（`default-src 'self'`，`media-src 'self' blob:`，无内联脚本/样式）、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、HTML `Cache-Control: no-store`。Playwright 实测 `waitForFunction` 的字符串 eval 会被 CSP 拒绝，反证 CSP 生效；应用自身不使用 eval。
- **容器化**：`Dockerfile` 基于 `python:3.12-slim`，先装 `requirements.txt`（Flask 3.0.3、gunicorn 23.0.0）再拷贝 `app/`，CMD 为 `gunicorn -w 2 --threads 4 -b 0.0.0.0:8000 app.server:app`；`docker-compose.yml` 映射 `8000:8000`、`restart: unless-stopped`、`healthcheck` 访问 `/healthz`；`.dockerignore` 排除 `.git`、自测目录、产物与文档。

### 2.3 自测设计

- `tests/test_server.py`（unittest + Flask test client）：页面关键文案/元素、健康检查、五个静态资源、安全头与 no-store、不存在音频上传路由。
- `tests/wav.test.mjs`（node:test）：WAV 头字段、48k→16k 重采样长度/过零率、两段直流信号拼接分界精确且无零采样、三段顺序可辨、异格式拒绝拼接。
- `selftest/e2e.mjs`（Playwright + 本机 Chromium 131 headless shell）：脚本自行启动 gunicorn；通过 `addInitScript` 把 `getUserMedia` 替换为「每段不同频率正弦」的 `MediaStreamDestination`（场景用 250/1000 Hz 标记），从而可用 Goertzel 频谱客观证明段落内容归属；另有故障注入开关 `ORAL.armSaveFault()` 模拟 IndexedDB 写入失败、`ORAL.fireLateCallback(seq)` 投递伪造晚到音频事件。五个场景共 43 项断言，并收集 `pageerror/console.error`（要求为 0）。
- `selftest/analyze-wav.mjs`：WAV 解析、Goertzel 频率能量、20 ms 窗 RMS 静音间隙、过零率频率轨迹。
- `selftest/shots.mjs`：生成初始/录制中/试听卡/已保存整场/刷新恢复五张全页截图（`selftest/artifacts/shots/`），用于人工核对中文界面。

## 3. 实测环境

- 工作目录 `/workspace`（Debian 12 容器，uid 1001，**无 root、无 docker CLI/daemon、无 `/var/run/docker.sock`**）。
- Python 3.11.2；因系统无 pip/ensurepip，用官方 get-pip 引导到 `PYTHONUSERBASE=/tmp/pyuser`，安装 Flask 3.0.3、gunicorn 23.0.0、PyYAML（仅校验 compose）。
- Node v22.23.4；在 `/tmp/pwtools` 安装 Playwright 1.49.1，下载 Chromium 131（chromium-1148 / headless-shell-1148）。系统缺 Chromium 依赖库，用 `apt-get download` 拉取约 80 个 bookworm deb 解压到 `/tmp/pwlibs`，以 `LD_LIBRARY_PATH` 运行；另下载 `fonts-noto-cjk` 供截图渲染中文。
- 被测服务以 Compose 中完全相同的命令启动：`python3 -m gunicorn app.server:app -b 127.0.0.1:<port>`。

以上 `/tmp` 工具链不属于交付物；`selftest/e2e.mjs` 已做可移植处理：标准环境 `npm install playwright && npx playwright install chromium` 后可直接 `node selftest/e2e.mjs`，也可用 `PLAYWRIGHT_MODULE`、`CHROME_BIN`、`E2E_PORT` 覆盖。

## 4. 实测结果（均为本会话真实执行）

### 4.1 单元/服务层

```
$ PYTHONPATH=/tmp/pyuser/lib/python3.11/site-packages python3 -m unittest tests.test_server -v
Ran 5 tests in 0.036s
OK

$ node --test tests/wav.test.mjs
# tests 5
# pass 5
# fail 0
```

覆盖：页面 8 个关键标记、`/healthz` JSON、5 个静态资源 200、CSP/nosniff/no-store、无 `/api/upload`、`/api/segments` 路由。

### 4.2 一键 runner

```
$ PYTHONPATH=/tmp/pyuser/lib/python3.11/site-packages bash selftest/run_checks.sh
== [1/3] Flask 服务测试 ==   Ran 5 tests ... OK
== [2/3] WAV 单元测试 ==     # tests 5 / pass 5 / fail 0
== [3/3] 浏览器端到端测试 ==  [e2e] 结果：43/43 通过，0 失败
RUNNER_EXIT=0
```

完整日志：`selftest/artifacts/run-checks.log`、`e2e-final.log`/`e2e-refactor.log`；机器可读明细：`selftest/artifacts/e2e-summary.json`。

### 4.3 两个指定自测场景的关键证据

**A. 弃段后续录 + 晚到数据隔离（场景 1，18 项断言全部 PASS）**

- 页面初始徽标：`可以开录（麦克风权限已授予）`；能力检测阶段 `__toneStub.calls=0`（不提前占用麦克风）。
- 第 1 段（250 Hz 标记音）录制 1.5 s 后点「停止并弃用」→ 状态 `discarded`；弃用后 `#btnStart` 立即 `disabled=false` 且可见。
- 旧段采集统计 `chunkCount=6, rawSamples=24576, contextRate=16000, capturedMs=1536`（确有真实音频）。
- 两次向 seq1 旧采集器注入晚到块：`lateChunksAfterStop` 从 1 增至 2，均被死守卫丢弃；seq2 录制期间当前归属始终为 seq2。
- 第 2 段（1000 Hz）停止→试听→保留→下载 `s1-kept-seg2.wav`（41004 B）。分析：16 kHz/mono/s16，时长 1.54 s，`dominantFreq=1000`，`P1000/P250=29,735,414.7`——旧段 250 Hz 内容没有串入新段/整场。

**B. 刷新后导出（场景 3，全部 PASS）**

- 录两段（各约 1.0–1.2 s 墙钟，受 4096 帧/256 ms 分块量化，实际 WAV 各 1.024 s）并分别保留；合并播放器 `duration=2.048`。
- 刷新前下载 `before-refresh.wav`（65580 B）；`page.reload()` 后绿色横幅显示「恢复 2 个…」，状态中两段均 `restored=true`、顺序 `[1,2]`。
- 刷新后下载 `after-refresh.wav`（65580 B）；Node `Buffer.equals` 比对：**两份文件字节完全相同**。
- 时长核对：分析文件 `durationSec=2.048`，页内 `ORAL.segmentWavInfo()` 返回两段 `[1.024, 1.024]`，`|merged − sum| < 0.002`（拼接不补样）；刷新恢复后的合并时长同样等于恢复段之和。
- 频谱：250 Hz 与 1000 Hz 能量占比各 0.50；过零率频率轨迹中位数前段 250 Hz、后段 1000 Hz；播放器实测 `play()` 后 0.9 s 内 `currentTime=0.73~0.84`、`paused=false`、`readyState=4`（可连续播放）。

其余场景：场景 2（保存故障→红卡与警示条、整场隐藏；解除故障重试成功，`s2-seq1-retry.wav` 主频 250；再制造 seq2 失败后弃用，整场大小保持 32812 B 不变、警示条消失）；场景 4（权限 denied 时徽标「当前不能开录」、开始按钮禁用、明细含恢复指引）；场景 5（review 未保留刷新后 0 段；保存失败后刷新仍 0 段、无恢复横幅）。

**浏览器错误计数：0**（无 `pageerror`、无 `console.error`；gunicorn 日志全部 `200/304`，无 4xx/5xx/Traceback）。

### 4.4 HTTP / 容器编排核对

- 对 Compose 同款命令起服务后 curl：`/healthz` → `200 application/json`；`/` → `200 text/html; charset=utf-8`，含完整 CSP 与 `Cache-Control: no-store`；`/static/js/app.js` → `200 text/javascript; charset=utf-8`、`Content-Length: 28662`（模块 MIME 正确，浏览器实际执行成功）。
- `docker-compose.yml` 经 PyYAML 解析：服务 `oral-recorder`、`build.context=.`、`ports=['8000:8000']`、healthcheck 命令正确。
- 界面截图（真实 Chromium 渲染，已目检）：`selftest/artifacts/shots/01-initial.png`（仅开始按钮、徽标可开录）、`02-recording.png`（红态计时/电平/双停止钮/列表「录制中」标签）、`03-review.png`（黄色试听卡+播放器+保留/弃用+Toast）、`04-saved-session.png`（整场播放器 0:02、下载钮、合并信息、两张已保存卡）、`05-after-refresh.png`（恢复横幅+「刷新恢复」标记）。截图过程中发现并修复了两个真实 UI 缺陷：`[hidden]` 被类 `display` 覆盖导致隐藏按钮/下载钮误显示（已加 `[hidden]{display:none!important}`）；录制卡状态标签回退为英文 `recording`（已补中文「录制中」与样式）。

## 5. 改动核对

- 交付文件全部位于 `/workspace`（初始提交仅含平台归档，工作区原有文件未被修改）；新增：`Dockerfile`、`docker-compose.yml`、`.dockerignore`、`.gitignore`、`requirements.txt`、`package.json`、`README.md`、`REPORT.md`、`app/`（Flask + 模板 + 4 个 JS 模块 + CSS）、`tests/`（2 个测试文件）、`selftest/`（e2e、分析器、截图、runner、smoke）。
- 已删除测试运行产生的 `__pycache__`；`selftest/artifacts/`（WAV/日志/JSON/截图）由 `.gitignore` 忽略，作为本机实测证据保留。
- 最终状态：三层自测全部通过（5 + 5 + 43），E2E 退出码 0。未执行 git commit（用户未要求提交）；如需提交，建议信息：`feat: 口述访谈分段录音台（Flask + 本机 IndexedDB + Docker Compose）`。

## 6. 未完成项 / 限制（如实说明）

1. **本环境无法实际 `docker compose up`**：沙箱内没有 docker CLI/容器守护进程，也无 root 安装；因此 Compose/Dockerfile 只做了 YAML 解析与「同款 gunicorn 命令 + HTTP」实测，未在真正的 Docker 构建/容器中跑过。Dockerfile 为标准 python:3.12-slim 写法，预期在有 Docker 的环境 `docker compose up --build` 即可；这是当前环境最大的未验证项。
2. **未做真人/真机麦克风访谈演示**：E2E 用 Playwright + 注入的合成频率音源（及一次权限拒绝模拟）验证了全部逻辑与音频数据链路；没有接真实麦克风由真人朗读。真实设备上的回声/降噪约束（代码显式关闭了 AEC/NS/AGC 以保留原声）、不同浏览器（Firefox/Safari）的 ScriptProcessor/AudioContext 行为未在本机逐一实测；代码含 `webkitAudioContext` 回退与错误中文提示。
3. **合成音源下观察到每段开头约 60 ms 采集启动零前缀**（桩音源跨 AudioContext 起图所致；真实麦克风通常无此量级）。这是采集内容的一部分，**合并逻辑不新增任何采样**（单测与时长求和已证明段间零补白）；未做首尾静音裁剪，以免误删访谈语音。若后续需要「自动去头/尾静音」，应做成可审阅的可选功能。
4. **存储依赖 IndexedDB**：隐私模式/配额耗尽等场景已给出失败卡与重试/弃用路径，但未在真实浏览器配额耗尽下实测（用故障注入等价覆盖了写入失败分支）。清除站点数据会丢失本机段落；未提供「导出各段 WAV / 导出清单」之外的云端或多设备同步（符合「录音只留在本机浏览器」的约束，故刻意不做）。
5. `ScriptProcessorNode` 属已废弃 API（仍被 Chrome/Edge/Firefox/Safari 支持）；若未来目标浏览器移除它，可平滑替换为 AudioWorklet（PCM 分块与归属守卫逻辑不变，需新增 worklet 静态文件）。
6. 自测脚本依赖较新的 Node 与 Playwright Chromium；在极简环境运行 E2E 需先按 README 安装 Playwright 浏览器与系统依赖。截图中的中文显示依赖测试环境额外解压的 Noto CJK 字体（用户本机通常已有中文字体，页面字体栈含 PingFang/微软雅黑/Noto Sans CJK）。
