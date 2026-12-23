import { makeBoardQa, makeQaRefusals, publishBoardQa } from "./boardQa.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import {
  DELIVERY_HARNESS_BY_DRIVER,
  canonicalJsonDigest,
  type OrchestrationV2RemoteTaskChild,
  deliveryLeadExecutionSupported,
  type DeliveryError,
  DeliveryQaReceiptInput,
  DeliveryQaReceiptResult,
  DeliveryQaReceipt,
  DeliverySeatAttestation,
  DeliverySeatHandoff,
  DeliverySeatHandoffInput,
  DeliverySeatHandoffResult,
  EnvironmentId,
  OrchestratorMcpFailure,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { makeBoardPreferences } from "../peer/boardPlacement.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  type McpInvocationScope,
  type McpThreadInvocationScope,
  requireThreadScope,
} from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { BoardRunFields } from "./boardTaskAttempts.ts";
import { BoardTaskThreads } from "./BoardTaskThreads.ts";
import { boardTaskOfMarker } from "./boardThreadMarker.ts";
import * as DeliveryService from "./DeliveryService.ts";
import { resolveSeatProvider } from "./seatProvider.ts";

const SeatThread = Schema.Struct({ environmentId: Schema.String, threadId: Schema.String });
const optionalString = Schema.optional(Schema.NullOr(Schema.String));
type LeadAuthority = {
  readonly holder: Redacted.Redacted<string>;
  readonly candidate: string | null;
};
const authorityBody = (authority?: LeadAuthority) =>
  authority
    ? {
        holder: Redacted.value(authority.holder),
        candidate: authority.candidate,
      }
    : {};
const TaskDetail = Schema.Struct({
  ...BoardRunFields,
  title: optionalString,
  body: optionalString,
  boardThread: Schema.optional(Schema.NullOr(SeatThread)),
  acceptance: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  council: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        run: Schema.String,
        candidate: optionalString,
        base: optionalString,
        seats: Schema.Array(
          Schema.Struct({
            seat: Schema.String,
            threadId: optionalString,
            seatThread: Schema.optional(Schema.NullOr(SeatThread)),
            actualModel: optionalString,
            requestedModel: optionalString,
            harness: optionalString,
            currentModel: Schema.optional(
              Schema.NullOr(Schema.Struct({ model: optionalString, harness: optionalString })),
            ),
          }),
        ),
      }),
    ),
  ),
  roster: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          seat: Schema.String,
          inGate: Schema.optional(Schema.Boolean),
          stages: Schema.optional(Schema.Array(Schema.String)),
        }),
      ),
    ),
  ),
  handoffs: Schema.optional(Schema.NullOr(Schema.Array(DeliverySeatHandoff))),
  qaReceipts: Schema.optional(Schema.NullOr(Schema.Array(DeliveryQaReceipt))),
});
type TaskDetail = typeof TaskDetail.Type;
const decodeTaskDetail = Schema.decodeUnknownEffect(TaskDetail);
const decodeAttestation = Schema.decodeUnknownEffect(
  Schema.Struct({ attestation: DeliverySeatAttestation }),
);
const decodeReceipt = Schema.decodeUnknownEffect(DeliveryQaReceiptResult);
const decodeHandoff = Schema.decodeUnknownEffect(Schema.Struct({ handoff: DeliverySeatHandoff }));
const readHandoff = Effect.fn("SeatHandoffs.readHandoff")(function* (body: unknown, run: string) {
  const { handoff } = yield* decodeHandoff(body).pipe(
    Effect.mapError(() => invalidRequest("The engine did not return a QA hand-off.")),
  );
  if (handoff.run !== run || handoff.stage !== "qa" || !handoff.state)
    return yield* invalidRequest("The engine did not return this run's QA hand-off.");
  return handoff;
});
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.Struct({
    code: Schema.optional(Schema.String),
    field: Schema.optional(Schema.String),
    current: Schema.optional(Schema.Unknown),
  }),
);

const refusalOf = (error: DeliveryError) => Option.getOrUndefined(decodeRefusal(error.body));
const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const missingKey = () => invalidRequest(DeliveryService.NO_BOARD_APPROVAL_KEY);
const notQaSeat = () =>
  invalidRequest("File QA receipts from an attested QA seat thread for the task's current run.");
const notLead = () => invalidRequest("Only this board task's lead thread can hand off QA.");
const working = (handoff: typeof DeliverySeatHandoff.Type) => ({
  handoff,
  state: "working" as const,
  next: "Completion wakes this thread, so end your turn and call delivery_seat_handoff again after the notification; do not poll.",
});

const qaGateSeats = (detail: TaskDetail) => {
  const roster = detail.roster ?? [];
  return roster.some((entry) => entry.inGate)
    ? roster.filter((entry) => entry.inGate)
    : roster.filter((entry) => entry.stages?.includes("qa"));
};

