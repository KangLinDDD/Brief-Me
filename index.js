import { randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  BRIEF_TOOL,
  WRITE_TOOLS,
  checkWriteGate,
  missingOutputSections,
  normalizeBriefArgs,
  summarizeTurn,
} from "./lib/gate.js"
import {
  buildReviewPrompt,
  parseReviewVerdict,
  REVIEW_LIMITS,
  REVIEW_SYSTEM_PROMPT,
  verifyLocalCitations,
} from "./lib/review.js"

export const name = "brief-me"
export const inject = ["skills", "tools"]

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const SKILL_NAMES = ["analysis-guard", "change-guard"]

const BRIEF_TOOL_DESCRIPTION =
  "Use before modifying files: record the current turn's change scope for the Brief Me gate. " +
  "Load the change-guard skill first, then call brief_me with a one-sentence direction (summary), " +
  "the exact files you may modify (files), and what you will not do (notDoing); list affected " +
  "shared hosts in hosts when relevant. write/edit/apply_patch are denied until a scope is recorded, " +
  "and targets outside the declared files are denied; call brief_me again to widen the scope. " +
  "Do not call it for read-only analysis."

const BRIEF_TOOL_PARAMETERS = {
  type: "object",
  properties: {
    summary: {
      type: "string",
      description: "一句话复述改动方向（加还是减、做什么）。",
    },
    files: {
      type: "array",
      items: { type: "string" },
      description:
        "本 turn 允许修改的精确文件路径（相对工作目录或绝对路径）。整目录用 / 结尾。" +
        "write/edit/apply_patch 只能落在这些路径内。",
    },
    notDoing: {
      type: "string",
      description: "本次明确不做什么，避免范围外顺手改。",
    },
    hosts: {
      type: "array",
      items: { type: "string" },
      description: "改共用代码时受影响的入口或宿主（例如页面名）；没有可省略。",
    },
  },
  required: ["summary", "files", "notDoing"],
  additionalProperties: false,
}

const BRIEF_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: { type: "string" },
    files: { type: "array", items: { type: "string" } },
    notDoing: { type: "string" },
    hosts: { type: "array", items: { type: "string" } },
  },
  required: ["summary", "files", "notDoing", "hosts"],
}

function skillDescription(frontmatter) {
  const line = frontmatter.split(/\r?\n/).find((entry) => entry.startsWith("description:"))
  if (!line) return undefined
  let description = line.slice("description:".length).trim()
  if (description.startsWith("\"")) {
    try {
      description = JSON.parse(description)
    } catch {
      // Keep the raw text; the registry only requires a non-empty description.
    }
  } else if (description.startsWith("'") && description.endsWith("'")) {
    description = description.slice(1, -1).replace(/''/g, "'")
  }
  return description
}

function readBundledSkill(skillName) {
  const file = path.join(ROOT, "skills", skillName, "SKILL.md")
  const raw = readFileSync(file, "utf8")
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw)
  if (!frontmatter) throw new Error(`Brief Me: ${file} has no frontmatter`)
  const description = skillDescription(frontmatter[1])
  if (!description) throw new Error(`Brief Me: ${file} has no description`)
  return {
    name: skillName,
    description,
    content: raw.slice(frontmatter[0].length).trim(),
    file,
    directory: path.dirname(file),
  }
}

function cwdOf(ctx, session) {
  try {
    const workingDirectory = typeof ctx.get === "function" ? ctx.get("workingDirectory") : undefined
    const current = workingDirectory?.get?.(session)
    if (typeof current === "string" && current) return current
  } catch {
    // Fall back to the session's recorded directory.
  }
  return session?.header?.cwd || process.cwd()
}

function deny(code, reason) {
  return { kind: "deny", reason, info: { name: "BriefMeGateError", code } }
}

