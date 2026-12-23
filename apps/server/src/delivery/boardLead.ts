import { derive } from "@t3tools/provider-core/server/IdAllocator";
import {
  canonicalJsonDigest,
  deliveryLeadExecutionSupported,
  OrchestratorMcpFailure,
  type OrchestrationV2Run,
  type CommandId,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { authorizeLaunch, matchesBinding } from "./boardLease.ts";

import * as Schema from "effect/Schema";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import { boardTaskOfMarker } from "./boardThreadMarker.ts";
import {
  BoardRunFields,
  leadAttemptOf,
  NativeAttempt,
  nativeAttemptPath,
} from "./boardTaskAttempts.ts";
import { BoardTaskThreads } from "./BoardTaskThreads.ts";
import { DeliveryService } from "./DeliveryService.ts";

const decodeTask = Schema.decodeUnknownOption(
  Schema.Struct({
    ...BoardRunFields,
    id: Schema.String,
    team: Schema.String,
    acceptance: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    boardThread: Schema.Struct({ environmentId: Schema.String, threadId: Schema.String }),
    target: Schema.Struct({ ok: Schema.Boolean, path: Schema.String, base: Schema.String }),
  }),
);
const decodeAttempt = Schema.decodeUnknownOption(NativeAttempt);

export function ownsAssignment(
  scope: McpThreadInvocationScope,
  commandId: CommandId,
  task: OrchestrationV2Subagent,
  runs: readonly OrchestrationV2Run[],
) {
  const owner = runs.find((run) => run.id === task.runId);
  const handoff = scope.boardHandoff;
  return (
    task.origin === "app_owned" &&
    task.createdBy === "agent" &&
    task.threadId === scope.thread.threadId &&
    task.id === derive.delegatedTaskNode({ commandId }) &&
    owner?.threadId === task.threadId &&
    owner.rootNodeId === task.parentNodeId &&
    owner.providerInstanceId === scope.thread.providerInstanceId &&
    (!handoff?.expectedTaskId || handoff.expectedTaskId === task.id) &&
    (!task.qaFiling ||
      (task.qaFiling.key === handoff?.filing?.key && task.qaFiling.seat === handoff.filing.seat))
  );
}

export const makeLeadGuard = Effect.gen(function* () {
  const delivery = Option.getOrUndefined(yield* Effect.serviceOption(DeliveryService));
  const threads = Option.getOrUndefined(yield* Effect.serviceOption(BoardTaskThreads));
  return Effect.fn("BoardLead.check")(function* (
    marker: string | null | undefined,
    run: Pick<OrchestrationV2Run, "userMessageId" | "id">,
    scope: McpThreadInvocationScope,
    root: string,
    role?: string,
    history: readonly OrchestrationV2Run[] = [],
  ) {
    const handoff = scope.boardHandoff;
    const later = handoff && leadAttemptOf(run.userMessageId) === null;
    const persisted = later
      ? history
          .filter((item) => leadAttemptOf(item.userMessageId) !== null)
          .toSorted((a, b) => b.ordinal - a.ordinal)[0]
      : undefined;
    const lead = persisted ?? run;
    const id = leadAttemptOf(lead.userMessageId);
    if (id === null && !handoff) return null;
    const invalid = new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The board lead no longer has a verified active assignment.",
    });
    const {
      environmentId,
      thread: { threadId, providerInstanceId },
    } = scope;
    if (scope.delivery === false || !scope.capabilities.has("orchestration") || scope.client)
      return yield* invalid;
    const task = boardTaskOfMarker(marker);
    if (!id || !task || !threads || !delivery || !/^att-[A-Za-z0-9-]+$/.test(id))
      return yield* invalid;
    if (
      handoff &&
      (role !== "test" ||
        !scope.requestNamespace.startsWith("delivery-handoff:" + handoff.run + ":qa:") ||
        !/^[0-9a-f]{40}$/.test(handoff.candidate))
    )
      return yield* invalid;
    const read = (path: string) => delivery.read({ path }).pipe(Effect.mapError(() => invalid));
    if (!deliveryLeadExecutionSupported((yield* read("/api/health")).body)) return yield* invalid;
    const attempt = Option.getOrUndefined(decodeAttempt((yield* read(nativeAttemptPath(id))).body));
    // The plan names the builder. Only the engine admits that assignment and its checks.
    if (role !== "review" && !scope.requestNamespace.startsWith("delivery-handoff:"))
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The engine assigns the worker and the checks. Return the assignment in the plan.",
      });
    const detail = Option.getOrUndefined(decodeTask((yield* read("/api/tasks/" + task.id)).body));
    const current = detail?.card?.run ?? detail?.run;
    if (
      !attempt?.lead ||
      attempt.id !== id ||
      attempt.task !== task.id ||
      (later
        ? persisted?.status !== "completed" || attempt.state !== "completed"
        : attempt.state !== "claimed") ||
      !matchesBinding(attempt, environmentId, threadId, null) ||
      attempt.cancelRequested ||
      attempt.owner !== "t3-board:" + environmentId ||
      attempt.native?.environmentId !== environmentId ||
      attempt.native.threadId !== threadId ||
      attempt.native.runId !== lead.id ||
      detail?.id !== task.id ||
      detail.held !== false ||
      !["doing", "running"].includes(detail.state ?? "") ||
      detail.boardThread.environmentId !== environmentId ||
      detail.boardThread.threadId !== threadId ||
      !detail.target.ok ||
      detail.target.path !== root ||
      !detail.target.base ||
      current?.execution?.mode !== "lead" ||
      current.id !== attempt.run ||
      (handoff &&
        (current.id !== handoff.run ||
          current.candidate !== handoff.candidate ||
          canonicalJsonDigest(detail.acceptance ?? []) !== handoff.checklist)) ||
      // A completed turn identifies the lead. A repair can replace its candidate before QA.
      (!later && attempt.leadCandidate !== (current.candidate ?? null)) ||
      !(yield* threads.holdTask(task.id, threadId))
    )
      return yield* invalid;
    const holder = threads.leaseHolder(task.id, threadId);
    if (
      !holder ||
      (!later &&
        !(yield* authorizeLaunch(delivery, attempt, holder, environmentId, threadId, {
          runId: lead.id,
        }).pipe(Effect.mapError(() => invalid))))
    )
      return yield* invalid;
    const preflight = yield* delivery.discover(
      { folder: root, board: task.board, team: detail.team, fresh: true, preflight: true },
      { environmentId, threadId, providerInstanceId, authorized: true, toolsSupported: true },
    );
    if (
      preflight.preflight !== "ready" ||
      !preflight.boards.some(
        (board) => board.id === task.board && board.branch === detail.target.base,
      )
    )
      return yield* invalid;
    return {
      attempt: id,
      run: current.id,
      candidate: current.candidate,
      base: detail.target.base,
      checklist: canonicalJsonDigest(detail.acceptance ?? []),
      acceptanceCount: detail.acceptance?.length ?? 0,
    };
  });
});
