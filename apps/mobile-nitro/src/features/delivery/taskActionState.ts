import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

export interface TaskActionState {
  /** A request is out: a second one is not sent until it returns. */
  readonly busy: boolean;
  /** The last action's refusal or lost answer, kept until the next action. */
  readonly problem: string | null;
}

/**
 * Each task's action state, kept outside its screen: the screen's task view unmounts while the
 * connection is down, and an answer that returns then must still be shown, and still hold back a
 * second request.
 */
export const taskActionStateAtom = Atom.family((key: string) =>
  Atom.make<TaskActionState>({ busy: false, problem: null }).pipe(
    Atom.keepAlive,
    Atom.withLabel(`nitro:delivery-task-action:${key}`),
  ),
);

export const taskActionKey = (environmentId: EnvironmentId, taskId: string) =>
  JSON.stringify([environmentId, taskId]);
