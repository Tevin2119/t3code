import { parseTask } from "@t3tools/client-runtime/delivery/delivery";
import { threadQuestionKey } from "@t3tools/client-runtime/delivery/thread-tasks";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import {
  panelQuestions,
  prunedClearedQuestions,
  threadTasksSummary,
  threadTaskTag,
  waitingQuestionCount,
} from "./threadTasks.logic.ts";

const question = (seq: number, state: string) => ({
  id: `q${seq}`,
  source: "message",
  kind: "question",
  seq,
  state,
  text: `Question ${seq}`,
});

describe("the thread's task panel", () => {
  it("tags a task in a word or two, falling back to the board lane's name", () => {
    expect(threadTaskTag("human-review", mFallback)).toBe("Sign-off");
    expect(threadTaskTag("pull-request", mFallback)).toBe("PR open");
    expect(threadTaskTag("implementation", mFallback)).toBe("In work");
    expect(threadTaskTag("", mFallback)).toBe("Task");
  });
  it("shows only the questions still waiting, less those cleared", () => {
    const task = parseTask({
      id: "t1",
      state: "intake",
      card: { id: "t1" },
      questions: [{ seq: 1 }, { seq: 3 }],
      timeline: [question(1, "open"), question(2, "answered"), question(3, "open")],
    })!;
    const cleared = new Set([threadQuestionKey("env", "t1", 3)]);
    expect(panelQuestions("env", task, cleared).map((row) => row.question.seq)).toEqual([1]);
    expect(panelQuestions("other", task, cleared).map((row) => row.question.seq)).toEqual([1, 3]);
  });
  it("counts only cleared questions still open, so an answer elsewhere keeps the rest", () => {
    const record = (open: ReadonlyArray<number>) =>
      parseTask({
        id: "a",
        state: "intake",
        card: { id: "a" },
        questions: open.map((seq) => ({ seq })),
        timeline: [question(1, open.includes(1) ? "open" : "answered"), question(2, "open")],
      })!;
    const cards = [
      { id: "a", questions: 2 },
      { id: "b", questions: 3 },
    ];
    const cleared = new Set([threadQuestionKey("env", "a", 1)]);
    const both = new Map([["a", record([1, 2])]]);
    expect(waitingQuestionCount("env", cards, both, cleared)).toBe(4);
    // Q1 is answered elsewhere: Q2 still waits, and the unread task counts what the list says.
    const answered = new Map([["a", record([2])]]);
    expect(waitingQuestionCount("env", [{ id: "a", questions: 1 }], answered, cleared)).toBe(1);
    expect(waitingQuestionCount("env", cards, new Map(), cleared)).toBe(5);
  });
  it("prunes cleared keys whose question closed, keeping those on tasks not read here", () => {
    const task = parseTask({
      id: "a",
      state: "intake",
      card: { id: "a" },
      questions: [{ seq: 2 }],
      timeline: [question(1, "answered"), question(2, "open")],
    })!;
    const cleared = new Set([
      threadQuestionKey("env", "a", 1),
      threadQuestionKey("env", "a", 2),
      threadQuestionKey("env", "elsewhere", 1),
      threadQuestionKey("other", "a", 1),
    ]);
    expect([...prunedClearedQuestions("env", new Map([["a", task]]), cleared)]).toEqual([
      threadQuestionKey("env", "a", 2),
      threadQuestionKey("env", "elsewhere", 1),
      threadQuestionKey("other", "a", 1),
    ]);
  });
  it("names the newest task alone, else how many, after the questions waiting", () => {
    expect(threadTasksSummary([{ number: 12 }], 0, mFallback)).toBe("Task #12");
    expect(threadTasksSummary([{ number: 12 }, { number: 4 }], 1, mFallback)).toBe(
      "1 question · 2 tasks",
    );
  });
});
