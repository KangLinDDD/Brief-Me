import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { apply } from "../index.js"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))

function createFakeContext() {
  const state = { skills: [], tools: [], guards: [], listeners: {}, services: {} }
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
      on(event, listener) {
        state.listeners[event] = listener
        return () => {}
      },
      get(name) {
        return state.services[name]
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
  assert.match(analysisGuard.content, /Brief Me 门禁/)

  assert.equal(state.tools.length, 1)
  assert.equal(state.tools[0].name, "brief_me")
  assert.equal(state.guards.length, 1)
  assert.equal(typeof state.listeners["tools/pre-execute"], "function")
  assert.equal(typeof state.listeners["agent/turn-stopping"], "function")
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
  assert.equal(state.guards[0](write), undefined)
})

test("monotonic guard rejects a write that never went through pre-execute", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const guard = state.guards[0]
  const denied = guard({ name: "write", arguments: { file_path: "src/a.ts" } })
  assert.equal(denied.info.code, "BRIEF_ME_NOT_VERIFIED")
  assert.equal(guard({ name: "read", arguments: {} }), undefined)
})

test("pre-execute gate requires a prior successful read for an existing file", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const listener = state.listeners["tools/pre-execute"]
  const file = fileURLToPath(new URL("../package.json", import.meta.url))
  const base = [
    { type: "turn/start", data: { turn: 1 } },
    { type: "tool/call", data: { name: "skill", callId: "s1", arguments: '{"name":"change-guard"}' } },
    { type: "tool/result", data: { message: { toolCallId: "s1" } } },
    {
      type: "tool/call",
      data: {
        name: "brief_me",
        callId: "b1",
        arguments: JSON.stringify({ summary: "改一处", files: [file], notDoing: "不改接口" }),
      },
    },
    { type: "tool/result", data: { message: { toolCallId: "b1" } } },
  ]
  const exec = {
    name: "edit",
    arguments: { file_path: file },
    agent: { session: readableSession(base) },
    signal: new AbortController().signal,
  }
  const denied = await listener(exec, allow)
  assert.equal(denied.kind, "deny")
  assert.equal(denied.info.code, "BRIEF_ME_READ_REQUIRED")

  exec.agent.session = readableSession([
    ...base,
    { type: "tool/call", data: { name: "read", callId: "r1", arguments: JSON.stringify({ file_path: file }) } },
    { type: "tool/result", data: { message: { toolCallId: "r1" } } },
  ])
  assert.deepEqual(await listener(exec, allow), { kind: "allow" })
})

test("pre-execute gate turns a deletion patch into an approval ask", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const listener = state.listeners["tools/pre-execute"]
  const file = fileURLToPath(new URL("../package.json", import.meta.url))
  const events = [
    { type: "turn/start", data: { turn: 1 } },
    { type: "tool/call", data: { name: "skill", callId: "s1", arguments: '{"name":"change-guard"}' } },
    { type: "tool/result", data: { message: { toolCallId: "s1" } } },
    {
      type: "tool/call",
      data: {
        name: "brief_me",
        callId: "b1",
        arguments: JSON.stringify({ summary: "删一个临时文件", files: [file], notDoing: "不改别的" }),
      },
    },
    { type: "tool/result", data: { message: { toolCallId: "b1" } } },
    { type: "tool/call", data: { name: "read", callId: "r1", arguments: JSON.stringify({ file_path: file }) } },
    { type: "tool/result", data: { message: { toolCallId: "r1" } } },
  ]
  const exec = {
    name: "apply_patch",
    arguments: { input: `*** Begin Patch\n*** Delete File: ${file}\n*** End Patch` },
    agent: { session: readableSession(events) },
    signal: new AbortController().signal,
  }
  const decision = await listener(exec, allow)
  assert.equal(decision.kind, "ask")
  assert.match(decision.reason, /删除或移动/)
  assert.equal(state.guards[0](exec), undefined)
})

const assistantMessage = (text) => ({
  type: "assistant/message",
  data: { message: { content: [{ type: "text", text }] } },
})

const ANALYSIS_ANSWER = [
  "## 结论与证据",
  "已证实：a 文件第 1 行如此。",
  "## 影响面",
  "只影响 a。",
  "## 待你拍板",
  "无。",
  "## 不推荐",
  "不推荐重写，因为代价大。",
  "未修改任何文件。",
].join("\n")

