import { describe, expect, it } from "vite-plus/test";

import { parseCard, parseTask } from "./delivery.ts";
import { moveIntent } from "./deliveryBoard.ts";
import {
  answerRequest,
  approvalMinutesLeft,
  boardChoiceOffered,
  boardChoiceStep,
  closeNotice,
  closeRequest,
  decisionRequest,
  laneMoveChoices,
  moveRequest,
  moveStep,
  offeredTaskActions,
  openProposal,
  parseMoveBoards,
  proposalRequest,
  relocateRequest,
  splitTaskActions,
  taskActionStep,
  taskQuestionRows,
} from "./taskActions.ts";

const card = (value: Record<string, unknown> = {}) =>
  parseCard({ id: "t1", number: 7, title: "Task", lane: "in-work", state: "building", ...value });

const task = (body: Record<string, unknown>, cardValue: Record<string, unknown> = {}) =>
  parseTask({ id: "t1", number: 7, title: "Task", ...body, card: { id: "t1", ...cardValue } })!;

const run = { id: "r1", state: "needs-decision", stage: "decision", candidate: "abc1234567890" };

describe("taskActionStep", () => {
  it.each([
    ["submit", "/api/tasks/t1/submit", { by: "Ada" }],
    ["discard", "/api/tasks/t1/discard", {}],
    ["first", "/api/tasks/t1/first", { on: true, by: "Ada" }],
    ["not-first", "/api/tasks/t1/first", { on: false, by: "Ada" }],
    ["pause", "/api/tasks/t1/control", { action: "pause", by: "Ada" }],
    ["resume", "/api/tasks/t1/control", { action: "resume", by: "Ada" }],
    ["retry", "/api/tasks/t1/control", { action: "retry", by: "Ada" }],
    ["retriage", "/api/tasks/t1/control", { action: "retriage", by: "Ada" }],
    ["start-anyway", "/api/tasks/t1/control", { action: "start-anyway", by: "Ada" }],
    ["deliver", "/api/tasks/t1/control", { action: "deliver", by: "Ada" }],
  ])("%s sends web's request", (action, path, body) => {
    expect(taskActionStep(card(), action, "Ada")).toEqual({
      kind: "send",
      request: { path, body },
    });
  });

  it("asks for a decision before approving, sending back, publishing or accepting", () => {
    for (const decision of ["approve", "reject", "publish", "accept-artifacts"]) {
      expect(taskActionStep(card(), decision, "Ada")).toEqual({ kind: "decision", decision });
    }
  });

  it("stops the running step by its run, and sends nothing without one", () => {
    expect(taskActionStep(card({ run }), "stop", "Ada")).toEqual({
      kind: "send",
      request: { path: "/api/runs/r1/stop", body: {} },
    });
    expect(taskActionStep(card(), "stop", "Ada")).toEqual({ kind: "none" });
  });

  it("asks a reason before closing unfinished work, and closes a plan, review or chat as done", () => {
    expect(taskActionStep(card({ state: "building" }), "close", "Ada")).toEqual({
      kind: "close-reason",
    });
    expect(taskActionStep(card({ state: "planned" }), "close", "Ada")).toEqual({
      kind: "send",
      request: { path: "/api/tasks/t1/control", body: { action: "close", by: "Ada" } },
    });
    expect(closeRequest(card(), "Ada", "Done elsewhere")).toEqual({
      path: "/api/tasks/t1/control",
      body: { action: "close", reason: "Done elsewhere", by: "Ada" },
    });
  });
});

describe("board close rules", () => {
  it("never offers close on a draft: a draft is discarded", () => {
    const draft = task({ state: "draft", actions: ["discard", "close", "submit"] });
    expect(offeredTaskActions(draft)).toEqual(["discard", "submit"]);
    const live = task({ state: "building", actions: ["pause", "close"] });
    expect(offeredTaskActions(live)).toEqual(["pause", "close"]);
  });

  it("names a whole's open parts before it is closed, and leaves finished ones out", () => {
    const whole = task(
      {},
      {
        parts: [
          { id: "p1", number: 8, title: "Open part", state: "building", lane: "in-work" },
          { id: "p2", number: 9, title: "Merged part", state: "merged", lane: "completed" },
          { id: "p3", number: 10, title: "Old split", state: "rejected", lane: null },
        ],
      },
    );
    expect(closeNotice(whole)).toEqual({
      kind: "whole",
      openParts: [{ id: "p1", number: 8, title: "Open part", state: "building", lane: "in-work" }],
    });
  });

  it("names the whole a part belongs to only while that whole is on this engine", () => {
    const part = (here: boolean) =>
      task({}, { partOf: { id: "w", number: 12, title: "Sync", here } });
    expect(closeNotice(part(true))).toEqual({ kind: "part", whole: "#12 Sync" });
    expect(closeNotice(part(false))).toBeNull();
    expect(closeNotice(task({}))).toBeNull();
  });
});