const REVIEW_REWORK_LABEL = "重新拦截并返工"
const REVIEW_ALLOW_LABEL = "放行"
const REVIEW_EXPAND_LABEL = "继续核验"
const REVIEW_SKIP_OVERFLOW_LABEL = "不继续，放行"
const MAX_REVIEW_ROUNDS = 2

function steerBriefMe(agent, text) {
  agent.steer({
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "brief-me" },
  })
}

function reviewRouteOf(ctx, agent) {
  try {
    const current = agent?.model?.current?.()
    if (current?.provider && current?.model) return current
  } catch {
    // Fall through to the other route sources.
  }
  try {
    const config = agent?.session?.requestHeader?.()?.config
    if (config?.provider && config?.model) {
      return { provider: config.provider, model: config.model }
    }
  } catch {
    // Fall through to the default selection.
  }
  try {
    const selection = ctx.get?.("agentDefaultModel")?.currentSelection?.()
    if (selection?.provider && selection?.model) return selection
  } catch {
    // No route is available.
  }
  return undefined
}

function reviewSteerText(issues) {
  return [
    "Brief Me 独立复审未通过，用户选择重新拦截并要求返工。复审意见：",
    ...issues.map((issue, index) => `${index + 1}. ${issue}`),
    "请针对这些问题补齐证据或修正结论，然后重新给出最终回答。这是自动复审反馈，不是用户的新需求。",
  ].join("\n")
}

async function reviewWithModel(ctx, agent, state, excerpts, signal) {
  const llm = ctx.get?.("llm")
  if (!llm || typeof llm.stream !== "function") return undefined
  const route = reviewRouteOf(ctx, agent)
  if (!route) return undefined

  const prompt = buildReviewPrompt({
    mode: state.mode,
    userText: state.lastUserText,
    briefs: state.briefs,
    readFiles: [...state.readFiles],
    mutatedFiles: [...state.mutatedFiles],
    answer: state.lastAssistantText,
    excerpts,
  })

  let raw = ""
  let finished = false
  try {
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      system: REVIEW_SYSTEM_PROMPT,
      messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
      temperature: 0,
      maxTokens: 700,
      sessionId: agent.session?.id,
      purpose: "brief-me-review",
      signal,
    })
    for await (const chunk of stream) {
      if (signal?.aborted) return undefined
      if (chunk?.type === "text-delta" && typeof chunk.text === "string") raw += chunk.text
      if (chunk?.type === "finish") {
        if (chunk.reason?.kind !== "stop") return undefined
        finished = true
      }
    }
  } catch {
    return undefined
  }
  if (!finished) return undefined
  return parseReviewVerdict(raw)
}

async function askUserToRework(ctx, agent, issues, signal) {
  const userQuestions = ctx.get?.("userQuestions")
  if (!userQuestions || typeof userQuestions.ask !== "function") return false
  try {
    const answer = await userQuestions.ask({
      agent,
      signal,
      questions: [
        {
          id: "brief-me-review",
          header: "Brief Me 复审未通过",
          question: "独立复审发现了下面这些问题。要重新拦截，让模型按复审意见返工吗？",
          detail: issues.map((issue, index) => `${index + 1}. ${issue}`).join("\n"),
          options: [
            {
              label: REVIEW_REWORK_LABEL,
              description: "把复审意见发回模型，让它修正后再结束。",
            },
            {
              label: REVIEW_ALLOW_LABEL,
              description: "保持当前回答，直接结束这一轮。",
            },
          ],
        },
      ],
    })
    const item =
      answer?.answers?.find?.((entry) => entry?.id === "brief-me-review") ?? answer?.answers?.[0]
    if (item?.selected?.includes?.(REVIEW_REWORK_LABEL)) return true
    if (typeof item?.custom === "string" && item.custom.trim()) return true
    return false
  } catch {
    return false
  }
}

