import { isServerOwnedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { launchAncestors, type LaunchShell } from "../orchestration-v2/threadLaunchLineage.ts";
import { callerLinkOrigin } from "../mcp/linkOrigin.ts";
import { resolveThreadReference } from "../mcp/threadAccess.ts";
import type { ProjectionStoreV2Error } from "../orchestration-v2/ProjectionStore.ts";
import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { boardTaskOfMarker } from "./boardThreadMarker.ts";
import type * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as DeliveryService from "./DeliveryService.ts";

type Delivery = DeliveryService.DeliveryService["Service"];
type LineageReader = {
  readonly getThreadShell: (
    id: ThreadId,
  ) => Effect.Effect<LaunchShell | null, OrchestratorV2Error | ProjectionStoreV2Error>;
  readonly getLegacyLaunchAncestor: (
    id: ThreadId,
  ) => Effect.Effect<ThreadId | null, OrchestratorV2Error | ProjectionStoreV2Error>;
};
type Threads = Pick<ThreadManagement.ThreadManagementService["Service"], keyof LineageReader>;

/**
 * What a peer may see of a thread, decided from an owner index at the engine's current store
 * generation. Without one, visibility is unknown and the read fails as retryable instead.
 */
export type PeerThreadVisibility = "visible" | "hidden";

function makeThreadFence(
  threads: LineageReader,
  delivery: Delivery,
  index: DeliveryService.OwnerThreadIndexSnapshot,
  allowShared: boolean,
  scheduleCreator?: { readonly id: ThreadId; readonly shell: LaunchShell | null },
) {
  const nodes = new Map<ThreadId, LaunchShell | null>();
  const blocked = new Map<ThreadId, boolean>();
  const decisions = [
    new Map<ThreadId, PeerThreadVisibility>(),
    new Map<ThreadId, PeerThreadVisibility>(),
  ] as const;
  const visit = Effect.fn("linkedThreadAccess.visit")(function* (
    id: ThreadId,
    sharedTarget: boolean,
    visiting: Set<ThreadId>,
  ): Effect.fn.Return<PeerThreadVisibility> {
    const memo = decisions[sharedTarget ? 1 : 0];
    const decision = memo.get(id);
    if (decision !== undefined) return decision;
    if (visiting.has(id)) return "hidden";
    let shell = nodes.get(id);
    if (shell === undefined) {
      shell =
        scheduleCreator?.id === id
          ? scheduleCreator.shell
          : yield* threads.getThreadShell(id).pipe(Effect.orElseSucceed(() => null));
      nodes.set(id, shell);
    }
    const tied = index.ties.get(id);
    if (
      (scheduleCreator?.id !== id && (shell === null || shell.deletedAt !== null)) ||
      tied === false ||
      (tied === true && !sharedTarget)
    ) {
      memo.set(id, "hidden");
      return "hidden";
    }
    let result: PeerThreadVisibility = "visible";
    if (tied === undefined) {
      let local = blocked.get(id);
      if (local === undefined) {
        local =
          (shell !== null && isServerOwnedThreadLineage(shell.lineage)) ||
          boardTaskOfMarker(id) !== null;
        if (!local) {
          local = yield* delivery
            .threadHasDeliveryBinding(id)
            .pipe(Effect.orElseSucceed(() => true));
        }
        blocked.set(id, local);
      }
      if (local) {
        memo.set(id, "hidden");
        return "hidden";
      }
    }
    visiting.add(id);
    const ancestors =
      shell === null ? Option.some([]) : yield* launchAncestors(shell, threads).pipe(Effect.option);
    if (Option.isNone(ancestors)) result = "hidden";
    else {
      for (const ancestor of ancestors.value) {
        if ((yield* visit(ancestor, sharedTarget, visiting)) === "hidden") {
          result = "hidden";
          break;
        }
      }
    }
    visiting.delete(id);
    memo.set(id, result);
    return result;
  });
  return (target: ThreadId | LaunchShell) => {
    const id = typeof target === "string" ? target : target.id;
    if (typeof target !== "string") nodes.set(id, target);
    return visit(id, allowShared && index.ties.get(id) === true, new Set());
  };
}

export const peerThreadVisibility = Effect.fn("linkedThreadAccess.peerThreadVisibility")(function* (
  thread: LaunchShell,
  threads: LineageReader,
  delivery: Delivery,
  index: DeliveryService.OwnerThreadIndexSnapshot,
  allowShared: boolean,
) {
  return yield* makeThreadFence(threads, delivery, index, allowShared)(thread);
});

const notFound = () =>
  new OrchestratorMcpFailure({
    code: "thread_not_found",
    message: "The thread was not found.",
  });

const visibilityUnavailable = () =>
  new OrchestratorMcpFailure({
    code: "peer_visibility_unavailable",
    message:
      "The owner's board is restarting, so it cannot yet say which threads this link may see. Retry in a few seconds.",
  });

/**
 * The owner index a linked read is decided by. It is read before anything about the target, so
 * while visibility is unknown an absent thread and a hidden one answer the same retryable error.
 */
const currentOwnerIndex = (service: Delivery, environmentId: EnvironmentId) =>
  service.ownerTiedThreads(environmentId).pipe(Effect.mapError(visibilityUnavailable));

/** Fails as retryable for a linked caller while the owner cannot say what the link may see. */
export const assertPeerVisibilityKnown = Effect.fn("linkedThreadAccess.assertPeerVisibilityKnown")(
  function* (scope: McpInvocationContext.McpInvocationScope, delivery: Delivery | undefined) {
    if (!McpInvocationContext.isLinkedDeliveryCaller(scope) || delivery === undefined) return;
    yield* currentOwnerIndex(delivery, scope.environmentId);
  },
);

export const assertPeerThreadTargets = Effect.fn("linkedThreadAccess.assertPeerThreadTargets")(
  function* (
    scope: McpInvocationContext.McpInvocationScope,
    ids: Iterable<ThreadId>,
    threads: Threads | undefined,
    delivery: Delivery | undefined,
  ) {
    if (!McpInvocationContext.isLinkedDeliveryCaller(scope)) return;
    const targets = Array.from(ids);
    if (targets.length === 0) return;
    if (threads === undefined || delivery === undefined) return yield* notFound();
    const visibility = makeThreadFence(
      threads,
      delivery,
      yield* currentOwnerIndex(delivery, scope.environmentId),
      true,
    );
    for (const id of targets) {
      const { shell } = yield* resolveThreadReference(threads, id).pipe(Effect.mapError(notFound));
      if (shell === null || shell.deletedAt !== null) continue;
      if ((yield* visibility(shell)) === "hidden") return yield* notFound();
    }
  },
);

export const filterPeerThreadRows = Effect.fn("linkedThreadAccess.filterPeerThreadRows")(function* <
  A,
>(
  scope: McpInvocationContext.McpInvocationScope,
  rows: ReadonlyArray<A>,
  targetOf: (row: A) => ThreadId | LaunchShell,
  threads: LineageReader,
  delivery?: Delivery,
) {
  if (!McpInvocationContext.isLinkedDeliveryCaller(scope)) return rows;
  const service =
    delivery ?? Option.getOrUndefined(yield* Effect.serviceOption(DeliveryService.DeliveryService));
  if (service === undefined) return [];
  // Even an empty list waits for the index, or it would differ from a list of hidden threads.
  const index = yield* currentOwnerIndex(service, scope.environmentId);
  if (rows.length === 0) return rows;
  const visibility = makeThreadFence(threads, service, index, true);
  return yield* Effect.filter(rows, (row) =>
    visibility(targetOf(row)).pipe(Effect.map((seen) => seen === "visible")),
  );
});

export const linkedScheduleNotFound = () =>
  new OrchestratorMcpFailure({
    code: "task_not_found",
    message: "The scheduled task was not found.",
  });

type ScheduleOrigins = Pick<ScheduledTasks.ScheduledTaskService["Service"], "getLinkOrigin">;

export const filterPeerScheduledTasks = Effect.fn("linkedThreadAccess.filterPeerScheduledTasks")(
  function* (
    scope: McpInvocationContext.McpInvocationScope,
    tasks: ReadonlyArray<ScheduledTask>,
    schedules: ScheduleOrigins,
    threads: Threads,
    delivery?: Delivery,
  ) {
    if (!McpInvocationContext.isLinkedDeliveryCaller(scope)) return tasks;
    const caller = callerLinkOrigin({ scope, caller: undefined });
    if (caller === undefined || delivery === undefined) return [];
    // Read before ownership, so an empty or foreign list answers as a hidden one does.
    const index = yield* currentOwnerIndex(delivery, scope.environmentId);
    if (tasks.length === 0) return [];
    return yield* Effect.filter(tasks, (task) =>
      Effect.gen(function* () {
        const origin = yield* schedules.getLinkOrigin(task);
        if (origin?.sessionId !== caller.sessionId) return false;

        const creator = task.launchedFromThreadId;
        const source =
          creator === undefined
            ? null
            : yield* threads.getThreadShell(creator, { includeDeleted: true });
        if (task.threadId !== null && task.threadId === creator && source?.deletedAt !== null) {
          return false;
        }
        // Only a schedule with verified ownership can traverse its retired creator.
        const fenced = makeThreadFence(
          threads,
          delivery,
          index,
          true,
          creator === undefined ? undefined : { id: creator, shell: source },
        );
        if (creator !== undefined && (yield* fenced(creator)) === "hidden") return false;
        return task.threadId === null || (yield* fenced(task.threadId)) === "visible";
      }).pipe(Effect.orElseSucceed(() => false)),
    );
  },
);

export const assertPeerScheduledTask = Effect.fn("linkedThreadAccess.assertPeerScheduledTask")(
  function* (
    scope: McpInvocationContext.McpInvocationScope,
    task: ScheduledTask,
    schedules: ScheduleOrigins,
    threads: Threads,
    delivery?: Delivery,
  ) {
    const allowed = yield* filterPeerScheduledTasks(scope, [task], schedules, threads, delivery);
    if (allowed.length === 0) return yield* linkedScheduleNotFound();
  },
);
