import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  BRIEF_TOOL,
  CHANGE_GUARD_SKILL,
  WRITE_TOOLS,
  checkWriteGate,
  normalizeBriefArgs,
} from "./lib/gate.js"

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

    const verdict = checkWriteGate({
      toolName: exec.name,
      args: exec.arguments,
      events,
      cwd: cwdOf(ctx, session),
    })
    if (!verdict.allowed) return deny(verdict.code, verdict.reason)
    return next()
  })
}