async function askUserToExpandCitations(ctx, agent, count, signal) {
  const userQuestions = ctx.get?.("userQuestions")
  if (!userQuestions || typeof userQuestions.ask !== "function") return false
  try {
    const answer = await userQuestions.ask({
      agent,
      signal,
      questions: [
        {
          id: "brief-me-citation-overflow",
          header: "Brief Me 引用超出核验上限",
          question:
            `本轮还有 ${count} 处本地引用超出核验上限（默认最多 ${REVIEW_LIMITS.maxRefs} 处 / ` +
            `${REVIEW_LIMITS.maxExcerptChars} 字符）。要继续核验吗？`,
          detail:
            "继续核验只放宽本轮引用核验的上限，会把其余引用也纳入核验并继续语义复审；" +
            "不继续则跳过本轮语义复审，直接放行。",
          options: [
            {
              label: REVIEW_EXPAND_LABEL,
              description: "只本轮放宽上限，核对其余引用后继续语义复审；会多消耗 token。",
            },
            {
              label: REVIEW_SKIP_OVERFLOW_LABEL,
              description: "不再核验，跳过本轮语义复审，直接结束这一轮。",
            },
          ],
        },
      ],
    })
    const item =
      answer?.answers?.find?.((entry) => entry?.id === "brief-me-citation-overflow") ??
      answer?.answers?.[0]
    return item?.selected?.includes?.(REVIEW_EXPAND_LABEL) === true
  } catch {
    return false
  }
}

