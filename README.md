# Brief Me

> A DeepSeek Harness plugin that bundles the analysis-guard and change-guard skills.

Brief Me 是一个 DeepSeek Harness 插件：把 `analysis-guard` 和 `change-guard` 两个 skill 内置到插件里，注册到 harness 的 skill 目录。

从 0.4.0 起，这个插件只注册 skill，不再有任何运行时校验：没有 `brief_me` 工具，不拦 `write` / `edit` / `apply_patch`，不检查回答结构，也不调用模型复审。什么时候用哪个 skill，由 skill 的 description 和 harness 全局规则约定。

## 它做什么

- 注册两个内置 skill：
  - `analysis-guard`：交付物是回答而不是改文件（排查、分析、评审、方案或计划）时加载；要求零写入、结论标证据等级、排查按层走、边界与克制。
  - `change-guard`：即将创建、编辑、删除或重命名文件前加载；要求先写清范围、先停下来问、最小改动、改完逐项验证、交付 5 件事。
- skill 的 description 写明调用时机：`analysis-guard` 用于回答类任务，改文件前不要加载；`change-guard` 用于改文件前，只需回答时不要加载。

## 调用时机配置

DSH 会把 skill 的 name 和 description 放进可用 skill 目录，模型据此调用 `skill` 工具加载。要在全局固定时机，在 `~/.dsh/AGENTS.md` 里写两条：

- 交付物是回答而不是改文件（排查、分析、评审、方案或计划）时，先调用 `skill` 工具加载 `analysis-guard`，按它的规则做。
- 即将创建、编辑、删除或重命名文件前，先调用 `skill` 工具加载 `change-guard`，按它的规则做。

项目有自己的规则时，也可以写在项目的 `AGENTS.md` 里。

## 安装

需要 DSH `^0.3.0-rc.4`。发布后可以安装：

```sh
dsh plugin --profile desktop add dsh-brief-me
```

本地开发时，在 **插件 → 添加插件** 里选择这个目录即可。安装后打开插件，可以在插件页看到 Brief Me 的图标和说明；新会话的 skill 目录里会多出两个内置 skill。

## 用法

- 分析类任务：调用 `skill({ name: "analysis-guard" })`，按正文规则分析。
- 改文件前：调用 `skill({ name: "change-guard" })`，按正文规则改并交付。

不需要范围声明工具，也不再按 turn 重置任何门禁状态。

## 它不做什么

- 不拦工具调用，不检查 `write` / `edit` / `apply_patch` 前的模式、范围或是否读过文件。
- 不检查回答的段落、关键字或证据等级，没有结构纠偏。
- 不核对本地引用，不调用模型做语义复审，不弹用户提问。
- skill 是给模型的指令，不是强制约束；是否遵守取决于模型，没有代码兜底。

## 开发

纯 ESM JavaScript，无构建步骤、无运行时依赖。

```sh
node --test
```

目录：

- `index.js` — 插件入口：只注册两个内置 skill。
- `skills/` — 内置的两个 skill 原文。
- `locale/`、`icon.svg` — 插件页的标题、说明与图标。
- `test/` — `node:test` 单测。

## License

MIT
