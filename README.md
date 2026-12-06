# 算子枢（原 dsh-multi-model-router）

把《多模型协作调度方案》里的**前端入口**与**调度指令**打包成一个 DSH 插件。
选的是方案 B：插件拉起独立的 router 守护进程，路由内核与 DSH 宿主隔离。

安装后你得到四类能力：

1. **会话区头部**：`DS｜极速｜标准｜经济` 档位切换，标题右侧的紧凑模型/速度状态，以及四档开关旁的 `↗ 控制台` 入口（桌面版与 Web 版共用 `conversation.session.header.actions`）；
2. **本地控制台**：API Key 接入 + 写死的方案规则 + 实时日志 + 调用记录；
3. **模型侧工具**：`mmr_route`、`mmr_status`、`mmr_set_gear`、`mmr_report`、`mmr_transcribe`、`mmr_tts`、`mmr_image`、`mmr_chat`、`mmr_fanout`、`mmr_execute`、`mmr_execute_async`、`mmr_job`，以及 `/mmr` 人类命令和一段常驻调度指令；
4. **分发形态**：整个目录可直接压缩发给别人；对方解压后用 `plugin_manager install_bundle` 安装，不需要 `pnpm install`。

---

## 界面预览

会话标题右侧的档位开关与运行条（`● 主控模型 +N · NN tok/s`）：

![会话区头部](docs/header.png)

本地控制台（设置 / 日志 / 额度，`127.0.0.1` 随机端口）：

![控制台](docs/console.png)

控制台里的 API Key 接入页：

![API Key 接入](docs/console-apikey.png)

---

## 方案 B：子进程隔离

```
┌──────────────────────── DSH 宿主（Electron / Node） ────────────────────────┐
│  index.js                                                                  │
│   ├─ spawn(daemon.mjs)  ← 独立 Node 子进程                                  │
│   ├─ 等待 MMR_READY 握手（port + token）                                    │
│   ├─ 租约心跳 /api/lease，15s 一次                                          │
│   ├─ 崩溃自动重启（指数退避，最多 5 次）                                     │
│   ├─ 同源代理 /mm-router/*  （浏览器不接触 token）                           │
│   ├─ 工具：mmr_route / mmr_status / mmr_set_gear / mmr_report             │
│   ├─ 工具：mmr_chat / mmr_fanout / mmr_execute / mmr_execute_async / mmr_job│
│   ├─ 工具：mmr_transcribe / mmr_tts / mmr_image                            │
│   └─ 系统提示词 + 真实 tok/s 采集                                           │
│                                                                            │
│  daemon.mjs（127.0.0.1:0，随机端口）                                         │
│   ├─ 硬闸门 R1–R9（core/gate.mjs）                                          │
│   ├─ 三档策略 + 直连 DS                                                     │
│   ├─ 任务包 / 决策 JSONL / SSE                                              │
│   ├─ 本地控制台 console.html                                                │
│   └─ 设置（密钥掩码、测试连接）                                              │
└────────────────────────────────────────────────────────────────────────────┘
```

**为什么这样切**：路由逻辑不依赖 DSH 的进程生命周期。DSH 重启、插件热更新、页面刷新都不会丢内核状态；
内核的崩溃也不会把宿主拖下水。代价是要自己管生命周期、端口和清理——下面写清楚了怎么管。

### 生命周期

| 场景 | 行为 |
|---|---|
| 插件激活 | 先读 `daemon.json`，健康就接管；不健康且 pid 还活着就发 `/api/shutdown` 清掉；否则新拉一个 |
| 启动握手 | 子进程 stdout 首行 `MMR_READY {pid,port,token,...}`；15 秒超时则报错并杀掉子进程 |
| 多窗口 | 第二个 DSH 窗口发现内核健康，直接共享同一个实例；每个宿主各持一份租约 |
| 宿主退出 | 自己拉起的实例：`/api/shutdown` → SIGTERM → SIGKILL；共享实例：只释放租约 |
| 内核空闲 | 托管模式下，没有租约且空闲 2 分钟自动退出 |
| 内核崩溃 | 宿主指数退避重启（1s/2s/4s/8s/10s）；连续 5 次失败后停在 `error`，工具返回明确原因 |
| 宿主崩溃 | 租约 60 秒过期，内核自行退出；`daemon.json` 残留由下一次启动识别为陈旧实例 |

### 端口与 token

