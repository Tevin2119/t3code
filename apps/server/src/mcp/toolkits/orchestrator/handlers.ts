import {
  type BoardAgentTaskToolInput,
  type ObjectivesAgentToolInput,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { OrchestratorToolkit } from "./tools.ts";
import * as Effect from "effect/Effect";

import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ThreadHandoff from "../../../peer/handoff/ThreadHandoff.ts";
import { readCaller } from "../../threadAccess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";
import * as BoardAgentTools from "../../../delivery/BoardAgentTools.ts";
import * as Objectives from "../../../objectives/ObjectivesService.ts";
import * as DeliveryAgentAccess from "../../../delivery/deliveryAgentAccess.ts";
import * as BoardThreadTasks from "../../../delivery/BoardThreadTasks.ts";
import * as NativeBuildExecution from "../../../delivery/NativeBuildExecution.ts";
import * as SeatHandoffs from "../../../delivery/SeatHandoffs.ts";
import * as ServeUpdates from "../../../delivery/ServeUpdates.ts";

/** A board read: no caller needed, so a linked environment's agent can read here too. */
const boardRead = <P, A>(
  run: (
    service: BoardAgentTools.BoardAgentTools["Service"],
    scope: McpInvocationContext.McpInvocationScope,
    params: P,
  ) => Effect.Effect<A, OrchestratorMcpFailure>,
) =>
  McpToolAccess.reads((params: P) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* BoardAgentTools.BoardAgentTools;
      return yield* run(service, scope, params);
    }),
  );
/**
 * A board, task or engine change. `deliveryAgentAccess` decides it, as it does for the same
 * actions over WebSocket; the change is recorded as the calling thread's.
 */
const boardWrite = <P, A, R = never>(
  action:
    | DeliveryAgentAccess.DeliveryAgentAction
    | ((params: P) => DeliveryAgentAccess.DeliveryAgentAction),
  run: (
    service: BoardAgentTools.BoardAgentTools["Service"],
    scope: McpInvocationContext.McpInvocationScope,
    params: P,
  ) => Effect.Effect<A, OrchestratorMcpFailure, R>,
) =>
  McpToolAccess.writes(
    (params: P) =>
      Effect.gen(function* () {
        const caller = yield* readCaller();
        const required = typeof action === "function" ? action(params) : action;
        const missing = DeliveryAgentAccess.missingDeliveryScope(
          DeliveryAgentAccess.mcpCallerScopes(caller),
          required,
        );
        if (missing !== null)
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `This caller cannot ${required === "maintain" ? "use the saved delivery approval key" : "change boards or tasks"} here: it needs ${missing}.`,
          });
        const service = yield* BoardAgentTools.BoardAgentTools;
        return yield* run(service, caller.scope, params);
      }),
    { linkedCallers: "allowed" },
  );

const objectivesFailure = (error: { readonly reason: string; readonly message: string }) =>
  new OrchestratorMcpFailure({
    code: error.reason === "not-found" ? "invalid_request" : "orchestration_error",
    message: error.message,
  });

const objectiveRequired = new OrchestratorMcpFailure({
  code: "invalid_request",
  message: "Name the objective's id in `objective`; `list` shows them.",
});

