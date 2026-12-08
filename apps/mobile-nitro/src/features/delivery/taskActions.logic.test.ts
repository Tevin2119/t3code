import { parseTask } from "@t3tools/client-runtime/delivery/delivery";
import { decisionRequest } from "@t3tools/client-runtime/delivery/task-actions";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import {
  actionConfirmMessage,
  actionHelp,
  actionLabel,
  actionsOpen,
  asksFirst,
  closeNoticeText,
  closeReasonMessage,
  decisionInputs,
  decisionMessage,
  moveWords,
  shownQuestions,
  taskAsks,
  windowMinutesNow,
} from "./taskActions.logic.ts";

const task = (body: Record<string, unknown>, card: Record<string, unknown> = {}) =>
  parseTask({ id: "t1", number: 7, title: "Task", ...body, card: { id: "t1", ...card } })!;

describe("actionLabel", () => {
  const part = (here: boolean) =>
    task({}, { partOf: { id: "w", number: 12, title: "Sync", here } }).card;
  it("says a part's approval as a review only while its whole is on this engine", () => {
    expect(actionLabel("approve", part(true), mFallback)).toBe("Mark part as reviewed");
    expect(actionLabel("reject", part(true), mFallback)).toBe("Send part back");
    expect(actionLabel("approve", part(false), mFallback)).toBe("Approve");
    expect(actionHelp("approve", part(true), mFallback)).toContain(
      "The whole is decided on its own",
    );
  });
  it("offers to publish again after a failed attempt", () => {
    const failed = task({}, { publication: { state: "failed", attempts: 2 } }).card;
    expect(actionLabel("publish", failed, mFallback)).toBe("Try publishing again");
    expect(actionLabel("publish", task({}).card, mFallback)).toBe("Publish");
  });
  it("names a plain move by the engine step it comes to", () => {
    const card = task({}).card;
    expect(moveWords("Resume", card, mFallback)).toBe("Resume");
    expect(moveWords("Reorder", card, mFallback)).toBe("Moves it there");
  });
});

describe("taskAsks", () => {
  it("puts decisions in the card, the rest in the menu, and no close on a draft", () => {
    const draft = taskAsks(task({ state: "draft", actions: ["submit", "discard", "close"] }));
    expect(draft.primary).toEqual(["submit"]);
    expect(draft.others).toEqual(["discard"]);
    const live = taskAsks(
      task({ state: "building", actions: ["approve", "reject", "pause", "close"] }),
    );
    expect(live.primary).toEqual(["approve", "reject"]);
    expect(live.others).toEqual(["pause", "close"]);
  });
  it("shows the briefing only while the task waits on a person", () => {
    const brief = { headline: "Pick one", options: [] };
    expect(taskAsks(task({ brief }, { waitingOn: "person" })).briefing?.headline).toBe("Pick one");
    expect(taskAsks(task({ brief }, { waitingOn: "engine" })).briefing).toBeNull();
  });
  it("lists only questions owed or just answered", () => {
    const timeline = [
      { id: "q1", seq: 1, source: "message", kind: "question", state: "open", by: "p", text: "1?" },
      {
        id: "q2",
        seq: 2,
        source: "message",
        kind: "question",
        state: "answered",
        by: "p",
        text: "2?",
      },
    ];
    const rows = shownQuestions(task({ state: "intake", timeline, questions: [{ seq: 1 }] }));
    expect(rows.map((row) => row.question.seq)).toEqual([1]);
  });
});

describe("closing", () => {
  it("confirms each action that ends or redoes work before it is sent", () => {
    expect(["close", "discard", "stop", "retriage"].every(asksFirst)).toBe(true);
    expect(["pause", "resume", "retry", "first"].some(asksFirst)).toBe(false);
  });
  it("names a whole's unfinished parts before it is closed", () => {
    const whole = task(
      {},
      {
        parts: [
          { id: "p1", number: 8, title: "Open part", state: "building", lane: "in-work" },
          { id: "p2", number: 9, title: "Done part", state: "merged", lane: "completed" },
        ],
      },
    );
    const text = closeNoticeText(whole, mFallback);
    expect(text).toContain("#8 Open part");
    expect(text).not.toContain("#9");
  });
  it("names a whole's open parts on every way to close it, a move to Done included", () => {
    const whole = task(
      { state: "planned" },
      { parts: [{ id: "p1", number: 8, title: "Open part", state: "building", lane: "in-work" }] },
    );
    const fromMenu = actionConfirmMessage(whole, "close", null, mFallback);
    const fromMove = actionConfirmMessage(whole, "close", "Done", mFallback);
    expect(fromMenu).toContain("#8 Open part");
    expect(fromMove).toContain("Moving it to Done means this step.");
    expect(fromMove).toContain("#8 Open part");
    expect(closeReasonMessage(whole, mFallback)).toContain("#8 Open part");
    expect(actionConfirmMessage(whole, "retriage", "Triage", mFallback)).not.toContain("#8");
  });
  it("asks for the key when the health read failed", () => {
    expect(
      windowMinutesNow({ health: null, actor: "Ada", decision: "approve", requireKey: false }),
    ).toBeNull();
  });
  it("says a part of a whole here is refused, on every way to close it", () => {
    const part = task({}, { partOf: { id: "w", number: 12, title: "Sync", here: true } });
    expect(closeNoticeText(part, mFallback)).toContain("#12 Sync");
    expect(closeNoticeText(task({}), mFallback)).toBeNull();
    const refused =
      "This is a part of #12 Sync. The engine refuses this while the whole is worked on.";
    expect(actionConfirmMessage(part, "close", null, mFallback)).toContain(refused);
    expect(actionConfirmMessage(part, "close", "Done", mFallback)).toContain(refused);
    expect(closeReasonMessage(part, mFallback)).toContain(refused);
  });
});

describe("decisionMessage", () => {
  it("asks for the passphrase, or says how long the approvals window has left", () => {
    expect(decisionMessage(task({}), "approve", true, null, mFallback)).toContain("passphrase");
    expect(decisionMessage(task({}), "approve", false, 9, mFallback)).toContain("9 minutes left");
  });
  it("says a whole's decision covers its parts", () => {
    const whole = task({}, { parts: [{ id: "p1", number: 8, title: "Part", state: "building" }] });
    expect(decisionMessage(whole, "approve", true, null, mFallback)).toContain(
      "each of its 1 parts",
    );
  });
});

describe("sending", () => {
  it("sends nothing while paused, a request is out, or the connection can't act", () => {
    expect(actionsOpen({ allowed: true, busy: false, paused: false })).toBe(true);
    expect(actionsOpen({ allowed: true, busy: false, paused: true })).toBe(false);
    expect(actionsOpen({ allowed: true, busy: true, paused: false })).toBe(false);
    expect(actionsOpen({ allowed: false, busy: false, paused: false })).toBe(false);
  });
  it("keeps what to redo when a refusal asks again for only the key", () => {
    const card = task(
      {},
      { run: { id: "r1", state: "needs-decision", stage: "decision", candidate: "abc1234" } },
    ).card;
    const first = decisionInputs(
      ["Redo the tests"],
      { keyNeeded: false, notesNeeded: true },
      undefined,
    );
    expect(first).toEqual({ key: undefined, notes: "Redo the tests" });
    const reAsk = decisionInputs(["secret"], { keyNeeded: true, notesNeeded: false }, first.notes);
    const request = decisionRequest(card, "reject", {
      actor: "Ada",
      ...reAsk,
      notes: reAsk.notes!,
    });
    expect(request?.body).toMatchObject({ key: "secret", notes: "Redo the tests" });
  });
});
