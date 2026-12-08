import { parseTask } from "@t3tools/client-runtime/delivery/delivery";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import { moveOutcomeWords } from "./taskActions.logic.ts";
import { evidenceFacts, taskReadingStale } from "./taskEvidence.logic.ts";

describe("the task's run and evidence", () => {
  it("lists the run, what it proved and each decision with whether it stands", () => {
    const task = parseTask({
      id: "t1",
      card: {
        id: "t1",
        run: { id: "r1", state: "review", stage: "qa", candidate: "0123456789abcdef" },
        findings: { open: 1, all: 3 },
        approvals: [{ actor: "Sam", decision: "approve", stands: false }],
      },
    })!;
    expect(evidenceFacts(task, mFallback).map((fact) => [fact.label, fact.value])).toEqual([
      ["Run", "r1"],
      ["State", "review at qa"],
      ["Candidate", "0123456789"],
      ["Findings", "1 open of 3"],
      ["Decision", "approve by Sam, no longer stands"],
    ]);
  });
  it("has nothing to show before a run", () => {
    expect(evidenceFacts(parseTask({ id: "t1", card: { id: "t1" } })!, mFallback)).toEqual([]);
  });
});

describe("a task's deployment reading", () => {
  it("is stale when old or when its re-read fails, as web's board.stale", () => {
    const now = Date.parse("2026-12-08T06:01:00Z");
    expect(taskReadingStale({ error: null, readAt: "2026-12-08T06:01:05Z", now })).toBe(false);
    expect(taskReadingStale({ error: "down", readAt: "2026-12-08T06:01:05Z", now })).toBe(true);
    expect(taskReadingStale({ error: null, readAt: "2026-12-08T06:00:00Z", now })).toBe(true);
  });
});

describe("moving a task's work", () => {
  it("says where it will be done, and what becomes history", () => {
    expect(moveOutcomeWords({ isDraft: true, to: "Repo B", from: "Repo A" }, mFallback)).toBe(
      "It stays a draft, done in Repo B.",
    );
    expect(moveOutcomeWords({ isDraft: false, to: null, from: "Repo A" }, mFallback)).toBe(
      "It will be done in the repository of that board and goes back to triage. Anything built for Repo A stays as history.",
    );
  });
});
