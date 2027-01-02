import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";
import {
  holdTaskAction,
  leaveTaskAction,
  liveTaskGate,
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
    r.set(answered, { busy: true, problem: "refused before" });
    settleTaskAction(r, "answered", false);
    expect(r.get(answered)).toEqual({ busy: false, problem: "refused before" });
    flush();
    // Released: nothing holds it, so the stale refusal goes with it.
    expect(r.get(answered)).toEqual({ busy: false, problem: null });

    const lost = taskActionStateAtom("lost");
    holdTaskAction(r, "lost");
    r.set(lost, { busy: true, problem: "It may have taken it" });
    settleTaskAction(r, "lost", true);
    flush();
    expect(r.get(lost)).toEqual({ busy: false, problem: "It may have taken it" });
    releaseTaskAction("lost");
  });
});

describe("the gate read at send time", () => {
  it("closes once the view is gone, the connection drops or permission goes", () => {
    const r = AtomRegistry.make();
    const permission = Atom.make(true);
    const connections = Atom.make<
      ReadonlyArray<{ readonly environmentId: string; readonly connectionState: string }>
    >([{ environmentId: "env", connectionState: "connected" }]);
    const view = { current: { mounted: true, paused: false } };
    const gate = () =>
      liveTaskGate(r, { environmentId: "env", permission, connections, view: view.current });
    expect(gate()).toEqual({ allowed: true, paused: false });
    view.current.paused = true;
    expect(gate()).toEqual({ allowed: true, paused: true });
    view.current = { mounted: false, paused: false };
    expect(gate().allowed).toBe(false);
    view.current.mounted = true;
    r.set(connections, [{ environmentId: "env", connectionState: "disconnected" }]);
    expect(gate().allowed).toBe(false);
    r.set(connections, [{ environmentId: "other", connectionState: "connected" }]);
    expect(gate().allowed).toBe(false);
    r.set(connections, [{ environmentId: "env", connectionState: "connected" }]);
    r.set(permission, false);
    expect(gate().allowed).toBe(false);
  });
});
