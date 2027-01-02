import { parseTask, parseTimeline } from "@t3tools/client-runtime/delivery/delivery";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { type ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it } from "vite-plus/test";
import {
  RECENT_ENTRIES,
  recentEntries,
  taskPullRequestTarget,
  taskReadState,
  taskRelatedSections,
  taskSeatRows,
  taskWhole,
} from "./taskDetail.logic.ts";

const task = (body: Record<string, unknown>) =>
  parseTask({
    id: "t1",
    number: 7,
    title: "Task",
    ...body,
    card: { id: "t1", ...(body.card as object) },
  })!;

describe("taskReadState", () => {
  const read = task({});
  it.each([
    ["nothing answered yet", true, null, null, { loading: true, problem: null }],
    ["a task read", false, null, read, { loading: false, problem: null }],
    ["an answer that is not a task", false, null, null, { loading: false, problem: "unreadable" }],
    ["a failed first read", false, "engine down", null, { loading: false, problem: "engine down" }],
    // The stale case: the task read before stays, and the failed refresh still says so.
    [
      "a failed refresh over a task read before",
      false,
      "engine down",
      read,
      { loading: false, problem: "engine down" },
    ],
  ])("%s", (_case, pending, error, parsed, state) => {
    expect(taskReadState({ pending, error, task: parsed, unreadable: "unreadable" })).toEqual(
      state,
    );
  });
});

describe("taskSeatRows", () => {
  it("names each seat's driver, model and wait as the engine reports them", () => {
    const rows = taskSeatRows(
      task({
        card: {
          workers: [
            { seat: "lead", harness: "claude", stage: "build", since: "2026-12-01T00:00:00.000Z" },
            {
              seat: "qa",
              harness: "mystery",
              stage: "qa",
              waiting: "global limit",
              waitingWhy: "two run",
            },
          ],
        },
        council: { seats: [{ seat: "lead", actualModel: "opus" }] },
      }),
    );
    expect(rows).toEqual([
      expect.objectContaining({
        seat: "lead",
        driver: "claudeAgent",
        model: "opus",
        waiting: null,
      }),
      expect.objectContaining({
        seat: "qa",
        driver: null,
        model: null,
        waiting: "waits for a free slot",
        waitingWhy: "two run",
      }),
    ]);
  });
});

describe("taskWhole", () => {
  it.each([
    [
      "a part, by the engine's partOf",
      { card: { partOf: { id: "w", number: 3, title: "Whole", here: true } } },
      { id: "w", name: "#3 Whole", opens: true },
    ],
    [
      "a child, by its parent",
      { parent: { id: "p", number: 4, title: "Parent" } },
      { id: "p", name: "#4 Parent", opens: true },
    ],
    [
      "a whole from another engine with no name",
      { card: { partOf: { id: "w" } } },
      { id: "w", name: null, opens: false },
    ],
    [
      "a part whose whole is on another engine",
      { card: { partOf: { id: "w", number: 3, title: "Whole", here: false } } },
      { id: "w", name: "#3 Whole", opens: false },
    ],
    ["a task of its own", {}, null],
  ])("%s", (_case, body, whole) => {
    expect(taskWhole(task(body))).toEqual(whole);
  });
});

describe("recentEntries", () => {
  const entries = parseTimeline(
    Array.from({ length: RECENT_ENTRIES + 3 }, (_, index) => ({ id: String(index) })),
  );
  it("shows the latest entries of a long log and counts the earlier ones", () => {
    const recent = recentEntries(entries, false);
    expect(recent.earlier).toBe(3);
    expect(recent.entries.map((entry) => entry.id)).toEqual(
      entries.slice(3).map((entry) => entry.id),
    );
  });
  it("shows them all when asked, or when the log is short", () => {
    expect(recentEntries(entries, true)).toEqual({ entries, earlier: 0 });
    expect(recentEntries(entries.slice(0, 2), false).earlier).toBe(0);
  });
});

describe("taskPullRequestTarget", () => {
  const url = "https://github.com/acme/app/pull/12";
  const link = {
    host: "github.com",
    repository: "acme/app",
    number: 12,
    url,
  } as ThreadPullRequestLink;
  const projectId = ProjectId.make("project-1");
  it.each([
    ["no pull request", null, null, null],
    [
      "linked on the task's thread",
      { number: 12, url },
      { projectId, pullRequests: [link] },
      { kind: "screen", projectId, host: "github.com", repository: "acme/app", number: 12 },
    ],
    [
      "a thread that links another one",
      { number: 13, url: "https://github.com/acme/app/pull/13" },
      { projectId, pullRequests: [link] },
      { kind: "web", url: "https://github.com/acme/app/pull/13" },
    ],
    ["no thread on this device", { number: 12, url }, null, { kind: "web", url }],
    ["an engine's stand-in host", { number: 12, url: "file:///tmp/pr-12" }, null, null],
  ])("%s", (_case, pullRequest, thread, target) => {
    expect(taskPullRequestTarget(pullRequest, thread)).toEqual(target);
  });
});

describe("taskRelatedSections", () => {
  const brief = (id: string, state: string, lane: string | null) => ({
    id,
    number: Number(id),
    title: id,
    state,
    lane,
  });
  it("lists current parts and QA follow-ups first, then completed, then earlier work", () => {
    const sections = taskRelatedSections(
      task({
        card: {
          parts: [
            brief("1", "running", "implementation"),
            brief("2", "merged", "completed"),
            brief("5", "superseded", null),
          ],
        },
        followUps: [
          brief("3", "intake", "intake"),
          brief("4", "rejected", null),
          brief("6", "closed", "completed"),
        ],
      }),
    );
    expect(sections.map((item) => [item.section, item.tasks.map((brief) => brief.id)])).toEqual([
      ["parts", ["1"]],
      ["follow-ups", ["3"]],
      ["completed-parts", ["2"]],
      ["completed-follow-ups", ["6"]],
      ["previous-parts", ["5"]],
      ["closed-follow-ups", ["4"]],
    ]);
  });
  it("is empty for a task with neither", () => {
    expect(taskRelatedSections(task({}))).toEqual([]);
  });
});
