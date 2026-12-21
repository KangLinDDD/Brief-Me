# Brief Me

> A DeepSeek Harness plugin that makes the agent brief you first: scope before edits, evidence before conclusions. Bundles analysis-guard and change-guard.

Brief Me 是一个 DeepSeek Harness 插件：把 `analysis-guard` 和 `change-guard` 两个 skill 内置到插件里，把其中可机械判断的规则做成运行时门禁，并在回答结束前做结构检查和一次独立语义复审。

## 它做什么

- 在 skill 目录中注册内置的 `analysis-guard` 和 `change-guard`（不用再依赖 `~/.agents/skills` 里的副本）。
- 用本 turn 最近一次成功加载的 guard skill 决定模式：加载 `analysis-guard` 进入只读分析模式，加载 `change-guard` 进入改动模式，再加载另一个即切换；新的用户 turn 会清空模式。
- 只读分析模式会拒绝 `write` / `edit` / `apply_patch`，并提示先加载 `change-guard` 切换。
- 改动模式在 `write` / `edit` / `apply_patch` 执行前检查：
  - 本 turn 是否成功加载过 `change-guard`；
  - 是否成功调用过 `brief_me`，目标文件是否都在 `brief_me.files` 里；
  - 改已存在的文件前，本 turn 是否用 `read` 成功读过它（新建文件不用）。
- `apply_patch` 删除或移动文件会先弹出确认并列出目标。
- 这些检查会给出具体错误；另有一层不可撤销的最终拒绝：没有经过前置核验的写调用最终一定被拒，别的插件不能靠监听器顺序把它放行。
- turn 结束前，检查最后一条回答是否包含对应模式的交付结构；缺项时自动提醒模型补齐一次，同一个 turn 不会重复提醒，补完仍缺也会放行。
- 结构检查通过后，会用当前会话的模型再做一次独立上下文复审（无工具、不写会话日志），按「证据、根因、最小改动」只报明确问题。材料只有用户本轮原话、`brief_me` 声明、读/改过的文件清单、最终回答，以及回答里引用的本地 `file:line` 附近片段；不读网页或截图，超长会截断。
- 复审前先核对回答里的本地 `file:line` 引用（Markdown 链接或行内代码里的 `path:line` / `path#L12`）：文件不存在、行号越界、范围写反都直接算复审不通过。
- 默认最多核对 12 处引用、片段总长 3,000 字符。还有引用超出这个范围时，会问你选「继续核验」还是「不继续，放行」：继续只放宽本轮上限并继续语义复审；不继续则跳过本轮语义复审、直接放行。每个 turn 最多问一次。
- 复审不通过时不会自动拦，而是问你选「重新拦截并返工」还是「放行」；选前者才把复审意见发回模型。每个 turn 最多调用模型复审 2 次（首答一次、返工后一次；本地引用核对不占这 2 次）；模型调用失败、解析失败、问不到用户都放行。
- 新的用户 turn 会重新要求加载和声明。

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

3. 改已存在的文件前，先用 `read` 读过它；之后才能调用 `write` / `edit` / `apply_patch`，且只能改 `files` 里声明的文件。
4. 本轮结束、用户发来新消息后，门禁状态清空：重新加载 `change-guard` 并 `brief_me`。

只读分析时加载 `analysis-guard`：之后写文件会被拒，直到加载 `change-guard` 切换模式；不需要 `brief_me`。两类交付的回答都会在 turn 结束前做结构检查，通过后再做独立语义复审：

- 分析交付要有：结论与证据、影响面、待你拍板、不推荐的方案及原因、至少一个证据等级（已证实 / 推断 / 未验证）；本 turn 没改文件时注明「未修改任何文件」。
- 改动交付要有：结论与证据、改动内容与影响面、没做什么、需要你验证什么、验证到什么程度（没跑什么）。

引用本地文件时，用 Markdown 链接或行内代码写 `path:line` / `path#L12`，才会参与引用核对。

## 哪些事它管不了

这是一个流程护栏，不是安全沙箱：

- 只拦 `write` / `edit` / `apply_patch`。`bash`、`cua_run_code`、`plugin_manager` 等可以用别的方式改文件或状态，未纳入门禁。
- `brief_me` 只把范围记下来，不会弹窗让用户批准；它本身不能判断改动是不是“最小”、证据够不够、根因找得对不对。后三项交给独立语义复审，但复审也只是基于有限材料的模型判断，不是证明。
- 结构检查只检查回答里有没有那些段落、标记和关键字，不判断证据是否属实、结论是否成立、验证是否真的做到；写出标题也可以形式上凑过。
- 语义复审可能漏报、误报：材料超长会截断，只认 Markdown 链接和行内代码里的本地 `file:line`，不读网页或截图。
- 结构纠偏每个 turn 只发一次，模型不理会就不会再拦。
- 读后改只认本 turn `read` 工具的成功结果（`bash cat` 等不算），且只确认读过，不校验读过之后文件有没有再被改动。
- 无法从 `apply_patch` 入参解析出目标文件时（没有 `*** Add/Update/Delete File:` 或 `*** Move to:` 行），门禁会拒绝该 patch。
- 模式门禁只认本 turn 成功加载了同名 skill；项目级同名 skill 可能覆盖插件内置的正文，门禁看不到正文差异。
- `brief_me.files` 是路径字符串匹配，不解析符号链接；它不是 access control。

## 开发

纯 ESM JavaScript，无构建步骤、无运行时依赖。

```sh
node --test
```

目录：

- `index.js` — 插件入口：注册两个 skill、`brief_me`，写门禁、最终拒绝、turn 结束前的结构检查、语义复审与用户选择。
- `lib/gate.js` — 无副作用的事件折叠、范围与已读检查、输出清单匹配，单测直接测这里。
- `lib/review.js` — 本地引用核对、复审材料拼装与复审结果解析，单测直接测这里。
- `skills/` — 内置的两个 skill 原文；两份末尾都带有 Brief Me 门禁说明。
- `locale/`、`icon.svg` — 插件页的标题、说明与图标。
- `test/` — `node:test` 单测。

## License

MIT