describe("decisionRequest", () => {
  it("decides the run with the candidate the person was shown", () => {
    expect(
      decisionRequest(card({ run }), "reject", { actor: "Ada", key: "k", notes: "Redo it" }),
    ).toEqual({
      path: "/api/runs/r1/decide",
      body: {
        decision: "reject",
        candidate: run.candidate,
        actor: "Ada",
        key: "k",
        notes: "Redo it",
      },
    });
    expect(decisionRequest(card(), "approve", { actor: "Ada" })).toBeNull();
  });

  it("publishes the approved candidate, with the key only when one was given", () => {
    expect(decisionRequest(card({ run }), "publish", { actor: "Ada" })).toEqual({
      path: "/api/tasks/t1/publish",
      body: { by: "Ada", candidate: run.candidate },
    });
    expect(decisionRequest(card({ run }), "publish", { actor: "Ada", key: "k" })?.body).toEqual({
      by: "Ada",
      key: "k",
      candidate: run.candidate,
    });
  });

  it("accepts deliverables on the run with the key", () => {
    expect(decisionRequest(card({ run }), "accept-artifacts", { actor: "Ada", key: "k" })).toEqual({
      path: "/api/tasks/t1/control",
      body: { action: "accept-artifacts", run: "r1", by: "Ada", key: "k" },
    });
  });
});

describe("approvalMinutesLeft", () => {
  const now = Date.parse("2026-12-08T10:00:00Z");
  const health = (by: string, until: string) => ({
    approvalWindow: { open: true, windows: [{ by, expiresAt: until }] },
  });
  const base = { actor: "Ada", decision: "approve" as const, requireKey: false, now };
  it.each([
    ["the person's own open window", health("Ada", "2026-12-08T10:09:30Z"), base, 10],
    ["another person's window", health("Bo", "2026-12-08T10:09:30Z"), base, null],
    ["an expired window", health("Ada", "2026-12-08T09:59:00Z"), base, null],
    ["no health read", null, base, null],
    [
      "a refusal that asked for the key",
      health("Ada", "2026-12-08T10:09:30Z"),
      { ...base, requireKey: true },
      null,
    ],
    [
      "accepting deliverables",
      health("Ada", "2026-12-08T10:09:30Z"),
      { ...base, decision: "accept-artifacts" as const },
      null,
    ],
  ])("%s", (_case, body, input, minutes) => {
    expect(approvalMinutesLeft({ ...input, health: body })).toBe(minutes);
  });
});

describe("moving a task", () => {
  it("sends where the card was seen with the move", () => {
    expect(moveRequest(card({ lane: "paused" }), "in-work", null, "Ada")).toEqual({
      path: "/api/tasks/t1/move",
      body: { lane: "in-work", before: null, by: "Ada", seen: "paused" },
    });
  });

  it("confirms a step that ends or redoes work, except a close whose reason is asked", () => {
    const planned = card({
      state: "planned",
      lane: "needs-decision",
      actions: ["close", "deliver"],
    });
    expect(moveStep(planned, moveIntent(planned, "completed"))).toEqual({
      kind: "action",
      action: "close",
      confirm: true,
    });
    expect(moveStep(planned, moveIntent(planned, "ready"))).toEqual({
      kind: "action",
      action: "deliver",
      confirm: true,
    });
    const building = card({ state: "building", lane: "in-work", actions: ["close", "pause"] });
    expect(moveStep(building, moveIntent(building, "completed"))).toEqual({
      kind: "action",
      action: "close",
      confirm: false,
    });
    expect(moveStep(building, moveIntent(building, "paused"))).toEqual({ kind: "move" });
    expect(moveStep(building, moveIntent(building, "draft")).kind).toBe("refused");
  });

  it("lists the board's columns for a submitted task, none for a draft", () => {
    const choices = laneMoveChoices(
      task({ state: "building", lane: "in-work" }, { lane: "in-work", actions: ["pause"] }),
    );
    expect(choices.map((choice) => choice.lane)).not.toContain("draft");
    expect(choices.filter((choice) => choice.here).map((choice) => choice.lane)).toEqual([
      "in-work",
    ]);
    expect(laneMoveChoices(task({ state: "draft", lane: "draft" }))).toEqual([]);
  });
});

