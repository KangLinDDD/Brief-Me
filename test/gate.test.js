import { test } from "node:test"
import assert from "node:assert/strict"
import {
  checkWriteGate,
  coversPath,
  extractPatchFiles,
  extractTargetFiles,
  missingOutputSections,
  normalizeBriefArgs,
  summarizeTurn,
} from "../lib/gate.js"

const BRIEF = {
  summary: "改一处文案",
  files: ["src/a.ts", "src/dir/"],
  notDoing: "不改接口",
}

const skillCall = (id = "skill-1", name = "change-guard") => ({
  type: "tool/call",
  data: { name: "skill", callId: id, arguments: JSON.stringify({ name }) },
})
const briefCall = (id = "brief-1", args = BRIEF) => ({
  type: "tool/call",
  data: { name: "brief_me", callId: id, arguments: JSON.stringify(args) },
})
const result = (callId, isError = false) => ({
  type: "tool/result",
  data: { message: { toolCallId: callId, isError } },
})
const readCall = (callId, file_path) => ({
  type: "tool/call",
  data: { name: "read", callId, arguments: JSON.stringify({ file_path }) },
})
const turn = (events) => [{ type: "turn/start", data: { turn: 1 } }, ...events]
const loadedTurn = (extra = []) =>
  turn([skillCall(), result("skill-1"), briefCall(), result("brief-1"), ...extra])
const write = (file_path) => ({ name: "write", args: { file_path } })

test("normalizeBriefArgs accepts the required fields and defaults hosts to []", () => {
  assert.deepEqual(normalizeBriefArgs(BRIEF), {
    ok: true,
    value: { summary: "改一处文案", files: ["src/a.ts", "src/dir/"], notDoing: "不改接口", hosts: [] },
  })
  const withHosts = normalizeBriefArgs({ ...BRIEF, hosts: ["/flight"] })
  assert.deepEqual(withHosts.ok && withHosts.value.hosts, ["/flight"])
})

test("normalizeBriefArgs rejects invalid scope input", () => {
  assert.equal(normalizeBriefArgs(undefined).ok, false)
  assert.equal(normalizeBriefArgs({ ...BRIEF, summary: "  " }).ok, false)
  assert.equal(normalizeBriefArgs({ ...BRIEF, notDoing: "" }).ok, false)
  assert.equal(normalizeBriefArgs({ ...BRIEF, files: [] }).ok, false)
  assert.equal(normalizeBriefArgs({ ...BRIEF, files: ["ok", ""] }).ok, false)
  assert.equal(normalizeBriefArgs({ ...BRIEF, hosts: "one" }).ok, false)
})

test("extractPatchFiles reads add, update, delete and move lines", () => {
  const patch = [
    "*** Begin Patch",
    "*** Add File: src/new.ts",
    "+export const a = 1",
    "*** Update File: src/a.ts",
    "*** Move to: src/b.ts",
    "*** Delete File: src/old.ts",
    " *** Update File: fake-context.ts",
    "*** End Patch",
  ].join("\n")
  assert.deepEqual(extractPatchFiles(patch), ["src/new.ts", "src/a.ts", "src/b.ts", "src/old.ts"])
  assert.deepEqual(extractPatchFiles("not a patch"), [])
})

test("extractTargetFiles reads write, edit and apply_patch arguments", () => {
  assert.deepEqual(extractTargetFiles("write", { file_path: "a.ts" }), ["a.ts"])
  assert.deepEqual(extractTargetFiles("edit", { file_path: "b.ts" }), ["b.ts"])
  assert.deepEqual(extractTargetFiles("apply_patch", { input: "*** Update File: c.ts\n" }), ["c.ts"])
  assert.deepEqual(extractTargetFiles("write", {}), [])
  assert.deepEqual(extractTargetFiles("read", { file_path: "a.ts" }), [])
})