- 端口不写死：`listen(0, '127.0.0.1')` 由操作系统分配；若极端情况下冲突，最多重试 5 次。
- 每次启动生成 24 字节随机 token；写在 `daemon.json`（权限 0600）里，只给宿主读。
- 浏览器侧通过宿主的同源代理 `/mm-router/*` 访问，**页面里看不到 token**。
- 控制台首次打开用 URL 里的 token 换一个 `HttpOnly; SameSite=Strict` Cookie，然后 302 去掉 URL 参数。

### 清理

- 正常退出：删除 `daemon.json`，关闭 SSE，关闭 HTTP。
- 异常退出：宿主下次启动按 pid + 健康检查清理。
- 数据目录：`$DSH_HOME/multi-model-router/`（可用 `MMR_DATA_DIR` 覆盖）

```
daemon.json        pid / port / token / version
settings.json      默认档位 + 各外部模型密钥（0600）
decisions.jsonl    决策日志，永久追加
tasks.jsonl        任务包日志
daemon.log         内核日志
host.log           宿主侧生命周期日志
```

---

## 安装

### 方式一：从目录安装（开发 / 本机）

```powershell
# 在 DSH 里让插件管理器安装这个绝对路径
plugin_manager install_bundle target=C:\path\to\multi-model-router
```

安装后会在 profile 的 `cordis.patch.yml` 插入一行：

```yaml
- id: multi-model-router
  name: dsh-multi-model-router
```

### 方式二：从压缩包安装（分发）

解压 `dist/dsh-multi-model-router-1.0.64.zip`，得到 `multi-model-router/` 目录，
再用上面的 `install_bundle` 指向解压目录即可。

> 不需要 `pnpm install`，没有运行时依赖；内核只用 Node 标准库。

### 分发前检查

- 接收方需要有支持 `plugin_manager` 的 DSH 版本，并能运行 Node 18+；桌面版没有独立 Node 时会用 Electron 的 Node 模式。
- 压缩包不包含 `settings.json`、API Key、`daemon.json`、日志或本地缓存；接收方必须自己填 Key。
- 音频转写/合成需要 `ffmpeg`；生图、语音还需要对应厂商的 Key。
- 当前包在本机 DSH 上验证过；不同 DSH 版本如果改了 Slot 或 Tool API，需要按接收方版本复核。
- `package.json` 目前是 `private: true`，适合目录/zip 分发，不适合直接 `npm publish`。

---

## 使用

### 1. 会话区档位

标题右侧 `DS｜极速｜标准｜经济`：

| 选项 | 含义 |
|---|---|
| DS | 关闭路由，单模型执行。硬闸门仍会拦截 DS 不具备的能力（音视频、GUI、3D、生图、安全审计） |
| 极速 | 多模型 + 双模型竞速 + 只跑测试 |
| 标准 | 多模型 + 按改动评审 |
| 经济 | 单路串行 + 强制缓存 |

档位按会话 ID 存在内核里，刷新页面恢复；多窗口通过 SSE 同步。

### 2. 模型/速度状态与控制台入口

状态条只在有任务时出现，位置在会话标题右侧、四档开关旁边：

```
● DeepSeek V4.1 Flash +2 · 128 tok/s 总速度          ↗ 控制台
```

- 主控模型固定显示，不随活跃模型跳动；
- `+N` 是除主控外还在跑的并发数，为 0 时不显示；
- tok/s 来自 `agent/assistant-stream` 的真实增量，按 1 秒节流 + 3 秒滑动窗口；
- 点击 `↗ 控制台` 直接打开 daemon 的 `127.0.0.1` 控制台（不经过 DSH 页面鉴权，不会被鉴权页挡住）。

> 输入框工具行不再重复显示模型/速度，避免和标题右侧的状态条重复。

### 3. 未配置其他模型时默认直连 DS

- 没有配置任何其他模型时，新会话默认档位是 **直连 DS**，已有会话也会被强制回直连；讯飞只填一个 APIKey 不算“已接入”，必须 APPID/APIKey/APISecret 三项齐全；
- 此时在会话标题右侧手动切换到极速/标准/经济，会在**屏幕正中弹窗**提示“未接入大模型”；点“确定”后回到直连 DS，不会留在多模型档位；
- 硬闸门任务（音频、视频、GUI、3D、安全审计、密钥路径）如果归属模型未配置，会返回 **`待配置模型`**，并显示提示，而不是塞给 DS 硬做；
- 配置任一其他模型后，新会话恢复按控制台里的“默认档位”执行；
- 已有的会话档位不会被后台改写，仍以用户当前选择为准。

### 4. 异常提示

