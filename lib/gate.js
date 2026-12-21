import path from "node:path"

export const CHANGE_GUARD_SKILL = "change-guard"
export const BRIEF_TOOL = "brief_me"
export const WRITE_TOOLS = new Set(["write", "edit", "apply_patch"])

function asObject(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value
  if (typeof value !== "string") return undefined
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

/**
 * Validate the model-supplied arguments of brief_me.
 * Invalid input must never widen the gate's allowed file set.
 */
export function normalizeBriefArgs(value) {
  const args = asObject(value)
  if (!args) return { ok: false, reason: "brief_me 参数必须是对象。" }

  const summary = nonEmptyString(args.summary)
  if (!summary) {
    return { ok: false, reason: "brief_me 的 summary 必须是非空字符串（一句话复述方向）。" }
  }

  const notDoing = nonEmptyString(args.notDoing)
  if (!notDoing) {
    return { ok: false, reason: "brief_me 的 notDoing 必须是非空字符串（本次不做什么）。" }
  }

  if (!Array.isArray(args.files) || args.files.length === 0) {
    return { ok: false, reason: "brief_me 的 files 必须是非空的文件路径数组。" }
  }
  const files = []
  for (const raw of args.files) {
    const file = nonEmptyString(raw)
    if (!file) return { ok: false, reason: "brief_me 的 files 只能包含非空字符串。" }
    files.push(file)
  }

  const hosts = []
  if (args.hosts !== undefined) {
    if (!Array.isArray(args.hosts)) {
      return { ok: false, reason: "brief_me 的 hosts 必须是字符串数组（可省略）。" }
    }
    for (const raw of args.hosts) {
      const host = nonEmptyString(raw)
      if (!host) return { ok: false, reason: "brief_me 的 hosts 只能包含非空字符串。" }
      hosts.push(host)
    }
  }

  return { ok: true, value: { summary, files, notDoing, hosts } }
}

/** Read every file path named by an apply_patch payload. */
export function extractPatchFiles(input) {
  if (typeof input !== "string") return []
  const files = []
  for (const rawLine of input.split(/\r?\n/)) {
    const line = rawLine
    const fileMatch = /^\*\*\* (?:Add|Update|Delete) File: (.*)$/.exec(line)
    if (fileMatch) {
      const file = fileMatch[1].trim()
      if (file) files.push(file)
    }
    const moveMatch = /^\*\*\* Move to: (.*)$/.exec(line)
    if (moveMatch) {
      const file = moveMatch[1].trim()
      if (file) files.push(file)
    }
  }
  return [...new Set(files)]
}

/** The files a mutating tool call intends to touch. Empty means "could not tell". */
export function extractTargetFiles(toolName, args) {
  const parsed = asObject(args)
  if (!parsed) return []
  if (toolName === "write" || toolName === "edit") {
    const file = nonEmptyString(parsed.file_path)
    return file ? [file] : []
  }
  if (toolName === "apply_patch") return extractPatchFiles(parsed.input)
  return []
}

function isDirectoryScope(raw) {
  return raw.endsWith("/") || raw.endsWith("\\")
}

/** Whether a brief_me file entry covers a tool target for the given working directory. */
export function coversPath(declared, target, cwd) {
  const raw = typeof declared === "string" ? declared.trim() : ""
  if (!raw) return false
  const directory = isDirectoryScope(raw)
  const absDeclared = path.resolve(cwd, raw)
  const absTarget = path.resolve(cwd, target)
  const comparable = (value) => (process.platform === "win32" ? value.toLowerCase() : value)
  if (directory) {
    return (
      comparable(absTarget) === comparable(absDeclared) ||
      comparable(absTarget).startsWith(comparable(absDeclared) + path.sep)
    )
  }
  return comparable(absTarget) === comparable(absDeclared)
}

/**
 * Fold only the current turn's events into the facts the gate needs.
 * A new turn starts with an empty skill set and no recorded scope.
 */
export function summarizeTurn(events) {
  const list = Array.isArray(events) ? events : []
  let start = -1
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.type === "turn/start") {
      start = i
      break
    }
  }
  const turnEvents = start === -1 ? [] : list.slice(start)
  const pendingSkills = new Map()
  const pendingBriefs = new Map()
  const loadedSkills = new Set()
  const briefs = []

  for (const event of turnEvents) {
    if (event?.type === "tool/call") {
      const data = event.data ?? {}
      if (data.name === "skill") {
        const args = asObject(data.arguments)
        const skillName = nonEmptyString(args?.name)
        if (skillName && data.callId) pendingSkills.set(data.callId, skillName)
      } else if (data.name === BRIEF_TOOL && data.callId) {
        const parsed = normalizeBriefArgs(data.arguments)
        if (parsed.ok) pendingBriefs.set(data.callId, parsed.value)
      }
      continue
    }

    if (event?.type === "tool/result") {
      const data = event.data ?? {}
      const message = data.message ?? {}
      const callId = message.toolCallId
      const failed = message.isError === true || data.error !== undefined
      if (pendingSkills.has(callId)) {
        const skillName = pendingSkills.get(callId)
        pendingSkills.delete(callId)
        if (!failed) loadedSkills.add(skillName)
      }
      if (pendingBriefs.has(callId)) {
        const brief = pendingBriefs.get(callId)
        pendingBriefs.delete(callId)
        if (!failed) briefs.push(brief)
      }
    }
  }

  return { loadedSkills, briefs }
}

