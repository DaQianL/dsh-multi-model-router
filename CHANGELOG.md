# 更新记录

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## 1.2.0 — 2026-12

首个公开版本。

### 调度内核
- 硬闸门：按附件 MIME、工具名、路径、显式 `requires` 判定归属，命中即锁定 owner，DeepSeek 无裁量权
- 四档：`DS` 直连 / `极速` / `标准` / `经济`，档位按会话保存
- 三问拆解 + `mmr_execute` 子任务契约（goal / owner / acceptance / depends_on）
- 失败阶梯：任务级重试 → 会话级升级 → 全局熔断（10 分钟内 5 次失败，5 分钟探活）
- 高危路径识别（auth / secrets / payments / data / public_api / infra / deps），命中即升档评审

### 模型接入
- DeepSeek 走宿主账号，无需 Key
- Kimi / GLM / Qwen / 豆包：文本
- 讯飞：语音听写与合成（三元组鉴权）
- MiniMax：生图（唯一具备生成能力的接入位）

### 工具
`mmr_route` `mmr_contract` `mmr_status` `mmr_set_gear` `mmr_set_mode` `mmr_stage` `mmr_ask` `mmr_report` `mmr_chat` `mmr_fanout` `mmr_execute` `mmr_execute_async` `mmr_job` `mmr_transcribe` `mmr_tts` `mmr_image`

### 界面
- 会话标题右侧四档开关 + `↗ 控制台` 入口
- 运行条：`● 主控模型 +N · NN tok/s`
- 本地控制台：设置 / 日志 / 额度，`127.0.0.1` 随机端口 + 一次性 token

### 工程
- 零第三方依赖，仅用 Node 标准库
- 内核跑在独立子进程，带握手、租约、崩溃重启
- 密钥只落本地 `settings.json`（0600），页面只回显掩码

## 1.0.x — 2026-11

内部迭代版，未公开。用于跑通闸门、三档与速度实测；结论见 `docs/benchmark-2026-11-12.md`。