export function apply(ctx) {
  for (const skillName of SKILL_NAMES) {
    const skill = readBundledSkill(skillName)
    ctx.skills.register({
      name: skill.name,
      description: skill.description,
      content: skill.content,
      source: "runtime",
      path: skill.file,
      resourceBase: { kind: "directory", path: skill.directory },
      invocation: { modelInvocable: true, userInvocable: true },
    })
  }

  ctx.tools.register({
    name: BRIEF_TOOL,
    description: BRIEF_TOOL_DESCRIPTION,
    parameters: BRIEF_TOOL_PARAMETERS,
    host: "independent",
    output: {
      schema: BRIEF_OUTPUT_SCHEMA,
      render(_args, value) {
        const lines = [
          `本 turn 的改动范围已记录：${value.summary}`,
          `可改文件：${value.files.join("、")}`,
        ]
        if (value.hosts.length > 0) lines.push(`影响入口：${value.hosts.join("、")}`)
        lines.push(`不做：${value.notDoing}`)
        return [{ type: "text", text: lines.join("\n") }]
      },
    },
    async execute(args) {
      const normalized = normalizeBriefArgs(args)
      if (!normalized.ok) throw new Error(normalized.reason)
      return normalized.value
    },
    presentCall(args) {
      const normalized = normalizeBriefArgs(args)
      if (!normalized.ok) return undefined
      return { card: "generic", title: `Brief Me: ${normalized.value.summary}` }
    },
  })

  const verifiedWrites = new WeakSet()

  ctx.on("tools/pre-execute", async (exec, next) => {
    if (!WRITE_TOOLS.has(exec.name)) return next()

    const session = exec.agent?.session
    if (!session) {
      return deny("BRIEF_ME_NO_SESSION", "Brief Me 门禁：当前写文件调用没有关联的会话，无法核对范围，已拒绝。")
    }

    let events
    try {
      events = await session.readEvents()
    } catch (error) {
      return deny(
        "BRIEF_ME_SESSION_READ_FAILED",
        `Brief Me 门禁：读取会话记录失败，已拒绝 ${exec.name} 以免绕过。${String(error)}`,
      )
    }
    if (exec.signal?.aborted) return { kind: "cancel" }

    const cwd = cwdOf(ctx, session)
    const verdict = checkWriteGate({
      toolName: exec.name,
      args: exec.arguments,
      events,
      cwd,
      exists: (target) => existsSync(path.resolve(cwd, target)),
    })
    if (!verdict.allowed) return deny(verdict.code, verdict.reason)
    verifiedWrites.add(exec)
    if (verdict.confirmation) {
      const downstream = await next()
      if (downstream.kind !== "allow") return downstream
      if (exec.signal?.aborted) return { kind: "cancel" }
      return {
        kind: "ask",
        reason: verdict.confirmation.reason,
        displayReason: verdict.confirmation.displayReason,
      }
    }
    return next()
  })

  ctx.tools.guard((exec) => {
    if (!WRITE_TOOLS.has(exec.name) || verifiedWrites.has(exec)) return undefined
    return {
      reason: "Brief Me 门禁：这次写文件调用没有经过 Brief Me 的前置核验，已拒绝以免绕过。",
      info: { name: "BriefMeGateError", code: "BRIEF_ME_NOT_VERIFIED" },
    }
  })

  const nudgedTurns = new WeakMap()
  const reviewStates = new WeakMap()

  ctx.on("agent/turn-stopping", async ({ agent, turn, signal }) => {
    if (signal?.aborted) return
    const session = agent?.session
    if (!session) return

    let events
    try {
      events = await session.readEvents()
    } catch {
      return
    }
    const state = summarizeTurn(events)
    if (!state.mode || !state.lastAssistantText) return

    const missing = missingOutputSections(state.mode, state.lastAssistantText, {
      mutated: state.mutationCount > 0,
    })
    if (missing.length > 0) {
      if (nudgedTurns.get(session) === turn) return
      nudgedTurns.set(session, turn)
      try {
        steerBriefMe(
          agent,
          `Brief Me 输出检查：本次最终回答缺少这些必需内容：${missing.join("、")}。` +
            `请按刚加载的 guard skill 的输出格式补齐，然后重新给出最终回答。` +
            `这是自动检查的纠偏提醒，不是用户的新需求。`,
        )
      } catch {
        // A failed steering attempt must not break the turn.
      }
      return
    }

    const userQuestions = ctx.get?.("userQuestions")
    if (!userQuestions || typeof userQuestions.ask !== "function") return

    let review = reviewStates.get(session)
    if (!review || review.turn !== turn) {
      review = { turn, rounds: 0, done: false, overflowAsked: false, expanded: false }
      reviewStates.set(session, review)
    }
    if (review.done) return
    if (review.rounds >= MAX_REVIEW_ROUNDS) return

    const cwd = cwdOf(ctx, session)
    let citations = verifyLocalCitations(
      state.lastAssistantText,
      cwd,
      review.expanded ? { maxRefs: Infinity, maxExcerptChars: Infinity } : undefined,
    )
    if (citations.problems.length === 0 && citations.overflow > 0) {
      if (review.expanded || review.overflowAsked) {
        review.done = true
        return
      }
      review.overflowAsked = true
      const expand = await askUserToExpandCitations(ctx, agent, citations.overflow, signal)
      if (signal?.aborted) return
      if (!expand) {
        review.done = true
        return
      }
      review.expanded = true
      citations = verifyLocalCitations(state.lastAssistantText, cwd, {
        maxRefs: Infinity,
        maxExcerptChars: Infinity,
      })
    }
    let verdict
    if (citations.problems.length > 0) {
      verdict = { verdict: "fail", issues: citations.problems.slice(0, 3) }
    } else {
      review.rounds += 1
      try {
        verdict = await reviewWithModel(ctx, agent, state, citations.excerpts, signal)
      } catch {
        verdict = undefined
      }
    }
    if (signal?.aborted) return
    if (!verdict || verdict.verdict !== "fail") {
      review.done = true
      return
    }

    const rework = await askUserToRework(ctx, agent, verdict.issues, signal)
    if (signal?.aborted) return
    if (!rework) {
      review.done = true
      return
    }

    try {
      steerBriefMe(agent, reviewSteerText(verdict.issues))
    } catch {
      // A failed steering attempt must not break the turn.
    }
  })
}
