import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { apply } from "../index.js"

function createFakeContext() {
  const state = { skills: [], tools: [], guards: [], listeners: [] }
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
        guard(guard) {
          state.guards.push(guard)
          return () => {}
        },
      },
      on(event) {
        state.listeners.push(event)
        return () => {}
      },
    },
  }
}

test("apply registers only the two bundled guard skills", () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)

  const names = state.skills.map((skill) => skill.name).sort()
  assert.deepEqual(names, ["analysis-guard", "change-guard"])
  for (const skill of state.skills) {
    assert.ok(skill.content.length > 0)
    assert.ok(skill.description.length > 0)
    assert.deepEqual(skill.invocation, { modelInvocable: true, userInvocable: true })
    assert.equal(skill.resourceBase.kind, "directory")
    assert.doesNotMatch(skill.content, /Brief Me 门禁|brief_me/)
  }
  assert.deepEqual(state.tools, [])
  assert.deepEqual(state.guards, [])
  assert.deepEqual(state.listeners, [])
})

test("skill descriptions cover when to load each guard", () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const byName = Object.fromEntries(state.skills.map((skill) => [skill.name, skill]))
  assert.match(
    byName["analysis-guard"].description,
    /deliverable is an answer rather than a file change/,
  )
  assert.match(byName["analysis-guard"].description, /Do not load when you are about to modify files/)
  assert.match(byName["change-guard"].description, /about to create, edit, delete, or rename files/)
  assert.match(byName["change-guard"].description, /Do not load when the task only needs an answer/)
})

test("package manifest is a complete bundle and its locale metadata parses", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(pkg.name, "dsh-brief-me")
  assert.equal(pkg.dsh.bundle.patch, "./cordis.patch.yml")
  assert.ok(pkg.files.includes("skills"))
  assert.ok(!pkg.files.includes("lib"))
  for (const locale of ["en", "zh"]) {
    const text = readFileSync(new URL(`../locale/${locale}.json`, import.meta.url), "utf8")
    assert.equal(JSON.parse(text).meta.title, "Brief Me")
  }
})