test("turn-stopping nudges a missing analysis answer once per turn", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const stopping = state.listeners["agent/turn-stopping"]
  const signal = new AbortController().signal
  const firstTurn = [
    { type: "turn/start", data: { turn: 1 } },
    { type: "tool/call", data: { name: "skill", callId: "s1", arguments: '{"name":"analysis-guard"}' } },
    { type: "tool/result", data: { message: { toolCallId: "s1" } } },
    assistantMessage("很短的结论"),
  ]
  let current = firstTurn
  const session = {
    header: { cwd: "/repo" },
    async readEvents() {
      return current
    },
  }
  const steered = []
  const agent = { session, steer(message) { steered.push(message) } }

  await stopping({ agent, turn: 1, signal })
  assert.equal(steered.length, 1)
  assert.equal(steered[0].role, "user")
  assert.equal(steered[0].source.kind, "brief-me")
  assert.match(steered[0].content[0].text, /影响面/)
  assert.match(steered[0].content[0].text, /待你拍板/)

  await stopping({ agent, turn: 1, signal })
  assert.equal(steered.length, 1)

  current = [
    { type: "turn/start", data: { turn: 2 } },
    { type: "tool/call", data: { name: "skill", callId: "s2", arguments: '{"name":"analysis-guard"}' } },
    { type: "tool/result", data: { message: { toolCallId: "s2" } } },
    assistantMessage("还是很短"),
  ]
  await stopping({ agent, turn: 2, signal })
  assert.equal(steered.length, 2)
})

test("turn-stopping accepts a complete answer and leaves unguarded turns alone", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const stopping = state.listeners["agent/turn-stopping"]
  const signal = new AbortController().signal
  const steered = []
  const agent = (events) => ({
    session: readableSession(events),
    steer(message) { steered.push(message) },
  })

  await stopping({
    agent: agent([
      { type: "turn/start", data: { turn: 1 } },
      { type: "tool/call", data: { name: "skill", callId: "s1", arguments: '{"name":"analysis-guard"}' } },
      { type: "tool/result", data: { message: { toolCallId: "s1" } } },
      assistantMessage(ANALYSIS_ANSWER),
    ]),
    turn: 1,
    signal,
  })
  assert.equal(steered.length, 0)

  await stopping({
    agent: agent([
      { type: "turn/start", data: { turn: 1 } },
      assistantMessage("普通回答，不需要校验"),
    ]),
    turn: 1,
    signal,
  })
  assert.equal(steered.length, 0)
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

function mockReviewServices(state, replies = [], choices = []) {
  const calls = { llm: [], questions: [] }
  const pendingReplies = [...replies]
  const pendingChoices = [...choices]
  state.services.llm = {
    stream(options) {
      calls.llm.push(options)
      const reply =
        pendingReplies.length > 0 ? pendingReplies.shift() : '{"verdict":"pass","issues":[]}'
      return (async function* () {
        if (reply instanceof Error) throw reply
        if (typeof reply === "string") yield { type: "text-delta", text: reply }
        yield { type: "finish", reason: { kind: "stop" } }
      })()
    },
  }
  state.services.userQuestions = {
    async ask(request) {
      calls.questions.push(request)
      const choice = pendingChoices.length > 0 ? pendingChoices.shift() : "放行"
      return { answers: [{ id: request.questions[0].id, selected: [choice] }] }
    },
  }
  return calls
}

const reviewedEvents = (answer, mode = "analysis-guard") => [
  { type: "turn/start", data: { turn: 1 } },
  {
    type: "user/message",
    data: { content: [{ type: "text", text: "帮我核对这个文件" }], source: { kind: "user" } },
  },
  {
    type: "tool/call",
    data: { name: "skill", callId: "s1", arguments: JSON.stringify({ name: mode }) },
  },
  { type: "tool/result", data: { message: { toolCallId: "s1" } } },
  assistantMessage(answer),
]

function reviewAgent(events, steered) {
  return {
    session: readableSession(events, repoRoot),
    model: { current: () => ({ provider: "test-provider", model: "test-model" }) },
    steer(message) { steered.push(message) },
  }
}

test("structure pass triggers one independent review and a pass does not nudge", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const calls = mockReviewServices(state, ['{"verdict":"pass","issues":[]}'])
  const stopping = state.listeners["agent/turn-stopping"]
  const signal = new AbortController().signal
  const steered = []
  const packageFile = fileURLToPath(new URL("../package.json", import.meta.url))
  const answer = ANALYSIS_ANSWER.replace(
    "已证实：a 文件第 1 行如此。",
    `已证实：见 [package.json:3](${packageFile}#L3)。`,
  )
  const events = reviewedEvents(answer)
  const agent = reviewAgent(events, steered)

  await stopping({ agent, turn: 1, signal })
  assert.equal(calls.llm.length, 1)
  assert.equal(calls.llm[0].provider, "test-provider")
  assert.equal(calls.llm[0].model, "test-model")
  assert.equal(calls.llm[0].purpose, "brief-me-review")
  const prompt = calls.llm[0].messages[0].content[0].text
  assert.match(prompt, /帮我核对这个文件/)
  assert.match(prompt, /version/)
  assert.match(prompt, /最终回答/)
  assert.equal(calls.questions.length, 0)
  assert.equal(steered.length, 0)

  await stopping({ agent, turn: 1, signal })
  assert.equal(calls.llm.length, 1)
})

