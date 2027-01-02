import { parseTask } from "@t3tools/client-runtime/delivery/delivery";
import type { DeliveryRequest } from "@t3tools/client-runtime/delivery/task-actions";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import { type ActResult, createTaskActions, type TaskActionsUi } from "./taskActionsController.ts";
import { releaseTaskAction, taskActionStateAtom } from "./taskActionState.ts";

const OPEN_WINDOW = {
  approvalWindow: { open: true, windows: [{ by: "Sam", expiresAt: "2999-01-01T00:00:00Z" }] },
};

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
  readonly task?: Record<string, unknown>;
  readonly base?: { readonly base: string } | { readonly problem: string };
  readonly moveBase?: () => Promise<{ readonly base: string } | { readonly problem: string }>;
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
  const confirmed: Array<string> = [];
  const ui: TaskActionsUi = {
    confirmAlert: async (request) => {
      confirmed.push(request.message);
      return (input.confirm ?? (() => true))();
    },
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
    task: parseTask({
      id: "t1",
      number: 7,
      title: "Task",
      ...input.task,
      card: { id: "t1", ...input.card },
    })!,
    gate: () => gate,
    m: mSource,
    ui,
    person: { saved: () => "Sam", save: async () => {} },
    act: async (request) => {
      sent.push(request);
      busyWhileOut.push(registry.get(taskActionStateAtom(input.key)).busy);
      return answers.shift() ?? { ok: true };
    },
    readHealth: async () => input.health ?? null,
    moveBase: input.moveBase ?? (async () => input.base ?? { base: "main" }),
    afterSend: () => {
      refreshed += 1;
    },
    onDiscarded: () => {},
  });
  const state = () => registry.get(taskActionStateAtom(input.key));
  return {
    actions,
    gate,
    sent,
    busyWhileOut,
    refreshed: () => refreshed,
    asked,
    done,
    state,
    confirmed,
  };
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
  describe("moving to another board", () => {
    const boards = [
      { id: "here", title: "Here", target: null },
      {
        id: "other",
        title: "Other",
        target: {
          repository: "repo-b",
          base: "main",
          title: "Repo B",
          path: null,
          ok: true,
          problem: null,
        },
      },
    ];
    const inRepoA = {
      workflow: "code",
      target: { repository: "repo-a", title: "Repo A" },
    };
    it("places a task on a board without asking, and does nothing for its own board", async () => {
      const h = harness({ key: "place", card: { set: "here" }, task: inRepoA });
      await h.actions.chooseBoard("here", "Here", boards);
      await h.actions.chooseBoard(null, "Not on a board", boards);
      expect(h.sent).toEqual([{ path: "/api/tasks/t1/board", body: { board: null, by: "Sam" } }]);
      expect(h.confirmed).toEqual([]);
    });
    it("confirms a move to another repository and sends it from the board's base", async () => {
      const h = harness({ key: "relocate", card: { set: "here" }, task: inRepoA });
      await h.actions.chooseBoard("other", "Other", boards);
      expect(h.confirmed[0]).toContain("It will be done in Repo B and goes back to triage.");
      expect(h.confirmed[0]).toContain("Its work starts from main.");
      expect(h.sent).toEqual([
        {
          path: "/api/tasks/t1/relocate",
          body: { board: "other", base: "main", by: "Sam" },
        },
      ]);
    });
    it("holds the task busy while it reads the refs, so a second choice starts nothing", async () => {
      let reads = 0;
      let answer: (found: { readonly base: string }) => void = () => {};
      const h = harness({
        key: "reading-refs",
        card: { set: "here" },
        task: inRepoA,
        moveBase: () => {
          reads += 1;
          return new Promise((resolve) => {
            answer = resolve;
          });
        },
      });
      const first = h.actions.chooseBoard("other", "Other", boards);
      await Promise.resolve();
      await Promise.resolve();
      expect(h.state().busy).toBe(true);
      await h.actions.chooseBoard("other", "Other", boards);
      expect(reads).toBe(1);
      answer({ base: "main" });
      await first;
      expect(h.state().busy).toBe(false);
      expect(h.sent).toHaveLength(1);
      releaseTaskAction("reading-refs");
    });
    it("sends nothing when the move is cancelled at its confirmation", async () => {
      const h = harness({
        key: "cancelled",
        card: { set: "here" },
        task: inRepoA,
        confirm: () => false,
      });
      await h.actions.chooseBoard("other", "Other", boards);
      expect(h.confirmed).toHaveLength(1);
      expect(h.sent).toEqual([]);
      expect(h.state()).toEqual({ busy: false, problem: null });
    });
    it("says why it cannot move when the base branch is missing, and sends nothing", async () => {
      const h = harness({
        key: "missing",
        card: { set: "here" },
        task: inRepoA,
        base: { problem: "The base is missing" },
      });
      await h.actions.chooseBoard("other", "Other", boards);
      expect(h.sent).toEqual([]);
      expect(h.state().problem).toBe("The base is missing");
    });
  });
});