- 标题右侧出现 `⚠ 待配置模型` / `⚠ 转人工` / `⚠ 需要外接`；
- 输入框上方出现失败横幅，带“去控制台”和关闭按钮；
- 控制台的路由结果卡和 toast 同步显示原因；
- 控制台地址由 daemon 直出，点击 `↗ 控制台` 不依赖 DSH 的页面登录态。

### 3. 本地控制台

`http://127.0.0.1:<port>/console`，入口在标题右侧的 `↗ 控制台` 和 `/mmr console`。控制台只有两个标签：

- **设置**：上半部分是 **API Key 接入**——DeepSeek V4.1 Flash 由本机 DSH 账号提供，**不需要 API Key**；其余四个模型填密钥、兼容端点、测试连接、保存、默认档位；讯飞星火提供 **APPID / APIKey / APISecret** 三个框，并已接入真实语音听写与合成（`mmr_transcribe` / `mmr_tts`）。下半部分是按《多模型协作调度方案》写死展示的模型分工、任务级分工、硬闸门 R1–R9、三档模式、DeepSeek 调度规则、任务包规范（只读）。
- **顶部状态**：显示当前档位的缓存策略、并发上限、竞速与评审；多模型并行时显示 `主模型 +N`。切到多模型档位会先预热，预热和停止期间档位按钮与发送键变灰，主会话区只显示各模型状态，不显示过程。
- **日志**：时间 / 任务 / 档位 / 归属 / 评审 / 命中规则 / 耗时 / 成本指数；支持过滤和导出 JSONL，连接真实内核。
- **额度**：Kimi 余额通过官方 API 实时查询；其他模型显示配置状态、本地调用次数和控制台入口，不伪造余额。

任务界面已删除；实际路由在会话里用 `mmr_route` 或 `/mmr route`。API Key 只写本地 `settings.json`（0600），页面只回显掩码。

### 4. 给模型的工具

| 工具 | 用途 |
|---|---|
| `mmr_route` | 派活前调用；返回 `routing`、`taskPackage`、`prompt`。多文件、多模态、安全类任务必须先调 |
| `mmr_status` | 当前档位、主控模型、速度、最近决策、控制台地址 |
| `mmr_set_gear` | 设置当前会话档位；只在用户明确要求时使用 |
| `mmr_report` | 上报任务执行结果；失败 1 次重试、2 次升级 Kimi、连续 3 次切回直连 DS |
| `mmr_transcribe` | 用讯飞语音听写把本地音频转文字；支持 ffmpeg 可解码格式，单次约 58 秒上限 |
| `mmr_tts` | 用讯飞语音合成把文字转 mp3；默认发音人 xiaoyan |
| `mmr_image` | 用 MiniMax 图片模型生成图片；默认 1:1，可指定比例和输出路径 |
| `mmr_chat` | 直接调用 Kimi / GLM / Qwen / 豆包文本模型；可传共享 context，相同内容复用 |
| `mmr_fanout` | 按档位并发跑多个独立子任务；极速≤6、标准≤3、经济 1 路 |
| `mmr_execute` | DS 先语义拆解并给出 subtasks；标准/经济缺计划返回 PLAN_REQUIRED，极速允许按 paths/requires 自动拆；闸门优先 |
| `mmr_execute_async` | 外部任务后台跑，立即返回 `jobId` + `selfTasks`；DS 先做自己的任务，外部模型并行 |
| `mmr_job` | 查询异步任务结果；与 `mmr_execute_async` 配对 |
| 调用记录 | 每次模型调用写入 `~/.dsh/multi-model-router/calls.jsonl`，记录模型、用途、耗时、tokens、成功/失败；`GET /api/calls` 可查 |

> 输出上限**默认就是该模型的上限**，不再预留：Kimi K3.1 Pro **1048576**、GLM-5.3 **131072**、Qwen3.8-Max **131072**、豆包 Seed2.1 Pro **262144**（按各家文档与接口实测，超出会自动压回上限）。模型调用采用**心跳式超时**：流式输出只要还在返回数据就一直跑。空闲阈值自适应——基础 **60 秒**，输入每多 1000 token 多给 2 秒（十万 token 约 4 分钟，封顶 15 分钟），只有连续这么久没有任何新数据才判定卡死并中断。**默认不设总时长上限**，需要刹车时另配 `MMR_MAX_CALL_MS`。

人类命令：

```
/mmr
/mmr status
/mmr gear turbo
/mmr console
/mmr route 把这段会议录音转成纪要
```

### 5. 系统提示词

插件会常驻注入 `multi-model-router` 提示段：决策顺序、能力边界、三档参数、输出 JSON schema、失败升级与禁止事项。
硬闸门由内核先跑；提示词只负责“未命中闸门”的软规则层。