test("coversPath is exact for files and directory-prefix for entries ending in /", () => {
  const cwd = "/repo"
  assert.equal(coversPath("src/a.ts", "src/a.ts", cwd), true)
  assert.equal(coversPath("/repo/src/a.ts", "src/a.ts", cwd), true)
  assert.equal(coversPath("src/a.ts", "src/b.ts", cwd), false)
  assert.equal(coversPath("src/dir/", "src/dir/a.ts", cwd), true)
  assert.equal(coversPath("src/dir/", "src/directory/a.ts", cwd), false)
  assert.equal(coversPath("src/dir/", "src/dir/", cwd), true)
  assert.equal(coversPath("src/dir/", "src/dir/../secret.ts", cwd), false)
})

test("summarizeTurn only trusts successful skill and brief_me calls in the latest turn", () => {
  const events = [
    ...turn([skillCall("old-skill"), result("old-skill"), briefCall("old-brief"), result("old-brief")]),
    { type: "turn/start", data: { turn: 2 } },
    skillCall("new-skill", "change-guard"),
    result("new-skill", true),
  ]
  const state = summarizeTurn(events)
  assert.equal(state.loadedSkills.has("change-guard"), false)
  assert.equal(state.briefs.length, 0)
})

test("gate rejects writes before change-guard is loaded", () => {
  const result = checkWriteGate({
    toolName: "write",
    args: { file_path: "src/a.ts" },
    events: turn([]),
    cwd: "/repo",
  })
  assert.equal(result.allowed, false)
  assert.equal(result.code, "BRIEF_ME_CHANGE_GUARD_REQUIRED")
})

test("gate rejects writes before a brief_me scope is recorded", () => {
  const events = turn([skillCall(), result("skill-1")])
  const verdict = checkWriteGate({
    toolName: "write",
    args: { file_path: "src/a.ts" },
    events,
    cwd: "/repo",
  })
  assert.equal(verdict.allowed, false)
  assert.equal(verdict.code, "BRIEF_ME_SCOPE_REQUIRED")
})

test("gate allows a declared exact file and a declared directory after reading them", () => {
  const events = loadedTurn([
    readCall("read-1", "src/a.ts"),
    result("read-1"),
    readCall("read-2", "src/dir/a.ts"),
    result("read-2"),
  ])
  for (const file of ["src/a.ts", "src/dir/a.ts"]) {
    const result = checkWriteGate({ toolName: "edit", args: { file_path: file }, events, cwd: "/repo" })
    assert.equal(result.allowed, true, file)
    assert.equal(result.confirmation, undefined)
  }
})

test("gate rejects a target outside the declared files", () => {
  const result = checkWriteGate({
    toolName: "write",
    args: { file_path: "src/other.ts" },
    events: loadedTurn(),
    cwd: "/repo",
  })
  assert.equal(result.allowed, false)
  assert.equal(result.code, "BRIEF_ME_OUT_OF_SCOPE")
})

test("gate validates every file in a multi-file apply_patch", () => {
  const events = loadedTurn()
  const patch = { input: "*** Update File: src/a.ts\n*** Update File: src/other.ts\n" }
  const result = checkWriteGate({ toolName: "apply_patch", args: patch, events, cwd: "/repo" })
  assert.equal(result.allowed, false)
  assert.equal(result.code, "BRIEF_ME_OUT_OF_SCOPE")
})

test("gate fails closed when apply_patch has no parseable target file", () => {
  const result = checkWriteGate({
    toolName: "apply_patch",
    args: { input: "*** Begin Patch\n*** End Patch" },
    events: loadedTurn(),
    cwd: "/repo",
  })
  assert.equal(result.allowed, false)
  assert.equal(result.code, "BRIEF_ME_UNKNOWN_TARGET")
})

test("gate resets after a new turn/start", () => {
  const events = [
    ...loadedTurn(),
    { type: "turn/start", data: { turn: 2 } },
  ]
  const result = checkWriteGate({
    toolName: "write",
    args: { file_path: "src/a.ts" },
    events,
    cwd: "/repo",
  })
  assert.equal(result.allowed, false)
  assert.equal(result.code, "BRIEF_ME_CHANGE_GUARD_REQUIRED")
})

