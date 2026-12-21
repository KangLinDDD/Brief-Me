import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const name = "brief-me"
export const inject = ["skills"]

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const SKILL_NAMES = ["analysis-guard", "change-guard"]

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
}
