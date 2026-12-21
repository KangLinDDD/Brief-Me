import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import {
  buildReviewPrompt,
  extractLocalCitations,
  parseReviewVerdict,
  REVIEW_SYSTEM_PROMPT,
  verifyLocalCitations,
} from "../lib/review.js"

const root = fileURLToPath(new URL("..", import.meta.url))
const packagePath = fileURLToPath(new URL("../package.json", import.meta.url))

test("extractLocalCitations reads local links and inline code references only", () => {
  const text = [
    `见 [package.json:3](${packagePath}#L3)`,
    "或 `lib/gate.js:10-12`。",
    "```ts",
    "missing/example.ts:9",
    "```",
    "网页 https://example.com:443/app.js:9 不算。",
    "普通正文 src/plain-bare.ts:10 也不算。",
  ].join("\n")
  const found = extractLocalCitations(text)
  assert.ok(found.some((item) => item.file === "lib/gate.js" && item.start === 10 && item.end === 12))
  assert.ok(found.some((item) => item.file === packagePath && item.start === 3 && item.end === 3))
  assert.ok(!found.some((item) => item.file.includes("missing")))
  assert.ok(!found.some((item) => item.file.includes("app.js")))
  assert.ok(!found.some((item) => item.file.includes("plain-bare")))
})

test("verifyLocalCitations accepts real local references and collects excerpts", () => {
  const verdict = verifyLocalCitations("看 `package.json:3`", root)
  assert.deepEqual(verdict.problems, [])
  assert.equal(verdict.excerpts.length, 1)
  assert.match(verdict.excerpts[0].text, /version/)

  const range = verifyLocalCitations("`lib/gate.js:1-2`", root)
  assert.deepEqual(range.problems, [])
  assert.equal(range.excerpts.length, 1)

  const deduped = verifyLocalCitations(
    `[package.json:3](${packagePath}#L3)`,
    root,
  )
  assert.equal(deduped.excerpts.length, 1)
})

test("verifyLocalCitations reports missing files, bad ranges and reversed ranges", () => {
  const missing = verifyLocalCitations("看 `no-such-file-xyz.js:2`", root)
  assert.equal(missing.problems.length, 1)
  assert.match(missing.problems[0], /不存在|读不到/)

  const tooHigh = verifyLocalCitations("看 `package.json:999999`", root)
  assert.equal(tooHigh.problems.length, 1)
  assert.match(tooHigh.problems[0], /越界/)

  const reversed = verifyLocalCitations("看 `package.json:30-3`", root)
  assert.equal(reversed.problems.length, 1)
  assert.match(reversed.problems[0], /写反/)

  const fenced = verifyLocalCitations("```\nno-such-file-xyz.js:2\n```", root)
  assert.deepEqual(fenced.problems, [])
})

test("verifyLocalCitations reports citations that exceed the review limits", () => {
  const many = Array.from({ length: 13 }, (_, index) => `\`lib/review.js:${index + 1}\``).join(" ")
  const limited = verifyLocalCitations(many, root)
  assert.equal(limited.problems.length, 0)
  assert.ok(limited.overflow > 0)
  assert.ok(limited.excerpts.length < 13)

  const expanded = verifyLocalCitations(many, root, {
    maxRefs: Infinity,
    maxExcerptChars: Infinity,
  })
  assert.equal(expanded.overflow, 0)
  assert.equal(expanded.excerpts.length, 13)
})

test("verifyLocalCitations counts exhausted excerpt budget as overflow", () => {
  const tight = verifyLocalCitations("`lib/review.js:1` `lib/review.js:2`", root, {
    maxExcerptChars: 20,
  })
  assert.equal(tight.problems.length, 0)
  assert.equal(tight.overflow, 1)
  assert.equal(tight.excerpts.length, 1)
})

test("buildReviewPrompt includes the confirmed materials and truncates long answers", () => {
  const prompt = buildReviewPrompt({
    mode: "change",
    userText: "把按钮文案改一下",
    briefs: [{ summary: "改文案", files: ["src/a.ts"], notDoing: "不改接口", hosts: [] }],
    readFiles: ["src/a.ts"],
    mutatedFiles: ["src/a.ts"],
    answer: "改好了。",
    excerpts: [{ location: "src/a.ts:1", text: "1: const a = 1" }],
  })
  assert.match(prompt, /模式：改动/)
  assert.match(prompt, /用户本轮原话/)
  assert.match(prompt, /改文案/)
  assert.match(prompt, /src\/a\.ts/)
  assert.match(prompt, /最终回答/)
  assert.match(prompt, /本地引用片段/)
  assert.match(prompt, /const a = 1/)

  const long = buildReviewPrompt({
    mode: "analysis",
    userText: "分析一下",
    answer: "x".repeat(20000),
  })
  assert.match(long, /已截断/)
  assert.match(REVIEW_SYSTEM_PROMPT, /证据/)
  assert.match(REVIEW_SYSTEM_PROMPT, /根因/)
  assert.match(REVIEW_SYSTEM_PROMPT, /最小改动/)
  assert.match(REVIEW_SYSTEM_PROMPT, /verdict/)
})

test("parseReviewVerdict accepts strict JSON, code fences and rejects unusable output", () => {
  assert.deepEqual(parseReviewVerdict('{"verdict":"pass","issues":[]}'), {
    verdict: "pass",
    issues: [],
  })
  assert.deepEqual(parseReviewVerdict('```json\n{"verdict":"fail","issues":["根因没有证据"]}\n```'), {
    verdict: "fail",
    issues: ["根因没有证据"],
  })
  assert.deepEqual(parseReviewVerdict('{"verdict":"fail","issues":["一","二","三","四"]}').issues.length, 3)
  assert.equal(parseReviewVerdict("我看没问题"), undefined)
  assert.equal(parseReviewVerdict('{"verdict":"fail","issues":[]}'), undefined)
  assert.equal(parseReviewVerdict('{"verdict":"maybe","issues":[]}'), undefined)
  assert.equal(parseReviewVerdict(undefined), undefined)
})