test("non-write tools are never gated", () => {
  const check = write("src/a.ts")
  const result = checkWriteGate({ toolName: "read", args: check.args, events: [], cwd: "/repo" })
  assert.equal(result.allowed, true)
})

test("summarizeTurn takes the mode from the latest successful guard skill load", () => {
  assert.equal(summarizeTurn(turn([])).mode, undefined)
  assert.equal(
    summarizeTurn(turn([skillCall("s1", "analysis-guard"), result("s1")])).mode,
    "analysis",
  )
  assert.equal(
    summarizeTurn(
      turn([
        skillCall("s1", "analysis-guard"),
        result("s1"),
        skillCall("s2", "change-guard"),
        result("s2"),
      ]),
    ).mode,
    "change",
  )
  assert.equal(
    summarizeTurn(
      turn([
        skillCall("s1", "change-guard"),
        result("s1"),
        skillCall("s2", "analysis-guard"),
        result("s2"),
        skillCall("s3", "brainstorming"),
        result("s3"),
      ]),
    ).mode,
    "analysis",
  )
  assert.equal(
    summarizeTurn(
      turn([skillCall("s1", "analysis-guard"), result("s1", true)]),
    ).mode,
    undefined,
  )
})

test("summarizeTurn tracks successful reads, mutations and the last assistant text", () => {
  const events = loadedTurn([
    {
      type: "user/message",
      data: { content: [{ type: "text", text: "请修 a" }], source: { kind: "user" } },
    },
    readCall("r1", "src/a.ts"),
    result("r1"),
    readCall("r2", "src/b.ts"),
    result("r2", true),
    { type: "tool/call", data: { name: "write", callId: "w1", arguments: '{"file_path":"src/a.ts"}' } },
    result("w1"),
    {
      type: "assistant/message",
      data: { message: { content: [{ type: "text", text: "先写一段" }] } },
    },
    {
      type: "assistant/message",
      data: {
        message: {
          content: [
            { type: "reasoning", text: "想一下" },
            { type: "text", text: "最终结论" },
          ],
        },
      },
    },
    {
      type: "user/message",
      data: { content: [{ type: "text", text: "这是自动纠偏" }], source: { kind: "brief-me" } },
    },
  ])
  const state = summarizeTurn(events)
  assert.deepEqual([...state.readFiles], ["src/a.ts"])
  assert.deepEqual([...state.mutatedFiles], ["src/a.ts"])
  assert.equal(state.mutationCount, 1)
  assert.equal(state.lastAssistantText, "最终结论")
  assert.equal(state.lastUserText, "请修 a")
})

test("gate rejects writes in analysis mode even after change-guard was loaded", () => {
  const events = turn([
    skillCall("s1", "change-guard"),
    result("s1"),
    briefCall("b1"),
    result("b1"),
    skillCall("s2", "analysis-guard"),
    result("s2"),
  ])
  const verdict = checkWriteGate({
    toolName: "write",
    args: { file_path: "src/a.ts" },
    events,
    cwd: "/repo",
  })
  assert.equal(verdict.allowed, false)
  assert.equal(verdict.code, "BRIEF_ME_ANALYSIS_MODE")
  assert.match(verdict.reason, /只读分析模式/)
})

test("loading change-guard again switches back from analysis mode", () => {
  const events = turn([
    skillCall("s1", "analysis-guard"),
    result("s1"),
    skillCall("s2", "change-guard"),
    result("s2"),
    briefCall("b1"),
    result("b1"),
    readCall("r1", "src/a.ts"),
    result("r1"),
  ])
  const verdict = checkWriteGate({
    toolName: "write",
    args: { file_path: "src/a.ts" },
    events,
    cwd: "/repo",
  })
  assert.equal(verdict.allowed, true)
})