test("a failing review asks the user and reworks only on the rework choice", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const calls = mockReviewServices(
    state,
    ['{"verdict":"fail","issues":["根因缺少证据"]}'],
    ["重新拦截并返工"],
  )
  const stopping = state.listeners["agent/turn-stopping"]
  const signal = new AbortController().signal
  const steered = []
  const agent = reviewAgent(reviewedEvents(ANALYSIS_ANSWER), steered)

  await stopping({ agent, turn: 1, signal })
  assert.equal(calls.llm.length, 1)
  assert.equal(calls.questions.length, 1)
  const question = calls.questions[0].questions[0]
  assert.deepEqual(question.options.map((option) => option.label), ["重新拦截并返工", "放行"])
  assert.match(question.detail, /根因缺少证据/)
  assert.equal(steered.length, 1)
  assert.match(steered[0].content[0].text, /根因缺少证据/)

  const accepted = createFakeContext()
  apply(accepted.ctx)
  const acceptedCalls = mockReviewServices(
    accepted.state,
    ['{"verdict":"fail","issues":["根因缺少证据"]}'],
    ["放行"],
  )
  const acceptedSteered = []
  await accepted.state.listeners["agent/turn-stopping"]({
    agent: reviewAgent(reviewedEvents(ANALYSIS_ANSWER), acceptedSteered),
    turn: 1,
    signal,
  })
  assert.equal(acceptedCalls.questions.length, 1)
  assert.equal(acceptedSteered.length, 0)
})

test("semantic review is capped at two rounds per turn", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const calls = mockReviewServices(
    state,
    ['{"verdict":"fail","issues":["一"]}', '{"verdict":"fail","issues":["二"]}'],
    ["重新拦截并返工", "重新拦截并返工"],
  )
  const stopping = state.listeners["agent/turn-stopping"]
  const signal = new AbortController().signal
  const steered = []
  let current = reviewedEvents(ANALYSIS_ANSWER)
  const session = {
    header: { cwd: repoRoot },
    async readEvents() {
      return current
    },
  }
  const agent = {
    session,
    model: { current: () => ({ provider: "test-provider", model: "test-model" }) },
    steer(message) { steered.push(message) },
  }

  await stopping({ agent, turn: 1, signal })
  await stopping({ agent, turn: 1, signal })
  await stopping({ agent, turn: 1, signal })
  assert.equal(calls.llm.length, 2)
  assert.equal(calls.questions.length, 2)
  assert.equal(steered.length, 2)

  current = reviewedEvents(
    ANALYSIS_ANSWER.replace("已证实：a 文件第 1 行如此。", "已证实：见 `no-such-file-xyz.js:2`。"),
  )
  await stopping({ agent, turn: 1, signal })
  assert.equal(calls.questions.length, 2)
})

test("a new turn resets the semantic review budget and state", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const calls = mockReviewServices(
    state,
    [
      '{"verdict":"fail","issues":["一"]}',
      '{"verdict":"fail","issues":["二"]}',
      '{"verdict":"pass","issues":[]}',
    ],
    ["重新拦截并返工", "重新拦截并返工"],
  )
  const stopping = state.listeners["agent/turn-stopping"]
  const signal = new AbortController().signal
  const steered = []
  let current = reviewedEvents(ANALYSIS_ANSWER)
  const session = {
    header: { cwd: repoRoot },
    async readEvents() {
      return current
    },
  }
  const agent = {
    session,
    model: { current: () => ({ provider: "test-provider", model: "test-model" }) },
    steer(message) { steered.push(message) },
  }

  await stopping({ agent, turn: 1, signal })
  await stopping({ agent, turn: 1, signal })
  assert.equal(calls.llm.length, 2)

  current = reviewedEvents(ANALYSIS_ANSWER).map((event) =>
    event.type === "turn/start" ? { ...event, data: { turn: 2 } } : event,
  )
  await stopping({ agent, turn: 2, signal })
  assert.equal(calls.llm.length, 3)
})

