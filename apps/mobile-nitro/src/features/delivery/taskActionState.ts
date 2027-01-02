import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

export interface TaskActionState {
  /** A request is out: a second one is not sent until it returns. */
  readonly busy: boolean;
  /** The last action's refusal or lost answer, kept until the next action. */
  readonly problem: string | null;
}

/**
 * Each task's action state, kept while its screen is open or a request is out. The task view
 * unmounts while the connection is down, so a request out then holds the state until it returns.
 */
export const taskActionStateAtom = Atom.family((key: string) =>
  Atom.make<TaskActionState>({ busy: false, problem: null }).pipe(
    Atom.withLabel(`nitro:delivery-task-action:${key}`),
  ),
);

export const taskActionKey = (environmentId: EnvironmentId, taskId: string) =>
  JSON.stringify([environmentId, taskId]);

const holds = new Map<string, () => void>();

/** Keeps a task's action state while nothing shows it: a request is out, or its answer unseen. */
export function holdTaskAction(registry: AtomRegistry.AtomRegistry, key: string): void {
  if (!holds.has(key)) holds.set(key, registry.mount(taskActionStateAtom(key)));
}

/** Lets a task's action state go once nothing shows it, so a stale refusal goes with it. */
export function releaseTaskAction(key: string): void {
  holds.get(key)?.();
  holds.delete(key);
}

/**
 * A request came back: the task is free again. A lost answer is kept for a screen opened later,
 * since the engine may have taken it; anything else is held by the open screen, so it goes.
 */
export function settleTaskAction(
  registry: AtomRegistry.AtomRegistry,
  key: string,
  unknown: boolean,
): void {
  const atom = taskActionStateAtom(key);
  registry.set(atom, { ...registry.get(atom), busy: false });
  if (!unknown) releaseTaskAction(key);
}

/** The task's screen closes: an idle task's state goes; a request still out keeps it. */
export function leaveTaskAction(registry: AtomRegistry.AtomRegistry, key: string): void {
  if (!registry.get(taskActionStateAtom(key)).busy) releaseTaskAction(key);
}

/** What the task's view says when a request is about to go: still shown, and its read paused. */
export interface TaskActionView {
  mounted: boolean;
  paused: boolean;
}

/**
 * The gate a task's actions read at send time, not from the render that offered them: a native
 * confirm can outlive the view, the connection or the permission it was opened under.
 */
export function liveTaskGate(
  registry: AtomRegistry.AtomRegistry,
  input: {
    readonly environmentId: string;
    readonly permission: Atom.Atom<boolean>;
    readonly connections: Atom.Atom<
      ReadonlyArray<{ readonly environmentId: string; readonly connectionState: string }>
    >;
    readonly view: TaskActionView;
  },
): { readonly allowed: boolean; readonly paused: boolean } {
  const connected = registry
    .get(input.connections)
    .some(
      (environment) =>
        environment.environmentId === input.environmentId &&
        environment.connectionState === "connected",
    );
  return {
    allowed: input.view.mounted && connected && registry.get(input.permission),
    paused: input.view.paused,
  };
}
