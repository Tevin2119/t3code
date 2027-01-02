import { deliveryFailureText, type TaskView } from "@t3tools/client-runtime/delivery/delivery";
import {
  CLOSE_REASON_LIMIT,
  isCloseReasonRefusal,
} from "@t3tools/client-runtime/delivery/delivery-board";
import type { MoveBoard } from "@t3tools/client-runtime/delivery/delivery-move";
import {
  answerRequest,
  boardChoiceStep,
  closeRequest,
  decisionRequest,
  moveRequest,
  moveStep,
  proposalRequest,
  relocateRequest,
  taskActionStep,
  type DecisionAction,
  type DeliveryRequest,
  type laneMoveChoices,
} from "@t3tools/client-runtime/delivery/task-actions";
import { msg } from "gt-i18n";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { MessageResolver } from "../../i18n/messages.ts";
import { holdTaskAction, settleTaskAction, taskActionStateAtom } from "./taskActionState.ts";
import {
  actionConfirmMessage,
  actionLabel,
  actionsOpen,
  asksFirst,
  closeReasonMessage,
  decisionInputs,
  decisionMessage,
  moveOutcomeWords,
  windowMinutesNow,
} from "./taskActions.logic.ts";

/** What one request to the engine came to; `unknown` is a connection lost before it answered. */
export type ActResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly unknown: boolean; readonly failure: unknown };

type Outcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: number | null; readonly why: string };

/** The native prompts the actions ask with: alerts, text prompts and the done toast. */
export interface TaskActionsUi {
  readonly confirmAlert: (input: {
    readonly title: string;
    readonly message: string;
    readonly confirmTitle: string;
    readonly destructive?: boolean;
  }) => Promise<boolean>;
  readonly prompt: (input: {
    readonly title: string;
    readonly initialValue: string;
    readonly confirmText: string;
  }) => Promise<string | undefined>;
  readonly promptSecrets: (input: {
    readonly title: string;
    readonly message: string;
    readonly fields: ReadonlyArray<{
      readonly label: string;
      readonly placeholder: string;
      readonly secure: boolean;
    }>;
    readonly confirmText: string;
  }) => Promise<ReadonlyArray<string> | undefined>;
  readonly done: (message: string) => void;
}

export interface TaskActionsEnv {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly stateKey: string;
  readonly task: TaskView;
  /** Read when each request is about to go, never from the render that offered it. */
  readonly gate: () => { readonly allowed: boolean; readonly paused: boolean };
  readonly m: MessageResolver;
  readonly ui: TaskActionsUi;
  readonly person: { readonly saved: () => string; readonly save: (name: string) => Promise<void> };
  readonly act: (request: DeliveryRequest) => Promise<ActResult>;
  /** A fresh `/api/health`, read when a decision opens; null when it fails. */
  readonly readHealth: () => Promise<unknown>;
  /**
   * The branch a move to `board` starts its work from: the board's own base, when its repository
   * lists it; else why it cannot move from here.
   */
  readonly moveBase: (
    board: MoveBoard,
  ) => Promise<{ readonly base: string } | { readonly problem: string }>;
  /** Reads the task and the board again, after every answer. */
  readonly afterSend: () => void;
  readonly onDiscarded: () => void;
}

const failureStatus = (failure: unknown): number | null =>
  typeof failure === "object" &&
  failure !== null &&
  "status" in failure &&
  typeof failure.status === "number"
    ? failure.status
    : null;

/**
 * web's task actions on a phone: each asks with native alerts and prompts, sends one request at a
 * time, and reads the task and the board again after. A refusal is kept on screen in the engine's
 * words until the next action; nothing is changed before the engine says.
 */
