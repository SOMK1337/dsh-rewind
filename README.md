<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/hero-light.svg">
  <img alt="dsh-rewind — Time-travel message rewind and file rollback for DeepSeek Harness" src="assets/hero-dark.svg" width="100%">
</picture>

<br/>
<br/>

<p>
  <a href="https://github.com/SOMK1337/dsh-rewind/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/SOMK1337/dsh-rewind/ci.yml?branch=main&style=flat-square&label=tests&color=2563eb" alt="CI Status"/>
  </a>
  <a href="https://github.com/SOMK1337/dsh-rewind/releases">
    <img src="https://img.shields.io/github/v/release/SOMK1337/dsh-rewind?style=flat-square&color=1e293b&label=release" alt="Release"/>
  </a>
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-%3E%3D0.3.0--rc.1-1e293b?style=flat-square" alt="DeepSeek Harness Compatibility"/>
  <img src="https://img.shields.io/badge/runtime%20deps-0-16a34a?style=flat-square" alt="Zero Runtime Dependencies"/>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-1e293b?style=flat-square" alt="MIT License"/>
  </a>
</p>

<p>
  <strong>简体中文</strong> &nbsp;&middot;&nbsp; <a href="README.en.md">English</a>
</p>

</div>

---

**`dsh-rewind`** 是面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（Desktop / Web）的原生撤回与工作区文件回滚插件。它复刻了 Antigravity 的消息级撤回体验：在每条用户消息下方提供撤回按钮与实时差异确认弹窗，一键将**对话上下文**与**工作区文件更改**同步回滚至指定消息之前，并内置零损耗**一键恢复撤销（Redo）**。

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/ui-preview-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/ui-preview-light.svg">
  <img alt="dsh-rewind UI Preview" src="assets/ui-preview-dark.svg" width="100%">
</picture>
</div>

---

## 核心特性

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>原生 UI 深度集成</strong><br/>
      注入 <code>conversation.chat.user-actions</code> 与 <code>shell.overlay</code> 槽位，使用 DeepSeek Harness 原生 <code>Modal</code>、<code>Checkbox</code>、<code>Tooltip</code> 与 <code>Toast</code> 原语，自动跟随浅色 / 深色主题。
    </td>
    <td width="50%" valign="top">
      <strong>实时差异预览与精准还原</strong><br/>
      点击撤回时即时对比目标轮次前快照与当前磁盘状态，精确列出每项 <code>恢复修改</code> / <code>删除新增</code> / <code>重新创建</code> 及行统计，可按需勾选是否还原文件与是否将原消息放回输入框。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>三层快照引擎 · 零污染仓库</strong><br/>
      Git 仓库下使用独立私有对象库与临时索引，完全不触碰用户的 <code>.git/index</code>、<code>HEAD</code> 或 <code>stash</code>；非 Git 目录自动启用外部 Shadow-Git，同时覆盖 <code>bash</code> / <code>pwsh</code> 脚本改动与 <code>.env</code> 忽略文件。
    </td>
    <td width="50%" valign="top">
      <strong>原生 <code>origin: 'rewind'</code> 与一键 Redo</strong><br/>
      遵循只追加会话日志不变量，创建 <code>origin: 'rewind'</code> 子会话原位替换侧栏条目并归档旧会话；支持跨多次撤回的连续多步回滚，并在每次还原前自动持久化安全备份，顶部 Toast 支持一键恢复撤销。
    </td>
  </tr>
</table>

---

## 快速安装

插件采用纯零依赖 ESM + 原生前端模块格式，无需编译步骤，直接通过 `dsh plugin` 安装即可：

### Windows · DeepSeek Harness Desktop

```powershell
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add github:SOMK1337/dsh-rewind
```

### DeepSeek Harness Web / CLI（跨平台）

```bash
npx -y @deepseek-ai/dsh plugin --profile web add github:SOMK1337/dsh-rewind
```

### 从本地克隆安装

```bash
git clone https://github.com/SOMK1337/dsh-rewind.git
npx -y @deepseek-ai/dsh plugin --profile desktop add ./dsh-rewind
```

> 安装完成后**重启 DeepSeek Harness Desktop / Web 服务**即可生效。安装前已发出的旧消息不包含历史文件快照（仍可撤回对话），重启后的每一轮新对话均会自动记录工作区快照。

### 卸载

```powershell
# Windows Desktop
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop remove dsh-rewind

# Web CLI
npx -y @deepseek-ai/dsh plugin --profile web remove dsh-rewind
```

