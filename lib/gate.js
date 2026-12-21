import path from "node:path"

export const CHANGE_GUARD_SKILL = "change-guard"
export const ANALYSIS_GUARD_SKILL = "analysis-guard"
export const BRIEF_TOOL = "brief_me"
export const WRITE_TOOLS = new Set(["write", "edit", "apply_patch"])
const GUARD_SKILLS = new Set([ANALYSIS_GUARD_SKILL, CHANGE_GUARD_SKILL])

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

/** Read every file operation named by an apply_patch payload. */
export function extractPatchOperations(input) {
  if (typeof input !== "string") return []
  const operations = []
  let current
  for (const rawLine of input.split(/\r?\n/)) {
    const fileMatch = /^\*\*\* (Add|Update|Delete) File: (.*)$/.exec(rawLine)
    if (fileMatch) {
      const file = fileMatch[2].trim()
      if (file) {
        current = { kind: fileMatch[1].toLowerCase(), file }
        operations.push(current)
      }
      continue
    }
    const moveMatch = /^\*\*\* Move to: (.*)$/.exec(rawLine)
    if (moveMatch) {
      const file = moveMatch[1].trim()
      if (!file) continue
      if (current?.kind === "update" && current.moveTo === undefined) current.moveTo = file
      else operations.push({ kind: "move", file })
    }
  }
  return operations
}

/** Read every file path named by an apply_patch payload. */
export function extractPatchFiles(input) {
  const files = []
  for (const operation of extractPatchOperations(input)) {
    files.push(operation.file)
    if (operation.moveTo) files.push(operation.moveTo)
  }
  return [...new Set(files)]
}