const denial = (code, reason) => ({ allowed: false, code, reason })

/**
 * Decide whether a write/edit/apply_patch call may run.
 * The check fails closed when the turn has no successful change-guard load,
 * no brief_me scope, or a target outside the declared files.
 */
export function checkWriteGate({ toolName, args, events, cwd }) {
  if (!WRITE_TOOLS.has(toolName)) return { allowed: true }

  const { loadedSkills, briefs } = summarizeTurn(events)
  if (!loadedSkills.has(CHANGE_GUARD_SKILL)) {
    return denial(
      "BRIEF_ME_CHANGE_GUARD_REQUIRED",
      `Brief Me 门禁：本 turn 还没成功加载 change-guard。先调用 skill({ name: "change-guard" })，` +
        `然后用 brief_me 声明改动范围，再调用 ${toolName}。如果这是只读分析，不要改文件。`,
    )
  }
  if (briefs.length === 0) {
    return denial(
      "BRIEF_ME_SCOPE_REQUIRED",
      `Brief Me 门禁：本 turn 还没有成功的 brief_me 范围声明。先调用 ` +
        `brief_me({ summary, files, notDoing, hosts? })；files 填允许改的精确路径，目录以 / 结尾。` +
        `之后再调用 ${toolName}。`,
    )
  }

  const targets = extractTargetFiles(toolName, args)
  if (targets.length === 0) {
    return denial(
      "BRIEF_ME_UNKNOWN_TARGET",
      `Brief Me 门禁：无法从 ${toolName} 的入参确定目标文件。apply_patch 需要含 ` +
        `"*** Add File: …" / "*** Update File: …" / "*** Delete File: …" 行；请改用 write/edit 或修正 patch。`,
    )
  }

  const declared = briefs.flatMap((brief) => brief.files)
  const uncovered = targets.filter((target) => !declared.some((entry) => coversPath(entry, target, cwd)))
  if (uncovered.length > 0) {
    return denial(
      "BRIEF_ME_OUT_OF_SCOPE",
      `Brief Me 门禁：${toolName} 的目标文件不在本 turn 的 brief_me 范围里：${uncovered.join("、")}。` +
        `已声明：${declared.join("、") || "（空）"}。请先再调用 brief_me 把目标加入 files，或改回已声明的文件。`,
    )
  }

  return { allowed: true }
}