test("gate requires a prior successful read of an existing target", () => {
  const missingRead = checkWriteGate({
    toolName: "edit",
    args: { file_path: "src/a.ts" },
    events: loadedTurn(),
    cwd: "/repo",
  })
  assert.equal(missingRead.allowed, false)
  assert.equal(missingRead.code, "BRIEF_ME_READ_REQUIRED")

  const failedRead = loadedTurn([readCall("r1", "src/a.ts"), result("r1", true)])
  assert.equal(
    checkWriteGate({
      toolName: "edit",
      args: { file_path: "src/a.ts" },
      events: failedRead,
      cwd: "/repo",
    }).code,
    "BRIEF_ME_READ_REQUIRED",
  )

  const read = loadedTurn([readCall("r1", "src/a.ts"), result("r1")])
  assert.equal(
    checkWriteGate({ toolName: "edit", args: { file_path: "src/a.ts" }, events: read, cwd: "/repo" })
      .allowed,
    true,
  )
})

test("gate lets a new file be written without a read but requires a read to replace one", () => {
  const fresh = checkWriteGate({
    toolName: "write",
    args: { file_path: "src/dir/new.ts" },
    events: loadedTurn(),
    cwd: "/repo",
    exists: () => false,
  })
  assert.equal(fresh.allowed, true)

  const replace = checkWriteGate({
    toolName: "write",
    args: { file_path: "src/a.ts" },
    events: loadedTurn(),
    cwd: "/repo",
    exists: () => true,
  })
  assert.equal(replace.code, "BRIEF_ME_READ_REQUIRED")
})

test("apply_patch delete and move ask for confirmation and list the targets", () => {
  const events = loadedTurn([
    readCall("r1", "src/a.ts"),
    result("r1"),
    readCall("r2", "src/dir/old.ts"),
    result("r2"),
  ])
  const input = [
    "*** Begin Patch",
    "*** Update File: src/a.ts",
    "*** Move to: src/dir/b.ts",
    "*** Delete File: src/dir/old.ts",
    "*** End Patch",
  ].join("\n")
  const verdict = checkWriteGate({
    toolName: "apply_patch",
    args: { input },
    events,
    cwd: "/repo",
    exists: (file) => file !== "src/dir/b.ts",
  })
  assert.equal(verdict.allowed, true)
  assert.deepEqual([...verdict.confirmation.targets].sort(), [
    "src/a.ts",
    "src/dir/b.ts",
    "src/dir/old.ts",
  ])
})

test("missingOutputSections accepts a complete analysis answer and reports missing entries", () => {
  const answer = [
    "## 结论与证据",
    "已证实：a 文件第 1 行是这样。",
    "## 影响面",
    "只影响 a。",
    "## 待你拍板",
    "无。",
    "## 不推荐",
    "不推荐重写，因为代价大。",
    "未修改任何文件。",
  ].join("\n")
  assert.deepEqual(missingOutputSections("analysis", answer), [])

  const withoutNoChange = answer.replace("未修改任何文件。", "")
  assert.deepEqual(missingOutputSections("analysis", withoutNoChange), ["「未修改任何文件」"])
  assert.deepEqual(missingOutputSections("analysis", withoutNoChange, { mutated: true }), [])

  assert.deepEqual(missingOutputSections("analysis", "结论与证据：已证实。"), [
    "影响面",
    "待你拍板",
    "不推荐的方案及原因",
    "「未修改任何文件」",
  ])
})

test("missingOutputSections checks the change-guard delivery headings", () => {
  const answer = [
    "## 结论与证据",
    "...",
    "## 改动内容与影响面",
    "...",
    "## 没做什么",
    "不改别的页面。",
    "## 需要你验证什么",
    "刷新页面看看。",
    "## 验证到什么程度、没跑什么",
    "跑了单测，没跑浏览器。",
  ].join("\n")
  assert.deepEqual(missingOutputSections("change", answer), [])
  assert.deepEqual(missingOutputSections("change", "结论与证据：改了。"), [
    "改动内容与影响面",
    "没做什么",
    "需要你验证什么",
    "验证到什么程度、没跑什么",
  ])
  assert.deepEqual(missingOutputSections(undefined, "随便说一句"), [])
})