---

## 硬闸门

| 编号 | 触发 | 归属 |
|---|---|---|
| R1 | 音频附件 / `audio_in` | 讯飞星火 X2.6 |
| R2 | 视频附件 / `video_in` | Qwen3.8-Max |
| R3 | 生图 / 生视频 / 生音频 | 外接生成位 |
| R4 | GUI / 电脑操作 | 豆包 Seed2.1 |
| R5 | 3D / CAD | Kimi K3.1 Pro |
| R6 | 具身控制 | 外接 |
| R7 | 安全审计 | GLM-5.3，强制评审，任何档位不可跳过 |
| R8 | 密钥 / 凭证路径 | 不改归属，强制 GLM 复核 |
| R9 | 无法识别的二进制附件 | 转人工 |

R7/R8 是“不可被档位覆盖”的两条；直连 DS 也不会放过 DS 不具备的能力。
高危路径清单在 `core/risk-paths.json`，评审强度自动升一档，评审人固定 GLM-5.3。

---

## 验证

```powershell
# 闸门自测（19 条断言）
node core/gate.mjs --selftest

# 单独启动内核（调试用，不托管、不自动退出）
$env:MMR_STANDALONE="1"
node daemon.mjs
```

插件激活后：

```powershell
/mmr status
```

应返回档位、主控模型、速度和控制台地址。

---

## 已知边界

- **分派与执行是两层。** `mmr_route` / `mmr_execute` 负责“派给谁”；`mmr_chat`、`mmr_fanout`、`mmr_execute` 的外部任务会通过路由器守护进程直连厂商 API；它们不会替你改本地仓库文件，代码落地仍由 DS 或对应 Agent 执行。
- 闸门只判可机检信号：附件 MIME、工具名、路径、显式 `requires`。语义难度不进闸门。
- 关键词类检测（例如正文说“这段视频”但附件是链接）会漏，需要上游把附件信息填全。
- 子任务粒度的拦截依赖 DS 拆得够细；拆得太粗会漏掉闸门。
- 能力表会过期：`core/models.json` 带版本号，建议每季度复核价格与能力。
- 密钥只存本地明文 JSON（0600）。需要更强保护时，把它换成系统凭证库或 DPAPI；插件接口本身不回显密钥。
- 音频转写/合成需要本机 `ffmpeg` 可解码；生图和语音还需要对应厂商的 Key。
- 输出上限默认就是模型上限（Kimi 1M / 豆包 256K / GLM、Qwen 128K），这也是唯一真正的刹车：单次调用最多吐这么多 token 就会停。超时是空闲式且自适应的（基础 60 秒，输入每 1000 token 加 2 秒，封顶 15 分钟），不设总时长上限；可用环境变量 `MMR_IDLE_MS` / `MMR_IDLE_MAX_MS` / `MMR_MAX_CALL_MS` 调整（最后一个默认 0 = 不限）。

---

## 卸载

1. `plugin_manager remove_bundle target=dsh-multi-model-router`；
2. 需要彻底清数据时删除 `$DSH_HOME/multi-model-router/`。

卸载时宿主会先释放租约并关闭自己拉起的 daemon；共享实例按空闲回收。

---

## 开源

本项目以 [MIT](./LICENSE) 许可证开源。你可以自由使用、修改、再分发，包括商用；保留版权声明即可。

### 参与

- 发现问题和缺陷：开 Issue，附上 DSH 版本、插件版本、操作系统，以及 `%USERPROFILE%\.dsh\multi-model-router\daemon.log` 的相关片段（**先搜一遍里面有没有你的 API Key**）。
- 改进模型能力表 / 价格 / 输出上限：直接改 `core/models.json` 提 PR，注明数据来源和日期。
- 改进闸门规则：`core/gates.json` + `core/risk-paths.json`，请附上能复现的用例，并跑一次 `node core/gate.mjs --selftest` 确认不回归。

### 版本兼容

插件依赖 DSH 的客户端 Slot 与工具注册 API。当前在 **DSH 桌面版 0.2.2** 上验证；DSH 升级后如出现界面挂载失败，先看 `host.log` 的 Slot 报错。

### 免责

- 模型能力、价格、输出上限是 2026 年 12 月的快照，会过时；`core/models.json` 带版本号，建议每季度复核。
- 密钥以明文 JSON 存本地（文件权限 0600）。需要更强保护时请改用系统凭证库或 DPAPI。
- 调度结果由模型决定，不保证正确性；涉及安全、支付、密钥的改动仍应由人复核。