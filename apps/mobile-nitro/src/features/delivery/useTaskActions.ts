import { useAtomValue } from "@effect/atom-react";
import {
  deliveryFailureText,
  deliveryRequestBody,
  type TaskView,
} from "@t3tools/client-runtime/delivery/delivery";
import {
  CLOSE_REASON_LIMIT,
  isCloseReasonRefusal,
} from "@t3tools/client-runtime/delivery/delivery-board";
import {
  answerRequest,
  closeRequest,
  decisionRequest,
  moveRequest,
  moveStep,
  proposalRequest,
  taskActionStep,
  type DecisionAction,
  type DeliveryRequest,
  type laneMoveChoices,
} from "@t3tools/client-runtime/delivery/task-actions";
import {
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { DeliveryPath, EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useMessages } from "../../i18n/messages.ts";
import { deliveryEnvironment } from "../../state/delivery.ts";
import { readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { confirmAlert, hideToast, prompt, promptSecrets, showToast } from "../../ui/uikit.ts";
import { boardLanesPath, chosenBoardSet } from "./board.logic.ts";
import {
  holdTaskAction,
  releaseTaskAction,
  taskActionKey,
  taskActionStateAtom,
} from "./taskActionState.ts";
import {
  actionConfirmMessage,
  actionLabel,
  actionsOpen,
  asksFirst,
  closeReasonMessage,
  decisionInputs,
  decisionMessage,
  windowMinutesNow,
} from "./taskActions.logic.ts";

type Outcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: number | null; readonly why: string };

const DONE_TOAST_MS = 3_000;
// Failures are shown on the task in the engine's words; a passphrase request is never logged.
const QUIET = { reportFailure: false, reportDefect: false } as const;
let doneTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * web's useTaskActions on a phone: each action asks with Nitro's native alerts and prompts, sends
 * one request at a time, and reads the task and the board again after. A refusal is kept on
 * screen in the engine's words until the next action; nothing is changed before the engine says.
 */
export function useTaskActions(input: {
  readonly environmentId: EnvironmentId;
  readonly task: TaskView;
  readonly onDone: () => void;
  readonly onDiscarded: () => void;
  /** The task's read is failing: what is shown may be stale, so nothing is sent, as on web. */
  readonly paused: boolean;
}) {
  const m = useMessages();
  const { environmentId, task } = input;
  const { card } = task;
  const allowed = useAtomValue(deliveryEnvironment.act.permissionAtom(environmentId));
  const stateKey = taskActionKey(environmentId, task.id);
  const stateAtom = taskActionStateAtom(stateKey);
  const { busy, problem } = useAtomValue(stateAtom);
  // One request at a time: a second press is dropped, as on web, since what it was pressed
  // against may be gone by the time the first returns. Nothing is sent while paused either,
  // whichever control asks.
  const closed = () =>
    !actionsOpen({ allowed, busy: appAtomRegistry.get(stateAtom).busy, paused: input.paused });
  const setBusy = (next: boolean) =>
    appAtomRegistry.set(stateAtom, { ...appAtomRegistry.get(stateAtom), busy: next });
  const setProblem = (next: string | null) =>
    appAtomRegistry.set(stateAtom, { ...appAtomRegistry.get(stateAtom), problem: next });

  const refreshReads = () => {
    input.onDone();
    // The board this environment shows, so a card the action moved is where the engine put it.
    const set = chosenBoardSet(readPreferences().deliveryBoardChoices, environmentId, null);
    appAtomRegistry.refresh(
      deliveryEnvironment.read({
        environmentId,
        input: { path: boardLanesPath(set) as DeliveryPath },
      }),
    );
  };

  const send = async (request: DeliveryRequest, done: string): Promise<Outcome> => {
    if (closed()) return { ok: false, status: null, why: "" };
    holdTaskAction(appAtomRegistry, stateKey);
    appAtomRegistry.set(stateAtom, { busy: true, problem: null });
    const result = await runAtomCommand(
      appAtomRegistry,
      deliveryEnvironment.act,
      {
        environmentId,
        input: { path: request.path as never, body: deliveryRequestBody(request.body) },
      },
      QUIET,
    );
    setBusy(false);
    refreshReads();
    const unknown = result._tag !== "Success" && isAtomCommandOutcomeUnknown(result);
    // Only a lost answer is kept for a screen opened later; the open screen holds the rest.
    if (!unknown) releaseTaskAction(stateKey);
    if (result._tag === "Success") {
      clearTimeout(doneTimer);
      showToast({
        message: done,
        actionTitle: "",
        onAction: () => {},
        onDismiss: () => clearTimeout(doneTimer),
      });
      doneTimer = setTimeout(hideToast, DONE_TOAST_MS);
      return { ok: true };
    }
    const failure = squashAtomCommandFailure(result);
    const why = unknown
      ? m(
          msg(
            "The connection dropped before the engine answered. It may have taken it; check the task before trying again.",
          ),
        )
      : deliveryFailureText(failure);
    setProblem(why);
    const status =
      typeof failure === "object" &&
      failure !== null &&
      "status" in failure &&
      typeof failure.status === "number"
        ? failure.status
        : null;
    return { ok: false, status, why };
  };

  /** web's person name: asked once and kept, since the engine records who did what. */
  const person = async (): Promise<string | null> => {
    const saved = readPreferences().deliveryPerson.trim();
    if (saved !== "") return saved;
    return changePerson();
  };
  const changePerson = async (): Promise<string | null> => {
    const name = (
      await prompt({
        title: m(msg("Your name, as the engine records it")),
        initialValue: readPreferences().deliveryPerson,
        confirmText: m(msg({ context: "save a name" })`Save`),
      })
    )?.trim();
    if (!name) return null;
    await savePreferences({ deliveryPerson: name });
    return name;
  };

  const sent = (action: string) => m(msg`${{ action: actionLabel(action, card, m) }}: sent.`);

  const closeWithReason = async (by: string) => {
    const values = await promptSecrets({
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

  /** A fresh `/api/health`, read when a decision opens; null when it fails. */
  const readHealth = async (): Promise<unknown> => {
    const result = await runAtomCommand(
      appAtomRegistry,
      deliveryEnvironment.fetch,
      { environmentId, input: { path: "/api/health" as DeliveryPath } },
      QUIET,
    );
    return result._tag === "Success" ? result.value.body : null;
  };

  /** `keptNotes`: what to redo, already written before the engine asked for the key. */
  const decide = async (
    decision: DecisionAction,
    by: string,
    requireKey = false,
    keptNotes?: string,
  ): Promise<void> => {
    const minutes = windowMinutesNow({
      health: requireKey ? null : await readHealth(),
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
      const confirmed = await confirmAlert({ title, message, confirmTitle: label });
      if (!confirmed) return;
    } else {
      const values = await promptSecrets({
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
      const ok = await confirmAlert({
        title: `${actionLabel(action, card, m)}: #${task.number}`,
        message: actionConfirmMessage(task, action, null, m),
        confirmTitle: actionLabel(action, card, m),
        destructive: action === "close" || action === "discard",
      });
      if (!ok) return;
    }
    const outcome = await send(step.request, sent(action));
    if (outcome.ok && action === "discard") return input.onDiscarded();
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
        const ok = await confirmAlert({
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

  return {
    allowed,
    busy,
    problem,
    run: (action: string) => void run(action),
    moveTo: (choice: ReturnType<typeof laneMoveChoices>[number], laneTitle: string) =>
      void moveTo(choice, laneTitle),
    answer: (seq: number, reply: { readonly text: string } | { readonly option: string }) =>
      void answer(seq, reply),
    settleProposal: (seq: number | null, accept: boolean) => void settleProposal(seq, accept),
    changePerson: () => void changePerson(),
  };
}
