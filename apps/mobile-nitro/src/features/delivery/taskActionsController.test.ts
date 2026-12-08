import { parseTask } from "@t3tools/client-runtime/delivery/delivery";
import type { DeliveryRequest } from "@t3tools/client-runtime/delivery/task-actions";
import { AtomRegistry } from "effect/reactivity";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import { type ActResult, createTaskActions, type TaskActionsUi } from "./taskActionsController.ts";
import { releaseTaskAction, taskActionStateAtom } from "./taskActionState.ts";

const OPEN_WINDOW = {
  approvalWindow: { open: true, windows: [{ by: "Sam", expiresAt: "2999-01-01T00:00:00Z" }] },
};

const task = (card: Record<string, unknown> = {}) =>
  parseTask({ id: "t1", number: 7, title: "Task", card: { id: "t1", ...card } })!;

/**
 * The hook's flow with its native prompts and transport replaced: each prompt answers from a
 * queue, and every request the engine would get is recorded with the gate as it stood then.
 */
function harness(input: {
  readonly key: string;
  readonly card?: Record<string, unknown>;
  readonly prompts?: Array<ReadonlyArray<string> | undefined>;
  readonly confirm?: () => boolean;
  readonly answers?: Array<ActResult>;
  readonly health?: unknown;
}) {
  const registry = AtomRegistry.make();
  const gate = { allowed: true, paused: false };
  const sent: Array<DeliveryRequest> = [];
  const busyWhileOut: Array<boolean> = [];
  let refreshed = 0;
  const asked: Array<ReadonlyArray<string>> = [];
  const done: Array<string> = [];
  const prompts = [...(input.prompts ?? [])];
  const answers = [...(input.answers ?? [])];
  const ui: TaskActionsUi = {
    confirmAlert: async () => (input.confirm ?? (() => true))(),
    prompt: async () => "Sam",
    promptSecrets: async (request) => {
      asked.push(request.fields.map((field) => field.label));
      return prompts.shift();
    },
    done: (message) => done.push(message),
  };
  const actions = createTaskActions({
    registry,
    stateKey: input.key,
    task: task(input.card),
    gate: () => gate,
    m: mFallback,
    ui,
    person: { saved: () => "Sam", save: async () => {} },
    act: async (request) => {
      sent.push(request);
      busyWhileOut.push(registry.get(taskActionStateAtom(input.key)).busy);
      return answers.shift() ?? { ok: true };
    },
    readHealth: async () => input.health ?? null,
    afterSend: () => {
      refreshed += 1;
    },
    onDiscarded: () => {},
  });
  const state = () => registry.get(taskActionStateAtom(input.key));
  return { actions, gate, sent, busyWhileOut, refreshed: () => refreshed, asked, done, state };
}

const refused = (status: number, detail: string): ActResult => ({
  ok: false,
  unknown: false,
  failure: { _tag: "DeliveryError", reason: "refused", status, detail },
});

describe("useTaskActions' flow", () => {
  it("reads the gate when it sends, so a pause during the prompt stops the request", async () => {
    const h = harness({ key: "gate" });
    const pending = h.actions.run("pause");
    h.gate.paused = true;
    await pending;
    expect(h.sent).toEqual([]);
    h.gate.paused = false;
    await h.actions.run("pause");
    expect(h.sent.map((request) => request.path)).toEqual(["/api/tasks/t1/control"]);
    expect(h.done).toEqual(["Pause: sent."]);
  });
  it("holds the task busy while a request is out, and reads it again after every answer", async () => {
    const h = harness({ key: "busy", answers: [{ ok: true }, refused(409, "task is closed")] });
    await h.actions.run("pause");
    await h.actions.run("resume");
    expect(h.busyWhileOut).toEqual([true, true]);
    expect(h.state().busy).toBe(false);
    expect(h.refreshed()).toBe(2);
    releaseTaskAction("busy");
  });
  it("drops a second press while the first request is out", async () => {
    const h = harness({ key: "twice" });
    const first = h.actions.run("pause");
    const second = h.actions.run("pause");
    await Promise.all([first, second]);
    expect(h.sent).toHaveLength(1);
    releaseTaskAction("twice");
  });
  it("sends nothing once permission is gone, even from an action offered before", async () => {
    let asked = false;
    const h = harness({
      key: "permission",
      confirm: () => {
        asked = true;
        h.gate.allowed = false;
        return true;
      },
    });
    await h.actions.run("discard");
    expect(asked).toBe(true);
    expect(h.sent).toEqual([]);
  });
  it("keeps what to redo when the window closed and the engine asks for the key", async () => {
    const h = harness({
      key: "reask",
      card: { run: { id: "r1", candidate: "abc" } },
      health: OPEN_WINDOW,
      prompts: [["Fix the tests"], ["secret"]],
      answers: [refused(403, "approval key required")],
    });
    await h.actions.run("reject");
    expect(h.asked).toEqual([["What to redo"], ["Approval passphrase"]]);
    expect(h.sent.map((request) => request.body)).toEqual([
      { decision: "reject", candidate: "abc", actor: "Sam", notes: "Fix the tests" },
      { decision: "reject", candidate: "abc", actor: "Sam", key: "secret", notes: "Fix the tests" },
    ]);
    expect(h.state()).toEqual({ busy: false, problem: null });
    releaseTaskAction("reask");
  });
  it("keeps a refusal in the engine's words, and a lost answer for a screen opened later", async () => {
    const h = harness({
      key: "lost",
      answers: [refused(409, "task is closed"), { ok: false, unknown: true, failure: null }],
    });
    await h.actions.run("pause");
    expect(h.state().problem).toContain("task is closed");
    await h.actions.run("resume");
    expect(h.state().problem).toContain("It may have taken it");
    expect(h.done).toEqual([]);
    releaseTaskAction("lost");
  });
});