describe("what the task is asked and answers", () => {
  const timeline = [
    {
      id: "q1",
      seq: 1,
      source: "message",
      kind: "question",
      state: "open",
      by: "planner",
      text: "Which one?",
    },
    {
      id: "q2",
      seq: 2,
      source: "message",
      kind: "question",
      state: "open",
      by: "planner",
      text: "And?",
    },
    {
      id: "a2",
      seq: 3,
      source: "message",
      kind: "answer",
      replyTo: 2,
      state: "received",
      by: "Ada",
      text: "B",
    },
    {
      id: "p1",
      seq: 4,
      source: "message",
      kind: "proposal",
      state: "closed",
      by: "lead",
      text: "Old",
    },
    {
      id: "p2",
      seq: 5,
      source: "message",
      kind: "proposal",
      state: "open",
      by: "lead",
      text: "New",
    },
  ];
  const asked = task({
    state: "intake",
    timeline,
    questions: [{ seq: 1, options: [{ label: "A", meaning: "Take A" }] }, { seq: 2 }],
  });

  it("says which questions wait on the person and which were answered", () => {
    expect(
      taskQuestionRows(asked).map((row) => [
        row.question.seq,
        row.canReply,
        row.tagKind,
        row.statusKind,
      ]),
    ).toEqual([
      [1, true, "needs-you", "waiting"],
      [2, false, "sent", "pending"],
    ]);
    expect(taskQuestionRows(asked)[0]!.options).toEqual([{ label: "A", meaning: "Take A" }]);
    const closed = task({ state: "closed", timeline, questions: [{ seq: 1 }] });
    expect(taskQuestionRows(closed)[0]).toMatchObject({
      canReply: false,
      statusKind: "task-closed",
    });
  });

  it("sends a chosen option alone, or the person's own words", () => {
    expect(answerRequest(asked, 1, "Ada", { option: "A" })).toEqual({
      path: "/api/tasks/t1/messages",
      body: { kind: "answer", replyTo: 1, by: "Ada", option: "A" },
    });
    expect(answerRequest(asked, 1, "Ada", { text: "  My words " }).body).toEqual({
      kind: "answer",
      replyTo: 1,
      by: "Ada",
      text: "My words",
    });
  });

  it("finds the latest open proposal and settles it", () => {
    expect(openProposal(asked)?.id).toBe("p2");
    expect(openProposal(task({ timeline: timeline.slice(0, 4) }))).toBeNull();
    expect(proposalRequest(asked, 5, false, "Ada")).toEqual({
      path: "/api/tasks/t1/proposals",
      body: { proposal: 5, accept: false, by: "Ada" },
    });
  });
});

it("puts decisions in their own lane and the rest in the menu", () => {
  expect(splitTaskActions(["approve", "pause", "reject", "close", "submit"])).toEqual({
    primary: ["approve", "reject", "submit"],
    others: ["pause", "close"],
  });
});

describe("moving a task to another board", () => {
  const boards = parseMoveBoards([
    { id: "same", title: "Same", target: { repository: "repo-a", base: "main" } },
    { id: "other", title: "Other", target: { repository: "repo-b", base: "dev" } },
    { id: "unknown", title: "Unknown" },
    { title: "no id" },
  ]);
  const view = (workflow: string, set: string | null) => ({
    id: "t1",
    workflow,
    target: {
      repository: "repo-a",
      base: "main",
      title: null,
      path: null,
      ok: true,
      problem: null,
    },
    card: { set },
  });
  it("lists the person's boards with where each is done", () => {
    expect(boards.map((board) => [board.id, board.target?.repository ?? null])).toEqual([
      ["same", "repo-a"],
      ["other", "repo-b"],
      ["unknown", null],
    ]);
  });
  it("places a task on a board done in its repository, or off every board, at once", () => {
    expect(boardChoiceStep(view("code", "here"), "same", boards, "Sam")).toEqual({
      kind: "place",
      request: { path: "/api/tasks/t1/board", body: { board: "same", by: "Sam" } },
    });
    expect(boardChoiceStep(view("code", "here"), null, boards, "Sam").kind).toBe("place");
    expect(boardChoiceStep(view("code", "here"), "here", boards, "Sam").kind).toBe("here");
  });
  it("confirms first when the work moves to another repository, unless the task builds none", () => {
    expect(boardChoiceStep(view("code", "here"), "other", boards, "Sam")).toEqual({
      kind: "relocate",
      board: boards[1],
    });
    expect(boardChoiceStep(view("code", "here"), "unknown", boards, "Sam").kind).toBe("relocate");
    expect(boardChoiceStep(view("chat", "here"), "other", boards, "Sam").kind).toBe("place");
    expect(boardChoiceStep(view("non-code", "here"), "other", boards, "Sam").kind).toBe("place");
  });
  it("sends a relocation from the board's own base when none is chosen", () => {
    expect(relocateRequest({ id: "t1" }, { board: "other", base: " ", by: "Sam" })).toEqual({
      path: "/api/tasks/t1/relocate",
      body: { board: "other", base: null, by: "Sam" },
    });
    expect(boardChoiceOffered({ set: "qualification" })).toBe(false);
    expect(boardChoiceOffered({ set: null })).toBe(true);
  });
});