---

## 工作原理

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg">
  <img alt="dsh-rewind Architecture" src="assets/architecture-dark.svg" width="100%">
</picture>
</div>

### 三层文件快照策略

所有快照持久化保存在 `~/.dsh/workspace-checkpoints/`（遵循 `$DSH_HOME`），跨会话与重启后依然可还原与重做：

| 层级 | 适用场景 | 追踪范围 | 隔离保障 |
| :--- | :--- | :--- | :--- |
| **Tier 1 · Private Git** | 标准 Git 仓库 | 全仓库文件（含二进制、CRLF、shell 改动） | 使用独立 `GIT_OBJECT_DIRECTORY` + 临时 `GIT_INDEX_FILE`，`core.autocrlf=false` 且禁用 hooks/filters，零修改用户 `.git` |
| **Tier 2 · Shadow-Git** | 非 Git 普通目录 | 工作区全部文件（含 `bash` / `pwsh` 改动） | 维护外部 bare 仓库于 `~/.dsh/workspace-checkpoints/shadow-git/`，不在工作区创建 `.git`，内置大目录安全上限保护 |
| **Tier 3 · Binary CAS** | Git 忽略文件（如 `.env`）、仓库外文件或超大目录兜底 | `write` / `edit` / `apply_patch` / `str_replace_editor` 变更 | 通过 `fs/*-intent` 前置钩子在写入前按 SHA-256 留存原始字节，自动按父路径规范化处理 Windows 8.3 短路径 |

### 关键工程细节

- **零 TTFT 延迟 + 无竞态屏障**：在 `turn/start` 时异步启动基线快照（与模型首字延迟并行），并在 `tools/pre-execute` 处等待基线完成，确保任何文件或 Shell 工具都不会在快照就绪前修改磁盘。
- **定向差异还原**：还原时绝不执行 `git reset --hard` 或 `git clean -fd`，而是按 `git diff-tree -r -z --raw --no-renames` 精确计算变更集，通过单次 `git cat-file --batch` 批量读取原始字节，按「删除新增 -> 清理空目录 -> 原子覆写/重建」顺序执行，并在 Windows 上自动重试 `EBUSY`/`EPERM`。
- **精确截断边界**：回滚第 `N` 轮时自动向前定位该消息入队的 `agent/inbox/spliced` 之前，避免旧消息残留在待执行队列中被重复触发；回滚第 1 轮时创建干净的空 `origin: 'rewind'` 会话并保留原模型与预设。

---

## 斜杠命令与 RPC 接口

除了消息操作栏的图形化按钮外，也支持在输入框直接使用斜杠命令：

| 命令 | 说明 |
| :--- | :--- |
| `/undo` | 打开「确认撤销」弹窗（默认定位当前会话最新一轮用户消息） |
| `/undo list` | 列出当前会话（含跨撤回继承谱系）所有已记录的文件快照轮次 |
| `/undo <turn>` | 直接撤回至指定轮次之前并还原文件更改 |
| `/undo <turn> nofiles` | 仅撤回对话上下文，不修改工作区文件 |
| `/undo redo` | 恢复最近一次撤销操作（还原对话与文件） |

Host 端在 `/dsh-rewind` 通道上暴露了仅限 Host Owner 访问的认证 RPC 端点：`preview`、`execute`、`redo`、`status`。

---

## 开发与测试

要求 Node.js `>= 20` 与系统已安装 `git`。仓库零第三方运行时依赖，可直接运行完整单元测试与 Host/Client 闭环测试：

```bash
npm test
# 或直接运行
node test/rewind.test.mjs
```

测试覆盖：
1. **Tier 1 Git 仓库**：CRLF 字节无损、二进制文件、删除重建、新建嵌套目录清理、`.env` gitignored CAS 补充、用户暂存区保留、Redo 往返校验。
2. **Tier 2 非 Git Shadow-Git**：外部仓库无侵入校验、跨 `origin: 'rewind'` 子会话谱系继承、Redo 往返校验。
3. **截断边界解析**：Turn 1 空会话重置与 Turn N 入队前精准截断。
4. **Client 模块契约**：`window.__ModuleLoader__.load` 经典脚本执行、CSS 样式表注入、槽位与 `/undo` 装饰注册。
5. **Host 端到端闭环**：完整 Cordis 钩子 -> Owner 鉴权 -> RPC `preview` / `execute` / `redo` -> `/undo list`。

---

## 许可证

基于 [MIT License](LICENSE) 开源。
