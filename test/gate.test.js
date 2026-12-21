import { test } from "node:test"
import assert from "node:assert/strict"
import {
  checkWriteGate,
  coversPath,
  extractPatchFiles,
  extractTargetFiles,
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

test("gate allows a declared exact file and a declared directory", () => {
  const events = loadedTurn()
  for (const file of ["src/a.ts", "src/dir/a.ts"]) {
    const result = checkWriteGate({ toolName: "edit", args: { file_path: file }, events, cwd: "/repo" })
    assert.equal(result.allowed, true, file)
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