test("local citation failures fail review without a model call", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const calls = mockReviewServices(state, [], ["放行"])
  const stopping = state.listeners["agent/turn-stopping"]
  const signal = new AbortController().signal
  const steered = []
  const answer = ANALYSIS_ANSWER.replace(
    "已证实：a 文件第 1 行如此。",
    "已证实：见 `no-such-file-xyz.js:2`。",
  )
  const agent = reviewAgent(reviewedEvents(answer), steered)

  await stopping({ agent, turn: 1, signal })
  assert.equal(calls.llm.length, 0)
  assert.equal(calls.questions.length, 1)
  assert.match(calls.questions[0].questions[0].detail, /不存在|读不到/)
  assert.equal(steered.length, 0)
})

test("local citation failures do not consume the model review budget", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const calls = mockReviewServices(state, ['{"verdict":"pass","issues":[]}'], ["重新拦截并返工"])
  const stopping = state.listeners["agent/turn-stopping"]
  const signal = new AbortController().signal
  const steered = []
  const bad = ANALYSIS_ANSWER.replace(
    "已证实：a 文件第 1 行如此。",
    "已证实：见 `no-such-file-xyz.js:2`。",
  )
  let current = reviewedEvents(bad)
  const session = {
    header: { cwd: repoRoot },
    async readEvents() {
      return current
    },
  }
  const agent = {
    session,
    model: { current: () => ({ provider: "test-provider", model: "test-model" }) },
    steer(message) { steered.push(message) },
  }

  await stopping({ agent, turn: 1, signal })
  assert.equal(calls.llm.length, 0)
  assert.equal(steered.length, 1)

  current = reviewedEvents(ANALYSIS_ANSWER)
  await stopping({ agent, turn: 1, signal })
  assert.equal(calls.llm.length, 1)
})

const overflowingCitationAnswer = () =>
  ANALYSIS_ANSWER.replace(
    "已证实：a 文件第 1 行如此。",
    `已证实：见 ${Array.from({ length: 13 }, (_, index) => `\`lib/review.js:${index + 1}\``).join("、")}。`,
  )

test("overflowing citations ask whether to keep checking and continue expands the batch", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const calls = mockReviewServices(state, ['{"verdict":"pass","issues":[]}'], ["继续核验"])
  const stopping = state.listeners["agent/turn-stopping"]
  const signal = new AbortController().signal
  const steered = []
  const agent = reviewAgent(reviewedEvents(overflowingCitationAnswer()), steered)

  await stopping({ agent, turn: 1, signal })
  assert.equal(calls.questions.length, 1)
  const question = calls.questions[0].questions[0]
  assert.equal(question.id, "brief-me-citation-overflow")
  assert.match(question.question, /还有 \d+ 处本地引用超出核验上限/)
  assert.deepEqual(question.options.map((option) => option.label), ["继续核验", "不继续，放行"])
  assert.equal(calls.llm.length, 1)
  const prompt = calls.llm[0].messages[0].content[0].text
  assert.equal((prompt.match(/### lib\/review\.js:/g) ?? []).length, 13)
  assert.equal(steered.length, 0)
})

test("declining overflowing citations skips the semantic review without steering", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  const calls = mockReviewServices(state, [], ["不继续，放行"])
  const stopping = state.listeners["agent/turn-stopping"]
  const signal = new AbortController().signal
  const steered = []
  const agent = reviewAgent(reviewedEvents(overflowingCitationAnswer()), steered)

  await stopping({ agent, turn: 1, signal })
  assert.equal(calls.questions.length, 1)
  assert.equal(calls.llm.length, 0)
  assert.equal(steered.length, 0)
})

test("review model failures and malformed verdicts default to allow", async () => {
  for (const reply of [new Error("model down"), "不是 JSON"]) {
    const { state, ctx } = createFakeContext()
    apply(ctx)
    const calls = mockReviewServices(state, [reply])
    const signal = new AbortController().signal
    const steered = []
    await state.listeners["agent/turn-stopping"]({
      agent: reviewAgent(reviewedEvents(ANALYSIS_ANSWER), steered),
      turn: 1,
      signal,
    })
    assert.equal(calls.llm.length, 1)
    assert.equal(calls.questions.length, 0)
    assert.equal(steered.length, 0)
  }
})

test("semantic review is skipped when no user-question channel is available", async () => {
  const { state, ctx } = createFakeContext()
  apply(ctx)
  let streamed = 0
  state.services.llm = {
    stream() {
      streamed += 1
      throw new Error("must not be called")
    },
  }
  await state.listeners["agent/turn-stopping"]({
    agent: reviewAgent(reviewedEvents(ANALYSIS_ANSWER), []),
    turn: 1,
    signal: new AbortController().signal,
  })
  assert.equal(streamed, 0)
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