export function createTaskActions(env: TaskActionsEnv) {
  const { registry, task, m, ui } = env;
  const { card } = task;
  const stateAtom = taskActionStateAtom(env.stateKey);
  // One request at a time: a second press is dropped, as on web, since what it was pressed
  // against may be gone by the time the first returns. Nothing is sent while paused either,
  // whichever control asks.
  const closed = () => !actionsOpen({ ...env.gate(), busy: registry.get(stateAtom).busy });
  const setProblem = (next: string | null) =>
    registry.set(stateAtom, { ...registry.get(stateAtom), problem: next });

  const send = async (request: DeliveryRequest, done: string): Promise<Outcome> => {
    if (closed()) return { ok: false, status: null, why: "" };
    holdTaskAction(registry, env.stateKey);
    registry.set(stateAtom, { busy: true, problem: null });
    const result = await env.act(request);
    settleTaskAction(registry, env.stateKey, !result.ok && result.unknown);
    env.afterSend();
    if (result.ok) {
      ui.done(done);
      return { ok: true };
    }
    const why = result.unknown
      ? m(
          msg(
            "The connection dropped before the engine answered. It may have taken it; check the task before trying again.",
          ),
        )
      : deliveryFailureText(result.failure);
    setProblem(why);
    return { ok: false, status: failureStatus(result.failure), why };
  };

  /** web's person name: asked once and kept, since the engine records who did what. */
  const changePerson = async (): Promise<string | null> => {
    const name = (
      await ui.prompt({
        title: m(msg("Your name, as the engine records it")),
        initialValue: env.person.saved(),
        confirmText: m(msg({ context: "save a name" })`Save`),
      })
    )?.trim();
    if (!name) return null;
    await env.person.save(name);
    return name;
  };
  const person = async (): Promise<string | null> => {
    const saved = env.person.saved().trim();
    return saved !== "" ? saved : changePerson();
  };

  const sent = (action: string) => m(msg`${{ action: actionLabel(action, card, m) }}: sent.`);

  const closeWithReason = async (by: string) => {
    const values = await ui.promptSecrets({
      title: m(msg`Close without it being done: #${{ number: task.number }}`),
      message: closeReasonMessage(task, m),
      fields: [
        {
          label: m(msg("Why it is closed")),
          placeholder: m(msg("Why it is closed")),
          secure: false,
        },
      ],
      confirmText: m(msg("Close task")),
    });
    const reason = values?.[0]?.trim().slice(0, CLOSE_REASON_LIMIT);
    if (!reason) return;
    await send(closeRequest(card, by, reason), sent("close"));
  };

  /** `keptNotes`: what to redo, already written before the engine asked for the key. */
  const decide = async (
    decision: DecisionAction,
    by: string,
    requireKey = false,
    keptNotes?: string,
  ): Promise<void> => {
    const minutes = windowMinutesNow({
      health: requireKey ? null : await env.readHealth(),
      actor: by,
      decision,
      requireKey,
    });
    const keyNeeded = minutes === null;
    const notesNeeded = decision === "reject" && keptNotes === undefined;
    const label = actionLabel(decision, card, m);
    const title = `${label}: #${task.number}`;
    const message = decisionMessage(task, decision, keyNeeded, minutes, m);
    let key: string | undefined;
    let notes = keptNotes;
    if (!keyNeeded && !notesNeeded) {
      const confirmed = await ui.confirmAlert({ title, message, confirmTitle: label });
      if (!confirmed) return;
    } else {
      const values = await ui.promptSecrets({
        title,
        message,
        fields: [
          ...(keyNeeded
            ? [
                {
                  label: m(msg("Approval passphrase")),
                  placeholder: m(msg("Approval passphrase")),
                  secure: true,
                },
              ]
            : []),
          ...(notesNeeded
            ? [
                {
                  label: m(msg("What to redo")),
                  placeholder: m(msg("What to redo")),
                  secure: false,
                },
              ]
            : []),
        ],
        confirmText: label,
      });
      if (values === undefined) return;
      ({ key, notes } = decisionInputs(values, { keyNeeded, notesNeeded }, keptNotes));
      if (keyNeeded && !key)
        return setProblem(m(msg("The approval passphrase is needed for this.")));
      if (notesNeeded && !notes) return setProblem(m(msg("Say what is to be redone.")));
    }
    const request = decisionRequest(card, decision, {
      actor: by,
      ...(key === undefined ? {} : { key }),
      ...(notes ? { notes } : {}),
    });
    if (request === null) return setProblem(m(msg("There is no run to decide.")));
    const outcome = await send(request, sent(decision));
    // The window closed meanwhile: the engine asks for the key, so it is asked for.
    if (!outcome.ok && outcome.status === 403 && key === undefined)
      await decide(decision, by, true, notes);
  };

  /** Takes an action as web's `run` does; `confirmed` when a move already asked. */
  const run = async (action: string, confirmed = false) => {
    if (closed()) return;
    const by = await person();
    if (by === null) return;
    const step = taskActionStep(card, action, by);
    if (step.kind === "none") return;
    if (step.kind === "decision") return decide(step.decision, by);
    if (step.kind === "close-reason") return closeWithReason(by);
    if (!confirmed && asksFirst(action)) {
      const ok = await ui.confirmAlert({
        title: `${actionLabel(action, card, m)}: #${task.number}`,
        message: actionConfirmMessage(task, action, null, m),
        confirmTitle: actionLabel(action, card, m),
        destructive: action === "close" || action === "discard",
      });
      if (!ok) return;
    }
    const outcome = await send(step.request, sent(action));
    if (outcome.ok && action === "discard") return env.onDiscarded();
    // A close the engine wants a reason for asks for it, as web reopens its reason dialog.
    if (!outcome.ok && action === "close" && isCloseReasonRefusal(outcome.why)) {
      setProblem(null);
      await closeWithReason(by);
    }
  };

  const moveTo = async (choice: ReturnType<typeof laneMoveChoices>[number], laneTitle: string) => {
    if (closed()) return;
    const step = moveStep(card, choice.intent);
    if (step.kind === "refused") return setProblem(step.why);
    if (step.kind === "action") {
      if (step.confirm) {
        const ok = await ui.confirmAlert({
          title: `${actionLabel(step.action, card, m)}: #${task.number}`,
          message: actionConfirmMessage(task, step.action, laneTitle, m),
          confirmTitle: actionLabel(step.action, card, m),
          destructive: step.action === "close",
        });
        if (!ok) return;
      }
      return run(step.action, step.confirm);
    }
    const by = await person();
    if (by === null) return;
    await send(
      moveRequest(card, choice.target, null, by),
      m(msg`Moved to ${{ lane: laneTitle }}.`),
    );
  };

  const answer = async (
    seq: number,
    reply: { readonly text: string } | { readonly option: string },
  ) => {
    if (closed()) return;
    const by = await person();
    if (by === null) return;
    await send(answerRequest(task, seq, by, reply), m(msg`Answer to Q${{ seq }} sent.`));
  };

  const settleProposal = async (seq: number | null, accept: boolean) => {
    if (closed()) return;
    const by = await person();
    if (by === null) return;
    await send(
      proposalRequest(task, seq, accept, by),
      accept ? m(msg("Change confirmed.")) : m(msg("Change declined.")),
    );
  };

  /** web's Board menu: a board done here places the task; one done elsewhere moves its work. */
  const chooseBoard = async (
    id: string | null,
    title: string,
    boards: ReadonlyArray<MoveBoard>,
  ) => {
    if (closed()) return;
    const by = await person();
    if (by === null) return;
    const step = boardChoiceStep(task, id, boards, by);
    if (step.kind === "here") return;
    if (step.kind === "place") {
      await send(step.request, m(msg`Moved to ${{ lane: title }}.`));
      return;
    }
    if (step.board === null) return setProblem(m(msg("That board is no longer listed.")));
    // Reading the refs can take a while: the task is busy meanwhile, so a second choice waits.
    if (closed()) return;
    holdTaskAction(registry, env.stateKey);
    registry.set(stateAtom, { busy: true, problem: null });
    let found: Awaited<ReturnType<TaskActionsEnv["moveBase"]>>;
    try {
      found = await env.moveBase(step.board);
    } finally {
      settleTaskAction(registry, env.stateKey, false);
    }
    if ("problem" in found) return setProblem(found.problem);
    const to = step.board.target ? (step.board.target.title ?? step.board.target.repository) : null;
    const from = task.target ? (task.target.title ?? task.target.repository) : null;
    const ok = await ui.confirmAlert({
      title: m(msg`Move #${{ number: task.number }} to ${{ board: title }}`),
      message: [
        moveOutcomeWords({ isDraft: task.isDraft, to, from }, m),
        m(msg`Its work starts from ${{ base: found.base }}.`),
      ].join("\n\n"),
      confirmTitle: m(msg({ context: "confirm moving a task to another board" })`Move`),
    });
    if (!ok) return;
    await send(
      relocateRequest(task, { board: step.board.id, base: found.base, by }),
      m(msg`Moved to ${{ lane: title }}.`),
    );
  };

  return {
    run: (action: string) => run(action),
    chooseBoard,
    moveTo,
    answer,
    settleProposal,
    changePerson,
  };
}
