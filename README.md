# Brief Me

> A DeepSeek Harness plugin that makes the agent brief you first: scope before edits, evidence before conclusions. Bundles analysis-guard and change-guard.

Brief Me 是一个 DeepSeek Harness 插件：把 `analysis-guard` 和 `change-guard` 两个 skill 直接内置到插件里，并在文件修改前加一道门禁——先加载 `change-guard`，再用 `brief_me` 说明本次改动范围，才允许写文件。

## 它做什么

- 在 skill 目录中注册内置的 `analysis-guard` 和 `change-guard`（不用再依赖 `~/.agents/skills` 里的副本）。
- 注册 `brief_me` 工具，用来记录当前 turn 的改动范围：`summary`、`files`、`notDoing`、可选的 `hosts`。
- 在 `write` / `edit` / `apply_patch` 执行前检查：
  - 当前 turn 是否成功加载过 `change-guard`；
  - 当前 turn 是否成功调用过 `brief_me`；
  - 工具要改的文件是否都在 `brief_me.files` 里。
- 任一条件不满足时拒绝该次写文件调用，并把该怎么补（加载 skill、`brief_me`、补文件）作为错误返回给模型。新的用户 turn 会重新要求加载和声明。

`brief_me.files` 填相对当前工作目录的路径或绝对路径；要允许整个目录时，路径以 `/` 结尾。如果改到一半发现漏了一个文件，再调用一次 `brief_me` 把它加入范围即可。

## 安装

需要 DSH `^0.3.0-rc.4`。发布后可以安装：

```sh
dsh plugin --profile desktop add dsh-brief-me
```

本地开发时，在 **插件 → 添加插件** 里选择这个目录即可。安装后打开插件，可以在插件页看到 Brief Me 的图标和说明；新会话里会多出 `brief_me` 工具，skill 目录里会多出两个内置 skill。

## 用法

1. 要改文件时先调用 `skill({ name: "change-guard" })` 加载规则。
2. 调用 `brief_me`，例如：

   ```json
   {
     "summary": "给列车控制页加入刷新后距离续算",
     "files": ["src/views/tunnel/index.vue", "src/views/tunnel/utils/droneDistance.ts"],
     "notDoing": "不改其他页面，不改数据接口",
     "hosts": ["/tunnelControl"]
   }
   ```

3. 之后才能调用 `write` / `edit` / `apply_patch`；只能改 `files` 里声明的文件。
4. 本轮结束、用户发来新消息后，门禁状态清空：重新加载 `change-guard` 并 `brief_me`。

只读分析不需要 `brief_me`。被门禁拦下时，错误里会直接说明是缺 change-guard、缺 `brief_me`，还是文件超出声明范围。

## 哪些事它管不了

这是一个流程护栏，不是安全沙箱：

- 只拦 `write` / `edit` / `apply_patch`。`bash`、`cua_run_code`、`plugin_manager` 等可以用别的方式改文件或状态，未纳入 v0.1 门禁。
- `brief_me` 只把范围记下来，不会弹窗让用户批准；它也不能判断改动是不是“最小”、证据够不够、根因找得对不对。那些仍然靠 skill 正文和你的判断。
- 无法从 `apply_patch` 入参解析出目标文件时（没有 `*** Add/Update/Delete File:` 或 `*** Move to:` 行），门禁会拒绝该 patch。
- 被加载的 skill 还受 DSH 自己的优先级影响：项目级同名 skill 可能覆盖插件内置的这份正文。
- `brief_me.files` 是路径字符串匹配，不解析符号链接；它不是 access control。

## 开发

纯 ESM JavaScript，无构建步骤、无运行时依赖。

```sh
node --test
```

目录：

- `index.js` — 插件入口：注册两个 skill、`brief_me`、`tools/pre-execute` 门禁。
- `lib/gate.js` — 无副作用的范围校验与事件折叠，单测直接测这里。
- `skills/` — 内置的两个 skill 原文；`change-guard` 末尾加了一段 Brief Me 门禁说明。
- `locale/`、`icon.svg` — 插件页的标题、说明与图标。
- `test/` — `node:test` 单测。

## License

MIT