const currentQaHandoff = (detail: TaskDetail, run: string) =>
  detail.handoffs?.find((entry) => entry.run === run && entry.stage === "qa");

const engineFailure = (error: DeliveryError, operation: string) => {
  switch (refusalOf(error)?.code) {
    case "independence":
      return invalidRequest(
        "This seat runs the builder's model. Do not retry. The lead needs a QA seat from a different model.",
      );
    case "moved":
      return invalidRequest("This task is worked on another machine. Continue there.");
    case "refused":
      return invalidRequest(
        "This server has no valid board approval key. Ask the server operator.",
      );
    case "not-found":
      return new OrchestratorMcpFailure({
        code: "task_not_found",
        message:
          "The engine could not find the task or run. Ask the lead to check the current run.",
      });
    case "invalid-field":
      return invalidRequest(
        `The engine rejected ${refusalOf(error)?.field ?? "a field"} while trying to ${operation}.`,
      );
    default:
      return new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: `Could not ${operation} through the delivery engine.`,
      });
  }
};

const checklistChanged = (items: ReadonlyArray<string>) =>
  invalidRequest(
    items.length === 0
      ? "The current checklist has no acceptance items."
      : `Check the current acceptance items before filing again. Use a zero-based acceptanceIndex (item 1 is index 0).\n${items.map((item, index) => `${index + 1}. ${item}`).join("\n")}`,
  );

/**
 * Attests a seat of a run as the thread T3 runs it in. The engine keeps QA independence: it
 * refuses a QA receipt from a seat it has not attested for the current run.
 */
export const attestSeatWith = Effect.fn("SeatHandoffs.attestSeatAs")(function* (
  delivery: DeliveryService.DeliveryService["Service"],
  input: {
    readonly authority?: LeadAuthority;
    readonly setBy?: EnvironmentId;
    readonly environmentId: EnvironmentId;
    readonly run: string;
    readonly seat: string;
    readonly threadId: ThreadId;
    readonly model: string;
    readonly harness?: string;
  },
) {
  const key = yield* delivery.boardApprovalKey;
  if (!key) return yield* missingKey();
  const { environmentId, run, seat, threadId, model, harness } = input;
  const response = yield* delivery
    .boardThreadAct({
      method: "POST",
      path: `/api/runs/${run}/seat-attestations`,
      body: {
        seat,
        environmentId,
        threadId,
        model,
        harness,
        setBy: input.setBy ?? environmentId,
        key,
        ...authorityBody(input.authority),
      },
    })
    .pipe(Effect.mapError((error) => engineFailure(error, "attest the seat")));
  const { attestation } = yield* decodeAttestation(response.body).pipe(
    Effect.mapError(() => invalidRequest("The engine did not return a seat attestation.")),
  );
  return attestation;
});

export class SeatHandoffs extends Context.Service<
  SeatHandoffs,
  {
    readonly attestSeat: (
      run: string,
      seat: string,
      threadId: ThreadId,
      model: string,
      harness?: string,
    ) => Effect.Effect<
      typeof DeliverySeatAttestation.Type,
      OrchestratorMcpFailure,
      ServerEnvironment.ServerEnvironmentIdentity
    >;
    readonly fileQaReceipt: (
      scope: McpInvocationScope,
      input: typeof DeliveryQaReceiptInput.Type,
    ) => Effect.Effect<typeof DeliveryQaReceiptResult.Type, OrchestratorMcpFailure>;
    readonly handQa: (
      scope: McpInvocationScope,
      input: Pick<typeof DeliverySeatHandoffInput.Type, "seat" | "again">,
    ) => Effect.Effect<typeof DeliverySeatHandoffResult.Type, OrchestratorMcpFailure>;
  }
>()("t3/delivery/SeatHandoffs") {}

