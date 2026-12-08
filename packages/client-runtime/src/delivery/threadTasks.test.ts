import { describe, expect, it } from "vite-plus/test";
import {
  listedThreadTasks,
  newestTasksFirst,
  questionNeedsAttention,
  threadTasksPath,
} from "./threadTasks.ts";

describe("a conversation's tasks", () => {
  it("are read from every board by the conversation's origin, newest first", () => {
    expect(threadTasksPath("env a", "t/1")).toBe(
      "/api/tasks?origin=thread%3Aenv%20a%2Ft%2F1&set=all&limit=500",
    );
    const tasks = [{ number: 2 }, { number: 9 }, { number: 5 }];
    expect(newestTasksFirst(tasks).map((task) => task.number)).toEqual([9, 5, 2]);
    expect(tasks.map((task) => task.number)).toEqual([2, 9, 5]);
  });
  it("list only work in play, hiding approved and pr-open tasks unless one needs the person", () => {
    const task = (id: string, state: string, questions = 0) => ({
      id,
      lane: "review",
      state,
      questions,
    });
    const tasks = [
      task("running", "running"),
      task("approved", "approved"),
      task("pr-open", "pr-open"),
      task("asks", "pr-open", 1),
    ];
    expect(listedThreadTasks(tasks, (row) => row.questions > 0).map((row) => row.id)).toEqual([
      "asks",
      "running",
    ]);
  });
  it("count a question as needing the person while it waits, applies or keeps a reply", () => {
    const idle = { canReply: false, pending: false };
    expect(questionNeedsAttention({ canReply: true, pending: false }, undefined)).toBe(true);
    expect(questionNeedsAttention({ canReply: false, pending: true }, undefined)).toBe(true);
    expect(questionNeedsAttention(idle, undefined, true)).toBe(true);
    expect(questionNeedsAttention(idle, { text: "", option: "A", uncertain: false })).toBe(true);
    expect(questionNeedsAttention(idle, { text: "", option: null, uncertain: false })).toBe(false);
  });
});
