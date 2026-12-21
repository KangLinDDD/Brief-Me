import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { apply } from "../index.js"

function createFakeContext() {
  const state = { skills: [], tools: [], listeners: {} }
  return {
    state,
    ctx: {
      skills: {
        register(skill) {
          state.skills.push(skill)
          return () => {}
        },
      },
      tools: {
        register(tool) {
          state.tools.push(tool)
          return () => {}
        },
      },
      on(event, listener) {
        state.listeners[event] = listener
        return () => {}
      },
      get() {
        return undefined
      },
    },
  }
}

const readableSession = (events, cwd = "/repo") => ({
  header: { cwd },
  async readEvents() {
    return events
  },
})

const allow = async () => ({ kind: "allow" })

test("apply registers both bundled skills, brief_me and the pre-execute gate", () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)

  const names = state.skills.map((skill) => skill.name).sort()
  assert.deepEqual(names, ["analysis-guard", "change-guard"])
  for (const skill of state.skills) {
    assert.ok(skill.content.length > 0)
    assert.ok(skill.description.length > 0)
    assert.deepEqual(skill.invocation, { modelInvocable: true, userInvocable: true })
    assert.equal(skill.resourceBase.kind, "directory")
  }
  const changeGuard = state.skills.find((skill) => skill.name === "change-guard")
  assert.match(changeGuard.content, /Brief Me 门禁/)
  const analysisGuard = state.skills.find((skill) => skill.name === "analysis-guard")
  assert.doesNotMatch(analysisGuard.content, /Brief Me 门禁/)

  assert.equal(state.tools.length, 1)
  assert.equal(state.tools[0].name, "brief_me")
  assert.equal(typeof state.listeners["tools/pre-execute"], "function")
})

test("brief_me accepts valid input and rejects invalid input", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const tool = state.tools[0]

  const value = await tool.execute({
    summary: "改一处文案",
    files: ["src/a.ts"],
    notDoing: "不改接口",
  })
  assert.deepEqual(value.hosts, [])
  assert.equal(value.files[0], "src/a.ts")
  assert.match(tool.output.render({}, value)[0].text, /src\/a\.ts/)
  await assert.rejects(() => tool.execute({ summary: "x", files: [], notDoing: "y" }), /files/)
})

test("pre-execute gate denies an unloaded write and allows a fully declared one", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const listener = state.listeners["tools/pre-execute"]
  const write = {
    name: "write",
    arguments: { file_path: "src/a.ts" },
    agent: { session: readableSession([]) },
    signal: new AbortController().signal,
  }

  const denied = await listener(write, allow)
  assert.equal(denied.kind, "deny")
  assert.equal(denied.info.code, "BRIEF_ME_CHANGE_GUARD_REQUIRED")

  write.agent.session = readableSession([
    { type: "turn/start", data: { turn: 1 } },
    { type: "tool/call", data: { name: "skill", callId: "s1", arguments: '{"name":"change-guard"}' } },
    { type: "tool/result", data: { message: { toolCallId: "s1", isError: false } } },
    {
      type: "tool/call",
      data: {
        name: "brief_me",
        callId: "b1",
        arguments: JSON.stringify({ summary: "改一处", files: ["src/a.ts"], notDoing: "不改接口" }),
      },
    },
    { type: "tool/result", data: { message: { toolCallId: "b1", isError: false } } },
  ])
  const allowed = await listener(write, allow)
  assert.deepEqual(allowed, { kind: "allow" })
})

test("pre-execute gate passes non-write tools through without reading the session", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const listener = state.listeners["tools/pre-execute"]
  const cleared = await listener({ name: "read", arguments: {} }, allow)
  assert.deepEqual(cleared, { kind: "allow" })
})

test("pre-execute gate fails closed when the session cannot be read", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const listener = state.listeners["tools/pre-execute"]
  const denied = await listener(
    {
      name: "write",
      arguments: { file_path: "src/a.ts" },
      agent: {
        session: {
          header: { cwd: "/repo" },
          async readEvents() {
            throw new Error("disk gone")
          },
        },
      },
    },
    allow,
  )
  assert.equal(denied.kind, "deny")
  assert.equal(denied.info.code, "BRIEF_ME_SESSION_READ_FAILED")
})

test("package manifest is a complete bundle and its locale metadata parses", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(pkg.name, "dsh-brief-me")
  assert.equal(pkg.dsh.bundle.patch, "./cordis.patch.yml")
  assert.ok(pkg.files.includes("skills"))
  for (const locale of ["en", "zh"]) {
    const text = readFileSync(new URL(`../locale/${locale}.json`, import.meta.url), "utf8")
    assert.equal(JSON.parse(text).meta.title, "Brief Me")
  }
})