const handlers = {
  objectives: McpToolAccess.either(
    (input) => input.action !== "update",
    McpToolAccess.reads((input: ObjectivesAgentToolInput) =>
      Effect.gen(function* () {
        const service = yield* Objectives.optional;
        if (input.action === "list")
          return yield* service.list(input.product === undefined ? {} : { product: input.product });
        if (input.objective === undefined) return yield* objectiveRequired;
        return { objectives: [yield* service.get(input.objective)] };
      }).pipe(
        Effect.mapError((error) =>
          error._tag === "ObjectivesError" ? objectivesFailure(error) : error,
        ),
      ),
    ),
    McpToolAccess.writes((input: ObjectivesAgentToolInput) =>
      Effect.gen(function* () {
        const { objective, status, progress } = input;
        if (objective === undefined) return yield* objectiveRequired;
        if (status === undefined && progress === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "An update needs `status`, `progress`, or both.",
          });
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* Objectives.optional;
        const updated = yield* service.update(
          {
            id: objective,
            ...(status === undefined ? {} : { status }),
            ...(progress === undefined ? {} : { progress }),
          },
          scope.thread === undefined ? "agent" : `agent:${scope.thread.threadId}`,
        );
        return { objectives: [updated] };
      }).pipe(
        Effect.mapError((error) =>
          error._tag === "ObjectivesError" ? objectivesFailure(error) : error,
        ),
      ),
    ),
  ),
  delivery_engine_lifecycle: boardWrite("maintain", (service, scope, input) =>
    Effect.gen(function* () {
      const { action } = input;
      if (action === "stop" || action === "restart")
        return yield* service.engineLifecycle({ action });
      const serve = yield* ServeUpdates.ServeUpdates;
      return yield* serve.serve(ServeUpdates.callerOf(scope), { ...input, action });
    }).pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            code:
              error.reason === "refused" || error.reason === "invalid"
                ? "invalid_request"
                : "orchestration_error",
            message: error.detail,
          }),
      ),
    ),
  ),
  delivery_deployments: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "get",
    boardRead((service, scope, input) => service.deployments(scope, input)),
    boardWrite("maintain", (service, scope, input) => service.deployments(scope, input)),
  ),
  delivery_board: McpToolAccess.either(
    (input) => input.action === "list",
    boardRead((service, scope, input) => service.board(scope, input)),
    boardWrite("change", (service, scope, input) => service.board(scope, input)),
  ),
  delivery_task: McpToolAccess.either(
    (input) => input.action === "get",
    boardRead((service, scope, input) => service.task(scope, input)),
    boardWrite(
      (input: BoardAgentTaskToolInput) => (input.action === "repair-qa" ? "maintain" : "change"),
      (service, scope, input) => service.task(scope, input),
    ),
  ),
  delivery_tasks: McpToolAccess.either(
    (input) => input.action === "list",
    boardRead((service, scope, input) => service.tasks(scope, input)),
    boardWrite("change", (service, scope, input) => service.tasks(scope, input)),
  ),
  delivery_read: McpToolAccess.reads(({ environmentId, ...input }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const forwarding = yield* PeerForwarding.PeerForwarding;
      return yield* forwarding.readDelivery(scope, input, environmentId);
    }),
  ),
  delivery_native_build_step: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* NativeBuildExecution.NativeBuildExecution;
      return yield* service.step(scope, input);
    }).pipe(Effect.provide(NativeBuildExecution.layer)),
  ),
  delivery_file_task: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* BoardThreadTasks.BoardThreadTasks;
      return yield* service.request(scope, input);
    }),
  ),
  delivery_qa_receipt: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* SeatHandoffs.SeatHandoffs;
      return yield* service.fileQaReceipt(scope, input);
    }),
  ),
  delivery_seat_handoff: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* SeatHandoffs.SeatHandoffs;
      return yield* service.handQa(scope, input);
    }),
  ),
  orchestrator_capabilities: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.capabilities(scope, input);
    }),
  ),
  delegate_task: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.delegateTask(scope, input);
    }),
  ),
  task_status: McpToolAccess.actsAsCaller(({ taskId }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.taskStatus(scope, taskId);
    }),
  ),
  task_cancel: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.cancelTask(scope, input);
    }),
  ),
  t3_workflow_stop: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const { threads } = yield* readCaller();
        return yield* threads.stopWorkflow(input).pipe(
          Effect.as({}),
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code:
                  cause.reason === "unavailable" || cause.reason === "stop-failed"
                    ? "orchestration_error"
                    : "invalid_request",
                message: cause.message,
              }),
          ),
        );
      }),
  ),
  // Claude can start a turn by itself before T3 starts its run, so a live-run check would refuse the mark.
  t3_background_wait: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_background_wait");
      return yield* threads
        .awaitBackgroundTasks({
          threadId: caller.thread.threadId,
          taskIds: input.taskIds,
          awaited: input.waiting ?? true,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code:
                  cause.reason === "unmatched"
                    ? "task_not_found"
                    : cause.reason === "unsupported"
                      ? "invalid_request"
                      : "orchestration_error",
                message: cause.message,
              }),
          ),
        );
    }),
  ),
  schedule_task: McpToolAccess.either(
    (input) => input.scheduledTaskId === undefined,
    McpToolAccess.startsThreads(
      () => ({}),
      ({ prompt, schedule, ...input }) =>
        Effect.gen(function* () {
          if (prompt === undefined || schedule === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "A new scheduled task needs `prompt` and `schedule`.",
            });
          }
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.scheduleTask(scope, { ...input, prompt, schedule });
        }),
      // A scheduled run starts long after its caller, with nothing to carry the link.
      { refused: "schedule tasks in this environment" },
    ),
    McpToolAccess.writes(
      ({ scheduledTaskId, prompt, title, schedule, enabled, freshSession, bindToCurrentThread }) =>
        Effect.gen(function* () {
          if (scheduledTaskId === undefined) return yield* Effect.die("unreachable");
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.updateScheduledTask(scope, {
            scheduledTaskId,
            prompt,
            title,
            schedule,
            enabled,
            freshSession,
            bindToCurrentThread,
          });
        }),
    ),
  ),
  list_scheduled_tasks: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.listScheduledTasks(scope, input);
    }),
  ),
  delete_scheduled_task: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.deleteScheduledTask(scope, input);
    }),
  ),
  request_secret: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.requestSecret(scope, input);
    }),
  ),
  create_threads: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.createThreads(scope, input);
    }),
  ),
  t3_thread_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.listThreads(scope, input);
    }),
  ),
  t3_thread_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.readThread(scope, input);
    }),
  ),
  t3_thread_update: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
        return yield* service.update(scope, input);
      }),
  ),
  t3_thread_send: McpToolAccess.afterForwarding(
    McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.sendToThread(scope, input);
        }),
    ),
    // There the thread's parent is here, so only this side can make a follow-up a task.
    (input, environmentId, sent) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const remote = yield* RemoteDelegation.RemoteDelegation;
        return yield* remote.followUp(scope, environmentId, input, sent);
      }),
  ),
  t3_thread_wait: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.waitForThread(scope, input);
    }),
  ),
  t3_thread_handoff: McpToolAccess.writesThreads(
    () => [],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const handoff = yield* ThreadHandoff.ThreadHandoff;
        // An agent only asks: the user confirms in the thread and picks the machine.
        const proposed = yield* handoff
          .propose(scope, {
            environmentId: input.environmentId,
            projectId: input.projectId,
            continuationPrompt: input.continuationPrompt,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code:
                    error.reason === "not_found"
                      ? "thread_not_found"
                      : error.reason === "refused"
                        ? "invalid_request"
                        : "orchestration_error",
                  message: error.message,
                }),
            ),
          );
        return {
          state: "proposed" as const,
          environmentId: proposed.environmentId ?? null,
          label: proposed.label ?? null,
          message: `The user was asked to confirm the move${
            proposed.label === undefined ? "" : ` to ${proposed.label}`
          } in a card. End your turn: the thread moves if they accept and stays here if they decline. Do not ask again.`,
        };
      }),
  ),
  t3_environment_links: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const forwarding = yield* PeerForwarding.PeerForwarding;
      return yield* forwarding.links(scope);
    }),
  ),
  // A link lets every agent here reach the other environment, so it is an
  // environment setting: full access, and never for linked work.
  t3_environment_link: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const requests = yield* PeerLinkRequests.PeerLinkRequests;
      return yield* requests.request(scope, input);
    }),
  ),
  t3_environment_unlink: McpToolAccess.writesEnvironment(({ environmentId }) =>
    Effect.gen(function* () {
      const links = yield* PeerLinks.PeerLinks;
      const result = yield* links
        .unlink(environmentId)
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      return { environmentId, ...result };
    }),
  ),
  t3_thread_interrupt: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.interruptThread(scope, input);
      }),
  ),
} satisfies McpToolAccess.Handlers<typeof OrchestratorToolkit.tools>;

export const layer = McpToolAccess.toLayer(OrchestratorToolkit, handlers);
