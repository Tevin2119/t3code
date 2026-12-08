import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { parseCard, parseTask, parseTimeline } from "./delivery.ts";
import {
  latestPublication,
  parseBoardList,
  publicationWords,
  relatedTaskGroups,
  seatModel,
  shownTimeline,
  taskStageWords,
  wholeName,
} from "./taskDetail.ts";

describe("related task progress", () => {
  it("keeps current parts prominent instead of counting rejected earlier splits as unfinished work", () => {
    const previous = Array.from({ length: 14 }, (_, index) => ({
      id: `old-${index}`,
      number: 1050 + index,
      title: "Earlier split",
      state: "rejected",
      lane: null,
    }));
    const signOff = {
      id: "1199",
      number: 1199,
      title: "Closing a parent",
      state: "ready-for-pr",
      lane: "human-review",
    };
    const waiting = {
      id: "1200",
      number: 1200,
      title: "Reopening",
      state: "needs-decision",
      lane: "needs-decision",
    };
    const grouped = relatedTaskGroups([...previous, signOff, waiting]);
    expect(grouped.current).toEqual([signOff, waiting]);
    expect(grouped.historical).toEqual(previous);
    expect(grouped.completed).toEqual([]);
  });

  it("distinguishes delivered or accepted work from closed unfinished work without duplicating rows", () => {
    const accepted = {
      id: "accepted",
      number: 1,
      title: "Accepted artifact",
      state: "closed",
      lane: "completed",
    };
    const unfinished = {
      id: "unfinished",
      number: 2,
      title: "Closed early",
      state: "closed",
      lane: "closed-not-done",
    };
    const merged = { id: "merged", number: 3, title: "Merged", state: "merged", lane: "completed" };
    expect(relatedTaskGroups([accepted, unfinished, merged])).toEqual({
      current: [],
      completed: [accepted, merged],
      historical: [unfinished],
    });
  });
});

describe("a part's whole", () => {
  it("is named by what the engine knows of it, never #0 or an empty title", () => {
    const partOf = (value: unknown) =>
      parseCard({ id: "p1", number: 13, title: "A part", lane: "in-work", partOf: value }).partOf!;
    const named = partOf({ id: "w", number: 12, title: "Rework the sync", here: true });
    expect(wholeName(named)).toBe("#12 Rework the sync");
    expect(wholeName({ ...named, title: null })).toBe("#12");
    expect(wholeName({ ...named, title: "  " })).toBe("#12");
    expect(wholeName({ ...named, number: null })).toBe("Rework the sync");
    const unknown = partOf({ id: "w", number: null, title: null, here: false });
    expect(unknown).toEqual({ id: "w", number: null, title: null, here: false });
    expect(wholeName(unknown)).toBeNull();
  });
});

describe("taskStageWords", () => {
  const task = (patch: Record<string, unknown>) =>
    parseTask({ id: "t", card: { id: "t", lane: patch.lane ?? "", ...patch }, ...patch })!;
  it.each([
    ["a queued task", { lane: "ready", state: "ready" }, "Queue"],
    [
      "a task in its build",
      { lane: "in-work", state: "running", inWorkStage: "build" },
      "In work, Build",
    ],
    [
      "a held task",
      { lane: "in-work", state: "running", inWorkStage: "review", held: true },
      "In work, Review, paused",
    ],
    ["a lane the client does not know", { lane: "elsewhere", state: "odd" }, "odd"],
  ])("%s", (_case, patch, words) => {
    expect(taskStageWords(task(patch), mFallback)).toBe(words);
  });
});

describe("parseBoardList", () => {
  it("keeps well-formed boards and reads only an explicit share", () => {
    expect(
      parseBoardList([
        { id: "unsorted", title: "Unsorted" },
        { id: "launch", title: "Launch", linkedVisibility: "shared" },
        { title: "no id" },
        null,
      ]),
    ).toEqual([
      { id: "unsorted", title: "Unsorted", target: null, linkedVisibility: "private" },
      { id: "launch", title: "Launch", target: null, linkedVisibility: "shared" },
    ]);
    expect(parseBoardList({ boards: [] })).toEqual([]);
  });
});

describe("shownTimeline", () => {
  const timeline = parseTimeline([
    { id: "1", kind: "submitted", text: "filed" },
    { id: "2", kind: "step", text: "ran checks", detail: true },
    { id: "3", kind: "pass", text: "passed" },
  ]);
  it("hides the steps of detail unless every step is asked for, and counts them", () => {
    expect(shownTimeline(timeline, false)).toEqual({
      entries: [timeline[0], timeline[2]],
      hidden: 1,
    });
    expect(shownTimeline(timeline, true)).toEqual({ entries: timeline, hidden: 0 });
  });
});

describe("latestPublication", () => {
  it("is the last publication the engine lists, or none", () => {
    const first = { state: "failed" } as never;
    const second = { state: "pr-open" } as never;
    expect(latestPublication({ publications: [first, second] })).toBe(second);
    expect(latestPublication({ publications: [] })).toBeNull();
  });
});

describe("seatModel", () => {
  const settings = [{ seat: "lead", effective: { model: "configured" } }] as never;
  const council = (seat: Record<string, unknown>) =>
    ({
      seats: [
        { seat: "lead", attestedModel: null, actualModel: null, requestedModel: null, ...seat },
      ],
    }) as never;
  it.each([
    ["attested first", council({ attestedModel: { model: "a" }, actualModel: "b" }), "a"],
    ["then what the run used", council({ actualModel: "b", requestedModel: "c" }), "b"],
    ["then what it asked for", council({ requestedModel: "c" }), "c"],
    ["else the seat's setting", null, "configured"],
  ])("%s", (_case, value, model) => {
    expect(seatModel({ council: value, settings }, "lead")).toBe(model);
  });
  it("is unknown for a seat the task does not name", () => {
    expect(seatModel({ council: null, settings }, "qa")).toBeNull();
  });
});

describe("publicationWords", () => {
  const said = (state: string, error: string | null = null) =>
    publicationWords({ state, attempts: 2, error }, mFallback);
  it.each([
    [
      "an open pull request",
      said("pr-open"),
      "Open for review. Merging is done on the repository host, not by the team.",
    ],
    ["a merge", said("merged"), "Merged on the repository host."],
    ["a close", said("closed"), "Closed on the repository host without a merge."],
    [
      "a failure with its reason",
      said("failed", "no token"),
      "Publishing failed (attempt 2): no token. Nothing was merged.",
    ],
    [
      "a failure without one",
      said("failed"),
      "Publishing failed (attempt 2): no reason given. Nothing was merged.",
    ],
    ["a state web has no words for", said("pushing"), "pushing."],
  ])("%s", (_case, words, expected) => {
    expect(words).toBe(expected);
  });
});
