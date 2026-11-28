import {
  isServerOwnedThreadLineage,
  OrchestratorMcpFailure,
  type EnvironmentId,
  type ScheduledTask,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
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

/** What a peer may see of a thread. `unknown` is never shown, and never answered as not found. */
export type PeerThreadVisibility = "visible" | "hidden" | "unknown";

const worse = (a: PeerThreadVisibility, b: PeerThreadVisibility): PeerThreadVisibility =>
  a === "hidden" || b === "hidden" ? "hidden" : a === "unknown" || b === "unknown" ? "unknown" : a;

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
    // From a stale index only a known-hidden tie is trusted: a shared board can turn private, the
    // engine can tie a thread made since, and a write here can tie an untied one. Those wait.
    const stale = index.stale;
    let result: PeerThreadVisibility =
      stale !== undefined &&
      (tied === true ||
        (shell !== null && DateTime.toEpochMillis(shell.createdAt) >= stale.requestedAt) ||
        stale.writtenSince)
        ? "unknown"
        : "visible";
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
        result = worse(result, yield* visit(ancestor, sharedTarget, visiting));
        if (result === "hidden") break;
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

const threadVisibility = Effect.fn("linkedThreadAccess.threadVisibility")(function* (
  service: Delivery,
  threads: LineageReader,
  environmentId: EnvironmentId,
) {
  const ownerTied = yield* service.ownerTiedThreads(environmentId).pipe(Effect.option);
  // Without any owner index, a source thread T3 has never seen may be hidden.
  if (Option.isNone(ownerTied)) {
    return (_target: ThreadId | LaunchShell) => Effect.succeed<PeerThreadVisibility>("unknown");
  }
  return makeThreadFence(threads, service, ownerTied.value, true);
});

export const assertPeerThreadTargets = Effect.fn("linkedThreadAccess.assertPeerThreadTargets")(
  function* (
    scope: McpInvocationContext.McpInvocationScope,
    ids: Iterable<ThreadId>,
    threads: Threads | undefined,
    delivery: Delivery | undefined,
  ) {
    if (!McpInvocationContext.isLinkedDeliveryCaller(scope)) return;
    let visibility: ((shell: LaunchShell) => Effect.Effect<PeerThreadVisibility>) | undefined;
    for (const id of ids) {
      if (threads === undefined) return yield* notFound();
      const { shell } = yield* resolveThreadReference(threads, id).pipe(Effect.mapError(notFound));
      if (shell === null || shell.deletedAt !== null) continue;
      if (delivery === undefined) return yield* notFound();
      visibility ??= yield* threadVisibility(delivery, threads, scope.environmentId);
      const seen = yield* visibility(shell);
      if (seen === "hidden") return yield* notFound();
      if (seen === "unknown") return yield* visibilityUnavailable();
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
  if (!McpInvocationContext.isLinkedDeliveryCaller(scope) || rows.length === 0) return rows;
  const service =
    delivery ?? Option.getOrUndefined(yield* Effect.serviceOption(DeliveryService.DeliveryService));
  if (service === undefined) return [];
  const visibility = yield* threadVisibility(service, threads, scope.environmentId);
  const seen = yield* Effect.forEach(rows, (row) => visibility(targetOf(row)));
  // A partial list would read as threads that vanished; the peer asks again instead.
  if (seen.includes("unknown")) return yield* visibilityUnavailable();
  return rows.filter((_, index) => seen[index] === "visible");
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
    if (caller === undefined || tasks.length === 0 || delivery === undefined) return [];
    const index = yield* delivery.ownerTiedThreads(scope.environmentId).pipe(Effect.option);
    if (Option.isNone(index)) return yield* visibilityUnavailable();
    const seen = yield* Effect.forEach(tasks, (task) =>
      Effect.gen(function* () {
        const origin = yield* schedules.getLinkOrigin(task);
        if (origin?.sessionId !== caller.sessionId) return "hidden" as const;

        const creator = task.launchedFromThreadId;
        const source =
          creator === undefined
            ? null
            : yield* threads.getThreadShell(creator, { includeDeleted: true });
        if (task.threadId !== null && task.threadId === creator && source?.deletedAt !== null) {
          return "hidden" as const;
        }
        // Only a schedule with verified ownership can traverse its retired creator.
        const fenced = makeThreadFence(
          threads,
          delivery,
          index.value,
          true,
          creator === undefined ? undefined : { id: creator, shell: source },
        );
        const created = creator === undefined ? "visible" : yield* fenced(creator);
        if (created === "hidden" || task.threadId === null) return created;
        return worse(created, yield* fenced(task.threadId));
      }).pipe(Effect.orElseSucceed((): PeerThreadVisibility => "hidden")),
    );
    if (seen.includes("unknown")) return yield* visibilityUnavailable();
    return tasks.filter((_, index) => seen[index] === "visible");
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
