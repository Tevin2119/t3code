import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import {
  holdTaskAction,
  leaveTaskAction,
  releaseTaskAction,
  settleTaskAction,
  taskActionStateAtom,
} from "./taskActionState.ts";

/** A registry whose node removals run when flushed, so a test can see what is let go. */
function registry() {
  const queue: Array<() => void> = [];
  const r = AtomRegistry.make({
    scheduleTask: (task) => {
      queue.push(task);
      return () => {};
    },
  });
  const flush = () => {
    while (queue.length > 0) queue.shift()!();
  };
  return { r, flush };
}

describe("a task's action state", () => {
  it("is let go when its screen closes idle, so a refusal does not outlive it", () => {
    const { r, flush } = registry();
    const atom = taskActionStateAtom("idle");
    holdTaskAction(r, "idle");
    r.set(atom, { busy: false, problem: "Refused" });
    flush();
    expect(r.get(atom).problem).toBe("Refused");
    leaveTaskAction(r, "idle");
    flush();
    expect(r.get(atom)).toEqual({ busy: false, problem: null });
  });
  it("is kept while a request is out, and a lost answer until it is seen", () => {
    const { r, flush } = registry();
    const atom = taskActionStateAtom("out");
    holdTaskAction(r, "out");
    r.set(atom, { busy: true, problem: null });
    leaveTaskAction(r, "out");
    flush();
    r.set(atom, { busy: false, problem: "It may have taken it" });
    flush();
    expect(r.get(atom).problem).toBe("It may have taken it");
    leaveTaskAction(r, "out");
    flush();
    expect(r.get(atom).problem).toBeNull();
    releaseTaskAction("out");
  });
});

describe("settling a task's request", () => {
  it("frees the task, and lets its state go unless the answer was lost", () => {
    const { r, flush } = registry();
    const answered = taskActionStateAtom("answered");
    holdTaskAction(r, "answered");
    r.set(answered, { busy: true, problem: null });
    settleTaskAction(r, "answered", false);
    expect(r.get(answered).busy).toBe(false);
    flush();
    expect(r.get(answered)).toEqual({ busy: false, problem: null });

    const lost = taskActionStateAtom("lost");
    holdTaskAction(r, "lost");
    r.set(lost, { busy: true, problem: null });
    settleTaskAction(r, "lost", true);
    r.set(lost, { ...r.get(lost), problem: "It may have taken it" });
    flush();
    expect(r.get(lost)).toEqual({ busy: false, problem: "It may have taken it" });
    releaseTaskAction("lost");
  });
});
