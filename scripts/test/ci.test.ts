import fs from "node:fs"
import path from "node:path"
import { expect, it } from "vitest"

const workflow = fs.readFileSync(
  path.resolve(import.meta.dirname, "../../.github/workflows/ci.yml"),
  "utf8",
)

it("the check that the branch rules require waits for every job of CI", () => {
  const jobs = [...workflow.slice(workflow.indexOf("\njobs:\n")).matchAll(/^ {2}([\w-]+):$/gm)].map(
    (match) => match[1]!,
  )
  const needs = /^ {2}ci-passed:\n(?: {4}.*\n)*? {4}needs:\s+\[(.*)\]$/m.exec(workflow)?.[1]
  expect(jobs).toContain("lint")
  expect(needs?.split(", ").sort()).toEqual(
    jobs.filter((job) => job !== "ci-passed" && job !== "release-status").sort(),
  )
})
