import { useAtomValue } from "@effect/atom-react";
import { deliveryRequestBody, type TaskView } from "@t3tools/client-runtime/delivery/delivery";
import type { laneMoveChoices } from "@t3tools/client-runtime/delivery/task-actions";
import {
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { DeliveryPath, EnvironmentId } from "@t3tools/contracts";
import { useEffect, useRef } from "react";
import { useMessages } from "../../i18n/messages.ts";
import { deliveryEnvironment } from "../../state/delivery.ts";
import { readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { confirmAlert, prompt, promptSecrets, showToast } from "../../ui/uikit.ts";
import { boardLanesPath, chosenBoardSet } from "./board.logic.ts";
import { type ActResult, createTaskActions, type TaskActionsUi } from "./taskActionsController.ts";
import {
  liveTaskGate,
  taskActionKey,
  taskActionStateAtom,
  type TaskActionView,
} from "./taskActionState.ts";

const DONE_TOAST_MS = 3_000;
// Failures are shown on the task in the engine's words; a passphrase request is never logged.
const QUIET = { reportFailure: false, reportDefect: false } as const;
let doneTimer: ReturnType<typeof setTimeout> | undefined;
let dismissDone: (() => void) | undefined;

/** The done toast, closed by its own disposer so it never closes another feature's toast. */
function showDone(message: string) {
  clearTimeout(doneTimer);
  dismissDone?.();
  const dismiss = showToast({
    message,
    actionTitle: "",
    onAction: () => {},
    onDismiss: () => clearTimeout(doneTimer),
  });
  dismissDone = dismiss;
  doneTimer = setTimeout(dismiss, DONE_TOAST_MS);
}

const NATIVE_UI: TaskActionsUi = { confirmAlert, prompt, promptSecrets, done: showDone };

/** web's useTaskActions on a phone; the flow itself is `createTaskActions`. */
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
  const permissionAtom = deliveryEnvironment.act.permissionAtom(environmentId);
  const allowed = useAtomValue(permissionAtom);
  const stateKey = taskActionKey(environmentId, task.id);
  const { busy, problem } = useAtomValue(taskActionStateAtom(stateKey));
  const view = useRef<TaskActionView>({ mounted: true, paused: input.paused });
  // The gate reads these when it sends, after prompts the render that offered the action never sees.
  useEffect(() => {
    view.current.paused = input.paused;
  }, [input.paused]);
  useEffect(() => {
    view.current.mounted = true;
    return () => {
      view.current.mounted = false;
    };
  }, []);

  const act = async (request: {
    readonly path: string;
    readonly body: unknown;
  }): Promise<ActResult> => {
    const result = await runAtomCommand(
      appAtomRegistry,
      deliveryEnvironment.act,
      {
        environmentId,
        input: { path: request.path as never, body: deliveryRequestBody(request.body) },
      },
      QUIET,
    );
    if (result._tag === "Success") return { ok: true };
    return {
      ok: false,
      unknown: isAtomCommandOutcomeUnknown(result),
      failure: squashAtomCommandFailure(result),
    };
  };

  const actions = createTaskActions({
    registry: appAtomRegistry,
    stateKey,
    task,
    gate: () =>
      liveTaskGate(appAtomRegistry, {
        environmentId,
        permission: permissionAtom,
        connections: workspaceConnections.environmentsAtom,
        view: view.current,
      }),
    m,
    ui: NATIVE_UI,
    person: {
      saved: () => readPreferences().deliveryPerson,
      save: (name) => savePreferences({ deliveryPerson: name }),
    },
    act,
    readHealth: async () => {
      const result = await runAtomCommand(
        appAtomRegistry,
        deliveryEnvironment.fetch,
        { environmentId, input: { path: "/api/health" as DeliveryPath } },
        QUIET,
      );
      return result._tag === "Success" ? result.value.body : null;
    },
    afterSend: () => {
      input.onDone();
      // The board this environment shows, so a card the action moved is where the engine put it.
      const set = chosenBoardSet(readPreferences().deliveryBoardChoices, environmentId, null);
      appAtomRegistry.refresh(
        deliveryEnvironment.read({
          environmentId,
          input: { path: boardLanesPath(set) as DeliveryPath },
        }),
      );
    },
    onDiscarded: input.onDiscarded,
  });

  return {
    allowed,
    busy,
    problem,
    run: (action: string) => void actions.run(action),
    moveTo: (choice: ReturnType<typeof laneMoveChoices>[number], laneTitle: string) =>
      void actions.moveTo(choice, laneTitle),
    answer: (seq: number, reply: { readonly text: string } | { readonly option: string }) =>
      void actions.answer(seq, reply),
    settleProposal: (seq: number | null, accept: boolean) =>
      void actions.settleProposal(seq, accept),
    changePerson: () => void actions.changePerson(),
  };
}
