# magpie-kettu-day-card（全量每日用量卡）

基于 Magpie 官方社区插件 [`@magpie-community/page-day-card`](https://github.com/magpie-community/plugins/tree/main/packages/day-card)（MIT）改造，**完整保留官方小票渲染、背景库、字体、缩放、复制图片与保存 PNG 能力**，并升级为**严格只读的全量用量聚合器**。

## 统计范围（自动去重，默认 `全部用量`）
1. **Magpie 网关日志**（含实时与压缩归档）：
   - `~/.config/magpie/usage.jsonl`
   - `~/.config/magpie/usage-archive/usage-*.jsonl.gz`
   - 覆盖 `magpie` / `memory` / `ChatGPT` / `armor` / `Python` / `Bun` 等全部经由网关的调用及错误数。
2. **Kettu 多账号隔离目录**（直扫 `~/.kettu/agents/*`，无需等待 `yetone/magpie#10765` 合并）：
   - `antigravity~<slug>/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl`
   - `codex~<slug>/{sessions,archived_sessions}/.../rollout-*.jsonl`
   - `claude-code~<slug>` / `claude~<slug>` `/projects/<proj>/*.jsonl`
3. **本机默认 CLI 目录**：`~/.gemini/antigravity-cli`、`~/.codex`、`~/.claude`（自动按真实路径对软链去重）。
4. **Kettu `usage.db` 补充源**（严格 `readonly: true`）：自动补齐没有标准 CLI 日志目录的 Agent（如 `omp`、`deepseek`、`zcode`）。

> 去重策略：经网关发出的 Codex / Claude Code / Antigravity 调用按 `(agent, input + cache_read, output)` 与 CLI 日志精确抵消，避免双计；同时可在页面顶栏切换为「仅 Kettu 隔离目录」「隔离目录 + 默认 CLI 目录」或「仅 Kettu `usage.db`」。

## 特性
- **完整复用官方小票 UI**：日 / 周 / 月 / 全部切换、20 种背景与自定义图片、`Day Mono` 字体、双击/滚轮缩放、复制图片、保存 PNG。
- **多账号开关**：勾选合并（如 `ANTIGRAVITY` / `CODEX`），取消勾选则按 `ANTIGRAVITY (ADMIN)`、`CODEX (PLUS-9)` 等独立拆分。
- **变体模型价格匹配**：内置 `Kettu dev` 最新 `prices.json`（`2026-12-19`）与变体后缀剥离（`auto-`、`codex-`、`-medium/-high/-tiered-high` 等），自动读取 Magpie 汇率缓存支持 USD / CNY 切换。
- **严格只读与隐私保护**：绝不修改 Kettu 的 `app.asar` 或数据库，不读取对话正文、API Key 或账号凭据。

## 安装到本地 Magpie

```sh
magpie plugin add github:dashitongzhi/magpie-kettu-day-card
# 或本地目录（示例）：
magpie plugin add /path/to/magpie-kettu-day-card
```

卸载：

```sh
magpie plugin rm github:dashitongzhi/magpie-kettu-day-card
```

## 许可与致谢
- 代码以 MIT 许可发布；基于 [`@magpie-community/page-day-card`](https://github.com/magpie-community/plugins/tree/main/packages/day-card)。
- 原版品牌资产声明保留在 [NOTICE](./NOTICE)。
- 默认本地服务端口为 `43839`（可在插件选项 `port` 修改）。
