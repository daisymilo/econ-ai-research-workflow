# Fatigue Guard：科研人机协作认知疲劳监测工具（可选配套）

一套面向高强度AI科研协作的**本地化认知疲劳静默监测与专注力探针工具**，基于纯 Node.js 标准库实现（零第三方依赖），用于在长时间与大模型高强度互动时，防范研究者因疲劳而“无意识连续批准”（认知投降），守住人机协同中的人工把关底线。

---

## 核心设计

1. **后台静默行为监测（可选，当前适配 Antigravity Hook）**：
   - 仅监听会话开始、用户输入前与单轮结束事件，不拦截任何工具调用，不中止对话。
   - 提示信息仅展示给研究者本人，**不发送给大模型上下文**，零干扰正常学术讨论。
   - 基于交互节奏（如连续对长输出短时放行、阅读速度异常偏快、连续专注时长过长等）累积风险分，达到阈值时在界面给出一行轻量提示。
2. **PVT + Go/No-Go 客观专注力探针（跨工具通用，离线本地运行）**：
   - **PVT 警觉度测试**：测量反应时中位数与失神次数（≥500ms），对比当日开工基线。
   - **Go/No-Go 抑制控制测试**：绿圆按空格、红叉忍住不按，直接测量“防无意识乱批准”的刹车能力。
   - **全程约 45~60 秒**，无需依赖主观自我评估，测出 `FATIGUED` 时给出休息建议并同步更新本地状态。
3. **隐私保护与离线校准**：
   - 所有状态与埋点仅保存在本机 `~/.fatigue-guard/`（可通过环境变量 `FATIGUE_GUARD_DIR` 自定义目录），**绝不记录研究正文与原始提示词内容**，仅存字数、耗时、规则分与毫秒级测试指标。
   - 内置 `analyze.mjs`，可统计静默提示确凿率与漏报率，便于按个人工作节奏微调 `config.json` 中的阈值。

---

## 环境要求与适用范围

- **运行环境**：Node.js 18+（零 npm 依赖，克隆即用）。
- **独立专注力探针与校准报告**：不绑定任何AI工具，可在任意电脑上独立使用（Windows 可直接双击 `.cmd` 快捷入口；macOS / Linux 可在终端运行 `node probe_server.mjs` 后在浏览器打开输出地址）。
- **后台静默 Hook**：当前 `install-hooks.mjs` 与 `hook.mjs` 按 Antigravity 的 `~/.gemini/config/hooks.json` 接口编写，其余支持 Hook 机制的 Harness 工具可参考 `hook.mjs` 中的输入输出结构按需适配。

---

## 快速使用

### 1. 独立使用专注力探针（无需安装 Hook，任意AI工具通用）

Windows 用户可直接双击本目录下的批处理文件，或在终端运行以下命令：

```powershell
# 每日开工前：建立今日清醒基线（约 60 秒）
node probe_server.mjs --mode baseline

# 工作间隙或感觉走神时：快速认知复测（约 45 秒）
node probe_server.mjs --mode check

# 查看历史校准报告（确认静默提示确凿率与漏报特征）
node analyze.mjs
```

Windows 快捷入口文件：
- `开工基线测试.cmd`：双击启动今日基线校准
- `快速疲劳复测.cmd`：双击启动快速复测
- `查看校准报告.cmd`：双击查看校准统计报告

### 2. 启用后台静默监测 Hook（Antigravity 用户可选）

```powershell
# 预览将写入 ~/.gemini/config/hooks.json 的配置（不改动文件）
node install-hooks.mjs --dry-run

# 启用全局旁路 Hook
node install-hooks.mjs

# 查看当前安装状态
node install-hooks.mjs --status

# 随时安全停用并移除（不影响其他已有 Hook）
node install-hooks.mjs --uninstall
```

### 3. 运行自检测试

```powershell
node test-suite.mjs
```

测试脚本会在系统临时目录中隔离运行 10 项端到端校验（覆盖基线提醒、探针服务接口、静默检测触发、隐私防泄露、恢复解除、校准统计与 Hook 安全安装卸载），不会改动本机已有配置。