/** Files a patch would delete or move; those need an explicit confirmation. */
export function destructivePatchTargets(input) {
  const targets = []
  for (const operation of extractPatchOperations(input)) {
    if (operation.kind === "delete" || operation.kind === "move") targets.push(operation.file)
    if (operation.moveTo) targets.push(operation.file, operation.moveTo)
  }
  return [...new Set(targets)]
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

function messageTextOf(message) {
  if (!message || !Array.isArray(message.content)) return undefined
  const chunks = []
  for (const block of message.content) {
    if (block?.type === "text" && typeof block.text === "string") chunks.push(block.text)
  }
  const text = chunks.join("\n").trim()
  return text || undefined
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
  const pendingReads = new Map()
  const pendingMutations = new Map()
  const loadedSkills = new Set()
  const briefs = []
  const readFiles = new Set()
  const mutatedFiles = new Set()
  let mode
  let mutationCount = 0
  let lastAssistantText
  let lastUserText

  for (const event of turnEvents) {
    if (event?.type === "assistant/message") {
      const text = messageTextOf(event.data?.message)
      if (text) lastAssistantText = text
      continue
    }

    if (event?.type === "user/message") {
      if (event.data?.source?.kind === "user") {
        const text = messageTextOf(event.data)
        if (text) lastUserText = text
      }
      continue
    }

    if (event?.type === "tool/call") {
      const data = event.data ?? {}
      if (data.name === "skill") {
        const args = asObject(data.arguments)
        const skillName = nonEmptyString(args?.name)
        if (skillName && data.callId) pendingSkills.set(data.callId, skillName)
      } else if (data.name === BRIEF_TOOL && data.callId) {
        const parsed = normalizeBriefArgs(data.arguments)
        if (parsed.ok) pendingBriefs.set(data.callId, parsed.value)
      } else if (data.name === "read" && data.callId) {
        const args = asObject(data.arguments)
        const file = nonEmptyString(args?.file_path)
        if (file) pendingReads.set(data.callId, file)
      }
      if (WRITE_TOOLS.has(data.name) && data.callId) {
        pendingMutations.set(data.callId, { name: data.name, args: data.arguments })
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
        if (!failed) {
          loadedSkills.add(skillName)
          if (GUARD_SKILLS.has(skillName)) {
            mode = skillName === ANALYSIS_GUARD_SKILL ? "analysis" : "change"
          }
        }
      }
      if (pendingBriefs.has(callId)) {
        const brief = pendingBriefs.get(callId)
        pendingBriefs.delete(callId)
        if (!failed) briefs.push(brief)
      }
      if (pendingReads.has(callId)) {
        const file = pendingReads.get(callId)
        pendingReads.delete(callId)
        if (!failed) readFiles.add(file)
      }
      if (pendingMutations.has(callId)) {
        const mutation = pendingMutations.get(callId)
        pendingMutations.delete(callId)
        if (!failed) {
          mutationCount += 1
          for (const file of extractTargetFiles(mutation.name, mutation.args)) mutatedFiles.add(file)
        }
      }
    }
  }

  return {
    loadedSkills,
    briefs,
    mode,
    readFiles,
    mutatedFiles,
    mutationCount,
    lastAssistantText,
    lastUserText,
  }
}

function targetsNeedingRead(toolName, parsed, targets, exists) {
  if (toolName === "write") return targets.filter((target) => exists(target))
  if (toolName === "edit") return targets
  if (toolName !== "apply_patch" || !parsed) return []
  const required = []
  for (const operation of extractPatchOperations(parsed.input)) {
    if (operation.kind === "add") continue
    if (operation.kind === "move") {
      if (exists(operation.file)) required.push(operation.file)
      continue
    }
    required.push(operation.file)
    if (operation.moveTo && exists(operation.moveTo)) required.push(operation.moveTo)
  }
  return [...new Set(required)]
}

const denial = (code, reason) => ({ allowed: false, code, reason })

/**
 * Decide whether a write/edit/apply_patch call may run.
 * The check fails closed when the turn is in analysis mode, has no successful
 * change-guard load, no brief_me scope, an unread existing target, or a target
 * outside the declared files.
 */
export function checkWriteGate({ toolName, args, events, cwd, exists = () => true }) {
  if (!WRITE_TOOLS.has(toolName)) return { allowed: true }

  const { mode, briefs, readFiles } = summarizeTurn(events)
  if (mode === "analysis") {
    return denial(
      "BRIEF_ME_ANALYSIS_MODE",
      `Brief Me 门禁：本 turn 已加载 analysis-guard，处于只读分析模式，不能调用 ${toolName}。` +
        `要改文件，先调用 skill({ name: "change-guard" }) 切换到改动模式，再用 brief_me 声明范围。`,
    )
  }
  if (mode !== "change") {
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

  const parsed = asObject(args)
  const readTargets = targetsNeedingRead(toolName, parsed, targets, exists)
  const unread = readTargets.filter(
    (target) => ![...readFiles].some((read) => coversPath(read, target, cwd)),
  )
  if (unread.length > 0) {
    return denial(
      "BRIEF_ME_READ_REQUIRED",
      `Brief Me 门禁：${toolName} 要改的已存在文件本 turn 还没成功读过：${unread.join("、")}。` +
        `先用 read 读一遍再改；新建文件不受此限。`,
    )
  }

  const destructive = toolName === "apply_patch" ? destructivePatchTargets(parsed?.input) : []
  if (destructive.length === 0) return { allowed: true }
  const reason = `Brief Me 门禁：这个 apply_patch 会删除或移动文件：${destructive.join("、")}。`
  return {
    allowed: true,
    confirmation: {
      targets: destructive,
      reason,
      displayReason: {
        en: `Brief Me gate: this apply_patch deletes or moves ${destructive.join(", ")}.`,
        zh: `${reason}请确认是否执行。`,
      },
    },
  }
}

const ANALYSIS_CHECKS = [
  { label: "结论与证据", test: (text) => /结论(?:与|和|及)?证据/.test(text) },
  { label: "影响面", test: (text) => /影响面/.test(text) },
  { label: "待你拍板", test: (text) => /(?:待|请)你拍板/.test(text) },
  {
    label: "不推荐的方案及原因",
    test: (text) => /不推荐/.test(text) && /(?:原因|理由|因为)/.test(text),
  },
  { label: "证据等级（已证实 / 推断 / 未验证）", test: (text) => /(?:已证实|推断|未验证)/.test(text) },
]

const CHANGE_CHECKS = [
  { label: "结论与证据", test: (text) => /结论(?:与|和|及)?证据/.test(text) },
  { label: "改动内容与影响面", test: (text) => /改动内容/.test(text) && /影响面/.test(text) },
  { label: "没做什么", test: (text) => /(?:没|未)(?:做什么|做|改什么|改的|做的)/.test(text) },
  {
    label: "需要你验证什么",
    test: (text) => /(?:需要|请)你验证|需要验证什么/.test(text),
  },
  {
    label: "验证到什么程度、没跑什么",
    test: (text) => /(?:验证到什么程度|验证程度)/.test(text) && /(?:没跑|未跑|没运行|未运行)/.test(text),
  },
]

/**
 * Return the human-readable checklist entries missing from a final answer.
 * This only checks shape and wording; it never judges whether the claims are true.
 */
export function missingOutputSections(mode, text, { mutated = false } = {}) {
  const content = typeof text === "string" ? text : ""
  if (mode === "analysis") {
    const checks = [...ANALYSIS_CHECKS]
    if (!mutated) checks.push({ label: "「未修改任何文件」", test: (value) => /未修改任何文件/.test(value) })
    return checks.filter((check) => !check.test(content)).map((check) => check.label)
  }
  if (mode === "change") {
    return CHANGE_CHECKS.filter((check) => !check.test(content)).map((check) => check.label)
  }
  return []
}