const make = Effect.gen(function* () {
  const inspect = yield* makeBoardQa;
  const refusalRecord = yield* makeQaRefusals;
  const forwarding = Option.getOrUndefined(yield* Effect.serviceOption(PeerForwarding));
  const preferencesOf = yield* makeBoardPreferences;
  const delivery = yield* DeliveryService.DeliveryService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const orchestrator = yield* OrchestratorMcpService.OrchestratorMcpService;
  const handoffLock = yield* Semaphore.make(1);
  const boardThreads = Option.getOrUndefined(yield* Effect.serviceOption(BoardTaskThreads));
  const authorityFor = Effect.fn("SeatHandoffs.authorityFor")(function* (
    taskId: string,
    detail: TaskDetail,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    const run = detail.card?.run ?? detail.run;
    const refused = invalidRequest("The board lead needs the current lease and candidate.");
    if (run && !run.execution) {
      const health = yield* delivery
        .read({ path: "/api/health" })
        .pipe(Effect.mapError(() => refused));
      if (deliveryLeadExecutionSupported(health.body)) return yield* refused;
    }
    if (run?.execution?.mode !== "lead") return undefined;
    if (
      !boardThreads ||
      detail.held !== false ||
      detail.boardThread?.environmentId !== environmentId ||
      detail.boardThread.threadId !== threadId ||
      run.id !== detail.council?.run ||
      !run.candidate ||
      !/^[a-f0-9]{40}$/.test(run.candidate) ||
      run.candidate !== detail.council.candidate
    )
      return yield* refused;
    const health = yield* delivery
      .read({ path: "/api/health" })
      .pipe(Effect.mapError(() => refused));
    if (
      !deliveryLeadExecutionSupported(health.body) ||
      !(yield* boardThreads.holdTask(taskId, threadId))
    )
      return yield* refused;
    const holder = boardThreads.leaseHolder(taskId, threadId);
    if (!holder) return yield* refused;
    return { holder, candidate: run.candidate };
  });

  const readTask = Effect.fn("SeatHandoffs.readTask")(function* (path: string) {
    const response = yield* delivery
      .read({ path })
      .pipe(Effect.mapError((error) => engineFailure(error, "read the board task")));
    return yield* decodeTaskDetail(response.body).pipe(
      Effect.mapError(() => invalidRequest("The engine returned an incompatible board task.")),
    );
  });

  const attestSeatAs = (
    environmentId: EnvironmentId,
    run: string,
    seat: string,
    threadId: ThreadId,
    model: string,
    harness?: string,
    authority?: LeadAuthority,
    setBy?: EnvironmentId,
  ) =>
    attestSeatWith(delivery, {
      ...(authority ? { authority } : {}),
      ...(setBy ? { setBy } : {}),
      environmentId,
      run,
      seat,
      threadId,
      model,
      ...(harness === undefined ? {} : { harness }),
    });

  const findThread = Effect.fn("SeatHandoffs.findThread")((threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.tapError((cause) =>
        Effect.logDebug("Could not read the thread's lineage.", { cause }),
      ),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Could not read the thread's lineage.",
          }),
      ),
    ),
  );

  const launchQaSeat = Effect.fn("SeatHandoffs.launchQaSeat")(function* (
    detail: TaskDetail,
    council: NonNullable<TaskDetail["council"]>,
    caller: McpThreadInvocationScope,
    filing: number,
    namedSeat: string | undefined,
  ) {
    if (!detail.title || !council.candidate || !council.base)
      return yield* invalidRequest(
        "The board task needs a title, candidate commit and base to hand off QA.",
      );
    const gates = qaGateSeats(detail).flatMap(
      ({ seat }) => council.seats.find((entry) => entry.seat === seat) ?? [],
    );
    const capabilities = yield* orchestrator.capabilities(caller);
    const providers = capabilities.providers.filter((provider) => provider.canRunChildTask);
    const lead = (detail.card?.run ?? detail.run)?.execution?.mode === "lead";
    const requestNamespace = `delivery-handoff:${council.run}:qa:${filing}`;
    // The task and its filing are recorded together before attestation or handoff can fail.
    const key = canonicalJsonDigest([
      caller.environmentId,
      caller.thread.threadId,
      requestNamespace,
      council.candidate,
    ]);
    const previous = lead
      ? yield* threads.getThreadRecords(caller.thread.threadId, ["subagents"]).pipe(
          Effect.map(({ subagents }) => subagents.filter((row) => row.qaFiling?.key === key)),
          Effect.mapError(() => invalidRequest("Cannot verify the original QA filing.")),
        )
      : [];
    const rejected = new Set<string>();
    const active = [];
    for (const row of previous) {
      const seat = row.qaFiling!.seat;
      const remote = row.remoteChild;
      const machine = remote?.environmentId ?? caller.environmentId;
      const threadId = remote?.threadId ?? row.childThreadId;
      if (!threadId) return yield* invalidRequest("Cannot verify the previous QA child.");
      if (!(yield* refusalRecord({ key, seat, taskId: row.id, machine, threadId }))) {
        active.push(row);
        continue;
      }
      const pending = invalidRequest("Cannot verify that the refused QA seat has stopped.");
      if (
        row.threadId !== caller.thread.threadId ||
        row.origin !== "app_owned" ||
        row.createdBy !== "agent"
      )
        return yield* pending;
      const status = yield* orchestrator.taskStatus(caller, row.id);
      const terminal = status.latestTerminalStatus;
      const finished = terminal === "completed" || terminal === "failed";
      if (
        status.taskId !== row.id ||
        status.workState !== "result_available" ||
        status.hasPendingChildRuns ||
        (!finished && terminal !== "cancelled" && terminal !== "interrupted") ||
        (finished && (row.status !== terminal || row.result === null || !row.completedAt))
      )
        return yield* pending;
      if (remote) {
        if (
          !forwarding ||
          caller.linkedEnvironments === false ||
          !remote.runId ||
          !remote.stoppedThere ||
          status.remoteChild?.threadId !== threadId ||
          status.remoteChild.environmentId !== machine ||
          remote.boardCheck?.candidate !== council.candidate ||
          remote.boardCheck.role !== "test"
        )
          return yield* pending;
        const read = yield* forwarding.readThread(caller, machine, {
          threadId,
          limit: 1,
          runLimit: 1,
        });
        const origin = read.thread.delegatedFrom;
        const last = read.recentRuns[0];
        if (
          read.thread.threadId !== threadId ||
          origin?.threadId !== caller.thread.threadId ||
          origin.environmentId !== caller.environmentId ||
          origin.boardCheck?.assignment !== remote.boardCheck.assignment ||
          origin.boardCheck.candidate !== council.candidate ||
          origin.boardCheck.role !== "test" ||
          last?.runId !== remote.runId ||
          // A disconnected cancellation stays recorded here even if the peer finished before the stop arrived.
          (last.status !== "completed" &&
            last.status !== "failed" &&
            last.status !== "cancelled" &&
            last.status !== "interrupted")
        )
          return yield* pending;
      } else {
        const child = yield* findThread(threadId);
        if (finished) {
          const { runs } = yield* threads
            .getThreadRecords(threadId, ["runs"])
            .pipe(Effect.mapError(() => pending));
          const run = runs[0];
          if (
            runs.length !== 1 ||
            !run ||
            run.id !== status.childRunId ||
            run.id !== status.latestTerminalRunId ||
            run.status !== terminal ||
            !run.completedAt ||
            (run.delegatedTaskId !== undefined && run.delegatedTaskId !== row.id)
          )
            return yield* pending;
        }
        if (
          status.childThreadId !== threadId ||
          child?.lineage.parentThreadId !== caller.thread.threadId ||
          child.forkedFrom?.type !== "node" ||
          child.forkedFrom.nodeId !== row.id
        )
          return yield* pending;
      }
      rejected.add(seat);
    }
    const saved = active[0];
    if (rejected.size && !saved && (!namedSeat || rejected.has(namedSeat)))
      return yield* invalidRequest("Name a different QA gate seat after the independence refusal.");
    if (
      active.length > 1 ||
      (saved && namedSeat !== undefined && saved.qaFiling?.seat !== namedSeat)
    )
      return yield* invalidRequest("The recorded QA filing does not match the requested seat.");
    const linked = saved
      ? !!saved.remoteChild
      : lead && (yield* preferencesOf)?.loadBalancingEnabled === true;
    const prompt = [
      `Task: ${detail.title}`,
      detail.body ?? "",
      "Acceptance items (zero-based indexes):",
      ...(detail.acceptance ?? []).map((item, index) => `${index}. ${item}`),
      `Candidate commit: ${council.candidate}`,
      `Base commit: ${council.base}`,
      "Check out the candidate commit in your worktree and test it. Do not edit code. File receipts only after testing.",
      "File exactly one delivery_qa_receipt for each acceptance item with its zero-based index, a pass, fail or blocked verdict, and evidence refs. Then end your turn.",
    ].join("\n");
    const launchable = gates.flatMap((seat) => {
      const { model, harness } = seat.currentModel ?? {
        model: seat.requestedModel,
        harness: seat.harness,
      };
      if (!model || !harness) return [];
      const provider = resolveSeatProvider(providers, harness, (entry) => entry.providerInstanceId);
      return typeof provider === "string" ? [] : [{ seat, model, provider }];
    });
    for (const { seat, model, provider } of launchable) {
      if (
        (namedSeat !== undefined && seat.seat !== namedSeat) ||
        (saved && saved.qaFiling?.seat !== seat.seat)
      )
        continue;
      const nativeScope = {
        ...caller,
        requestNamespace: rejected.size
          ? requestNamespace + ":replacement:" + encodeURIComponent(seat.seat)
          : requestNamespace,
        ...(lead
          ? {
              boardHandoff: {
                run: council.run,
                candidate: council.candidate,
                checklist: canonicalJsonDigest(detail.acceptance ?? []),
                filing: { key, seat: seat.seat },
                ...(saved ? { expectedTaskId: saved.id } : {}),
              },
            }
          : {}),
      };

      const delegated = yield* orchestrator
        .delegateTask(nativeScope, {
          task: prompt,
          ...(lead ? { role: "test" as const } : {}),
          ...(linked ? { boardCandidate: council.candidate } : { clientRequestId: seat.seat }),
          isolation: "worktree",
          mode: "async",
          target: { providerInstanceId: provider.providerInstanceId, model, options: [] },
        })
        .pipe(Effect.result);
      if (delegated._tag === "Failure") {
        if (
          namedSeat === undefined &&
          (delegated.failure.code === "model_unavailable" ||
            delegated.failure.code === "provider_unavailable")
        )
          continue;
        return yield* delegated.failure;
      }
      const child = delegated.success;
      if (
        saved &&
        (child.taskId !== saved.id ||
          (linked
            ? child.remoteChild?.threadId !== saved.remoteChild?.threadId ||
              child.remoteChild?.environmentId !== saved.remoteChild?.environmentId
            : child.childThreadId !== saved.childThreadId))
      )
        return yield* invalidRequest("The original QA assignment has changed.");
      const launchedProvider = capabilities.providers.find(
        (entry) => entry.providerInstanceId === child.providerInstanceId,
      );
      const launchedHarness =
        launchedProvider && DELIVERY_HARNESS_BY_DRIVER[launchedProvider.driverKind];
      const childId = linked ? child.remoteChild?.threadId : child.childThreadId;
      const machine = linked ? child.remoteChild?.environmentId : caller.environmentId;
      if (!childId || !machine || !child.model || !launchedHarness)
        return yield* invalidRequest(
          "T3 did not return the launched QA thread, model and harness. Retry to recover the delegation.",
        );
      return {
        key,
        name: seat.seat,
        threadId: childId,
        machine,
        model: child.model,
        harness: launchedHarness,
        taskId: child.taskId,
        scope: nativeScope,
        otherSeats: launchable
          .filter((entry) => entry.seat !== seat)
          .map((entry) => entry.seat.seat),
      };
    }
    return yield* invalidRequest(
      namedSeat === undefined
        ? "No QA gate seat has a launchable model and provider."
        : "The named seat is not a QA gate seat with a launchable model and provider.",
    );
  });

  return SeatHandoffs.of({
    attestSeat: Effect.fn("SeatHandoffs.attestSeat")(
      function* (run, seat, threadId, model, harness) {
        const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
        return yield* attestSeatAs(
          yield* identity.getEnvironmentId,
          run,
          seat,
          threadId,
          model,
          harness,
        );
      },
    ),
    handQa: Effect.fn("SeatHandoffs.handQa")(
      function* (scope, input) {
        const caller = yield* requireThreadScope(scope, "Handing off QA");
        const {
          environmentId,
          thread: { threadId },
        } = caller;
        const lead = yield* findThread(threadId);
        const task = boardTaskOfMarker(lead?.lineage.engineIntake);
        if (!task) return yield* notLead();
        const key = yield* delivery.boardApprovalKey;
        if (!key) return yield* missingKey();

        const path = `/api/tasks/${task.id}`;
        const isLead = (detail: TaskDetail) =>
          detail.boardThread?.environmentId === environmentId &&
          detail.boardThread.threadId === threadId;
        const detail = yield* readTask(path);
        if (!isLead(detail)) return yield* notLead();
        const council = detail.council;
        if (!council?.run) return yield* invalidRequest("The board task has no current run.");
        const { run } = council;
        const authority = yield* authorityFor(task.id, detail, environmentId, threadId);
        const endpoint = `/api/runs/${encodeURIComponent(run)}/handoffs`;
        const post = (action: string, body: Record<string, string | number>) =>
          delivery.boardThreadAct({
            method: "POST",
            path: endpoint + action,
            body: { ...body, setBy: environmentId, key, ...authorityBody(authority) },
          });
        let current = currentQaHandoff(detail, run);
        // A settled hand-off is returned as it stands, so a retry after a lost settle answer
        // never files QA again; only an explicit `again` does.
        if (current && current.state !== "handed" && !input.again)
          return {
            state:
              current.state === "delivered" ? ("delivered" as const) : ("fallen-back" as const),
            handoff: current,
          };
        if (current?.state !== "handed") {
          if (current && current.id == null)
            return yield* invalidRequest("The engine's previous QA hand-off has no filing id.");
          // The engine serves the latest filing only. Its id distinguishes a new filing from a retry.
          const filing = current?.id == null ? 0 : current.id + 1;
          const seat = yield* launchQaSeat(detail, council, caller, filing, input.seat);
          yield* attestSeatAs(
            seat.machine,
            run,
            seat.name,
            seat.threadId,
            seat.model,
            seat.harness,
            authority,
            environmentId,
          );
          const handed = yield* post("", { stage: "qa", seat: seat.name }).pipe(Effect.result);
          if (handed._tag === "Success") {
            const handoff = yield* readHandoff(handed.success.body, run);
            if (
              handoff.state !== "handed" ||
              handoff.seat !== seat.name ||
              handoff.seatThread?.environmentId !== seat.machine ||
              handoff.seatThread.threadId !== seat.threadId
            )
              return yield* invalidRequest("The engine did not hand QA to the launched seat.");
            return working(handoff);
          }
          const refusal = refusalOf(handed.failure);
          if (refusal?.code === undefined) {
            // The answer is unknown: the engine may have taken the hand-off. Read what it holds,
            // and never stop a seat it may have.
            const latest = yield* readTask(path).pipe(Effect.option);
            const recovered = Option.isSome(latest)
              ? currentQaHandoff(latest.value, run)
              : undefined;
            if (
              recovered?.state === "handed" &&
              recovered.seatThread?.environmentId === seat.machine &&
              recovered.seatThread.threadId === seat.threadId
            )
              return working(recovered);
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "The engine's answer was lost. Call delivery_seat_handoff again to recover.",
            });
          }
          const held =
            handed.failure.status === 409 && refusal.code === "conflict"
              ? yield* readHandoff({ handoff: refusal.current }, run)
              : undefined;
          const independentRefusal =
            handed.failure.status === 409 && refusal.code === "independence";
          if (authority && independentRefusal)
            yield* refusalRecord(
              {
                key: seat.key,
                seat: seat.name,
                taskId: seat.taskId,
                machine: seat.machine,
                threadId: seat.threadId,
              },
              true,
            );
          // A seat the engine refused must not go on to file receipts.
          if (
            held?.seatThread?.environmentId !== seat.machine ||
            held.seatThread.threadId !== seat.threadId
          ) {
            const cancelled = yield* orchestrator
              .cancelTask(seat.scope, {
                taskId: seat.taskId,
                clientRequestId: "handoff-refused",
                reason: "The delivery engine refused this QA hand-off.",
              })
              .pipe(Effect.option);
            if (
              authority &&
              independentRefusal &&
              (Option.isNone(cancelled) || cancelled.value.taskId !== seat.taskId)
            )
              return yield* invalidRequest("Could not verify cancellation of the refused QA seat.");
          }
          if (independentRefusal)
            return yield* invalidRequest(
              seat.otherSeats.length > 0
                ? `That QA seat shares the builder's model family; pick another seat (seat: ${seat.otherSeats.join(", ")})`
                : "That QA seat shares the builder's model family, and no other QA gate seat can be launched.",
            );
          if (held === undefined) return yield* engineFailure(handed.failure, "hand off QA");
          current = held;
          if (current.state === "delivered" || current.state === "fallen-back")
            return { state: current.state, handoff: current };
        }

        if (!current.seatThread?.threadId || !current.seatThread.environmentId)
          return yield* invalidRequest("Missing QA seat identity.");
        const childId = ThreadId.make(current.seatThread.threadId);
        const machine = EnvironmentId.make(current.seatThread.environmentId);
        const local = machine === environmentId;
        let taskId;
        let remote: OrchestrationV2RemoteTaskChild | undefined;
        if (local) {
          const child = yield* findThread(childId);
          if (child?.lineage.parentThreadId !== threadId || child.forkedFrom?.type !== "node")
            return yield* invalidRequest(
              "This run's QA hand-off has no delegated child of this lead.",
            );
          taskId = child.forkedFrom.nodeId;
        } else {
          if (!authority || caller.linkedEnvironments === false)
            return yield* invalidRequest("This run's QA hand-off belongs to another environment.");
          const { subagents } = yield* threads
            .getThreadRecords(threadId, ["subagents"])
            .pipe(Effect.mapError(() => invalidRequest("Cannot verify the linked QA task.")));
          const matches = subagents.filter(
            ({ remoteChild: peer }) =>
              peer?.environmentId === machine &&
              peer.threadId === childId &&
              peer.boardCheck?.role === "test" &&
              peer.boardCheck.candidate === authority.candidate,
          );
          if (matches.length !== 1)
            return yield* invalidRequest("Cannot verify the linked QA task.");
          taskId = matches[0]!.id;
          remote = matches[0]!.remoteChild;
        }
        const status = yield* orchestrator.taskStatus(caller, taskId);
        if (
          local
            ? status.childThreadId !== childId
            : status.remoteChild?.environmentId !== machine ||
              status.remoteChild.threadId !== childId
        )
          return yield* invalidRequest("The delegated task does not match the handed QA thread.");
        if (
          status.workState !== "result_available" ||
          status.hasPendingChildRuns ||
          !status.latestTerminalStatus
        )
          return working(current);

        const latest = yield* readTask(path);
        if (!isLead(latest)) return yield* notLead();
        const handoff = currentQaHandoff(latest, run);
        if (
          latest.council?.run !== run ||
          (authority &&
            (latest.held !== false ||
              latest.council.candidate !== authority.candidate ||
              (latest.card?.run ?? latest.run)?.execution?.mode !== "lead")) ||
          !handoff ||
          handoff.seatThread?.threadId !== childId ||
          handoff.seatThread.environmentId !== machine
        )
          return yield* invalidRequest(
            "The run or its QA hand-off changed. Read the current board task.",
          );
        if (handoff.state === "delivered" || handoff.state === "fallen-back")
          return { state: handoff.state, handoff };
        if (handoff.state !== "handed" || handoff.id !== current.id)
          return yield* invalidRequest("The QA hand-off changed. Read the current board task.");

        const received = new Set(
          latest.qaReceipts
            ?.filter((receipt) => receipt.run === run && receipt.seat === handoff.seat)
            .map((receipt) => receipt.acceptance?.index),
        );
        if (authority && authority.candidate && status.latestTerminalStatus === "completed") {
          const candidate = authority.candidate;
          const acceptance = latest.acceptance ?? [];
          const checklist = canonicalJsonDigest(acceptance);
          let proof;
          if (remote) {
            if (
              !forwarding ||
              !remote.runId ||
              !remote.boardCheck ||
              remote.boardCheck.checklist !== checklist
            )
              return yield* invalidRequest("The linked QA assignment has changed.");
            const read = yield* forwarding.readThread(caller, machine, {
              threadId: childId,
              limit: 1,
              runLimit: 1,
            });
            const origin = read.thread.delegatedFrom;
            proof = read.boardQa;
            if (
              read.thread.threadId !== childId ||
              origin?.environmentId !== environmentId ||
              origin.threadId !== threadId ||
              origin.boardCheck?.assignment !== remote.boardCheck.assignment ||
              origin.boardCheck.role !== "test" ||
              origin.boardCheck.candidate !== candidate ||
              !proof ||
              proof.runId !== remote.runId ||
              proof.assignment !== remote.boardCheck.assignment
            )
              return yield* invalidRequest("The peer has not verified this QA checkout.");
          } else {
            proof = yield* inspect(childId, {
              candidate,
              assignment: run,
              checklist,
              acceptanceCount: acceptance.length,
            });
          }
          const fresh = yield* readTask(path);
          const active = yield* authorityFor(task.id, fresh, environmentId, threadId);
          const still = currentQaHandoff(fresh, run);
          if (
            !active ||
            active.candidate !== candidate ||
            canonicalJsonDigest(fresh.acceptance ?? []) !== checklist ||
            still?.state !== "handed" ||
            still.id !== current.id ||
            still.seat !== handoff.seat ||
            still.seatThread?.threadId !== childId ||
            still.seatThread.environmentId !== machine ||
            !handoff.seat
          )
            return yield* invalidRequest("The QA hand-off changed before filing.");
          received.clear();
          for (const index of yield* publishBoardQa(delivery, {
            task: task.id,
            run,
            seat: handoff.seat,
            environmentId: machine,
            threadId: childId,
            coordinator: environmentId,
            holder: active.holder,
            candidate,
            acceptance,
            proof,
          }))
            received.add(index);
        }
        const reason =
          status.latestTerminalStatus !== "completed"
            ? "seat-failed"
            : (latest.acceptance ?? []).every((_, index) => received.has(index))
              ? undefined
              : "no-receipts";
        const filing = current.filing == null ? {} : { filing: current.filing };
        let settled = yield* post(
          reason ? "/qa/fallback" : "/qa/delivered",
          reason ? { ...filing, reason } : filing,
        ).pipe(Effect.result);
        if (
          reason === undefined &&
          settled._tag === "Failure" &&
          settled.failure.status === 409 &&
          refusalOf(settled.failure)?.code === "no-receipt"
        )
          settled = yield* post("/qa/fallback", { ...filing, reason: "no-receipts" }).pipe(
            Effect.result,
          );
        let body: unknown;
        if (settled._tag === "Success") {
          body = settled.success.body;
        } else {
          const refusal = refusalOf(settled.failure);
          if (settled.failure.status === 409 && refusal?.code === "stale-filing") {
            const refreshed = yield* readTask(path);
            if (!isLead(refreshed)) return yield* notLead();
            const latestHandoff = currentQaHandoff(refreshed, run);
            if (refreshed.council?.run !== run || !latestHandoff?.state)
              return yield* invalidRequest(
                "The run or its QA hand-off changed. Read the current board task.",
              );
            return latestHandoff.state === "handed"
              ? working(latestHandoff)
              : { state: latestHandoff.state, handoff: latestHandoff };
          }
          if (settled.failure.status !== 409 || refusal?.code !== "conflict")
            return yield* engineFailure(settled.failure, "settle the QA hand-off");
          body = { handoff: refusal.current };
        }
        const recorded = yield* readHandoff(body, run);
        if (
          recorded.seatThread?.environmentId !== machine ||
          recorded.seatThread.threadId !== childId ||
          (recorded.state !== "delivered" && recorded.state !== "fallen-back")
        )
          return yield* invalidRequest(
            "The engine did not return this seat's settled QA hand-off.",
          );
        return { state: recorded.state, handoff: recorded };
      },
      (effect) => handoffLock.withPermit(effect),
    ),
    fileQaReceipt: Effect.fn("SeatHandoffs.fileQaReceipt")(function* (scope, input) {
      const caller = yield* requireThreadScope(scope, "Filing a QA receipt");
      const environmentId = caller.environmentId;
      const thread = yield* findThread(caller.thread.threadId);
      const stage = Effect.fn("SeatHandoffs.stage")(function* (
        candidate: string,
        assignment: string,
        checklist: string,
        acceptanceCount: number,
      ) {
        yield* inspect(
          caller.thread.threadId,
          { candidate, assignment, checklist, acceptanceCount },
          { provider: caller.thread.providerInstanceId, input },
        );
        return {
          staged: true as const,
          qaReceipt: {
            seatThread: { environmentId, threadId: caller.thread.threadId },
            acceptance: { index: input.acceptanceIndex },
            verdict: input.verdict,
            evidence: input.evidence,
          },
        };
      });
      if (thread?.delegatedFrom || thread?.linkOrigin) {
        const check = thread.delegatedFrom?.boardCheck;
        if (
          !check?.checklist ||
          check.acceptanceCount === undefined ||
          check.role !== "test" ||
          thread.linkOrigin?.access !== "full-access" ||
          thread.linkOrigin.sessionId !== caller.thread.linkOrigin?.sessionId ||
          caller.client ||
          caller.delivery === false ||
          caller.linkedEnvironments === false
        )
          return yield* notQaSeat();
        return yield* stage(
          check.candidate,
          check.assignment,
          check.checklist,
          check.acceptanceCount,
        );
      }
      const key = yield* delivery.boardApprovalKey;
      if (!key) return yield* missingKey();
      const parentId = thread?.lineage.parentThreadId;
      if (!parentId) return yield* notQaSeat();
      const parent = yield* findThread(parentId);
      const task = boardTaskOfMarker(parent?.lineage.engineIntake);
      if (!task) return yield* notQaSeat();

      const path = `/api/tasks/${task.id}`;
      const detail = yield* readTask(path);
      const council = detail.council;
      const seat = council?.seats.find(
        (entry) =>
          (entry.seatThread === undefined ? entry.threadId : entry.seatThread?.threadId) ===
          caller.thread.threadId,
      );
      // A seat starts before the lead's attestation lands, so an early filing is asked to retry.
      if (!council?.run || !seat?.seat || !seat.actualModel)
        return yield* invalidRequest(
          "This QA seat is not attested for the task's current run yet. Finish testing, then file again; if it still fails, end your turn and report it.",
        );

      const inQa = qaGateSeats(detail).some((entry) => entry.seat === seat.seat);
      const handoff = detail.handoffs?.find(
        (entry) =>
          entry.run === council.run &&
          entry.stage === "qa" &&
          entry.seat === seat.seat &&
          entry.seatThread?.threadId === caller.thread.threadId,
      );
      const seatThread =
        seat.seatThread === undefined
          ? {
              environmentId: handoff?.seatThread?.environmentId ?? environmentId,
              threadId: caller.thread.threadId,
            }
          : seat.seatThread;
      if ((!inQa && !handoff) || seatThread?.environmentId !== environmentId)
        return yield* notQaSeat();

      const items = detail.acceptance ?? [];
      const item = items[input.acceptanceIndex];
      if (item === undefined) return yield* checklistChanged(items);
      const authority = yield* authorityFor(task.id, detail, environmentId, parentId);
      if (authority?.candidate)
        return yield* stage(
          authority.candidate,
          council.run,
          canonicalJsonDigest(items),
          items.length,
        );
      const digest = yield* Effect.tryPromise({
        try: () => crypto.subtle.digest("SHA-256", new TextEncoder().encode(item)),
        catch: () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Could not hash the acceptance item.",
          }),
      });
      const hash = Hex.encode(new Uint8Array(digest).subarray(0, 8));
      const filed = yield* delivery
        .boardThreadAct({
          method: "POST",
          path: `${path}/qa-receipts`,
          body: {
            ...authorityBody(authority),
            run: council.run,
            seat: seat.seat,
            seatThread,
            acceptance: { index: input.acceptanceIndex, hash },
            verdict: input.verdict,
            evidence: input.evidence,
            filedBy: environmentId,
            key,
          },
        })
        .pipe(Effect.result);
      if (filed._tag === "Failure") {
        const refusal = refusalOf(filed.failure);
        if (
          refusal?.code === "invalid-field" &&
          (refusal.field === "acceptance.hash" || refusal.field === "acceptance.index")
        ) {
          const latest = yield* readTask(path);
          return yield* checklistChanged(latest.acceptance ?? []);
        }
        return yield* engineFailure(filed.failure, "file the QA receipt");
      }
      return yield* decodeReceipt(filed.success.body).pipe(
        Effect.mapError(() => invalidRequest("The engine did not return a QA receipt.")),
      );
    }),
  });
});

export const layer = Layer.effect(SeatHandoffs, make);

const turnedOff = () => Effect.fail(invalidRequest("Delivery is turned off."));

/** Inert service, for suites that only need the tool surface to resolve. */
export const layerTest = Layer.succeed(
  SeatHandoffs,
  SeatHandoffs.of({ attestSeat: turnedOff, fileQaReceipt: turnedOff, handQa: turnedOff }),
);
