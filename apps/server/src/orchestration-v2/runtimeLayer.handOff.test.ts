import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";
import { leadHandoffCommands, leadHandoffThreadId } from "../delivery/LimitedSeatSwap.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  TurnItemId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { type OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionReplay from "../../testkit/ProjectionReplay.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { layerNoTaskFolders } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const layerPlatformTest = Layer.mergeAll(
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
    runForThread: () => Effect.succeed({ status: "no-script" }),
  }),
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-runtime-layer-",
});

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const alternateInstanceId = ProviderInstanceId.make("codex_alternate");

const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(layerServerConfig),
  Layer.provide(layerPlatformTest),
  Layer.provide(FetchHttpClient.layer),
);

const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(layerVcsDriverRegistryTest),
);
const layerGitWorkflowTest = Layer.merge(
  Layer.mock(GitWorkflow.GitWorkflowService)({
    pruneWorktrees: () => Effect.void,
    createWorktree: () => Effect.succeed({} as never),
  }),
  layerNoTaskFolders,
);
const layerProjectServiceTest = Layer.mock(ProjectService.ProjectService)({
  getById: () => Effect.succeedNone,
});

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by lifecycle tests"),
} as ProviderAdapter.ProviderAdapter["Service"];
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test",
  },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;
const alternateProviderInstance = {
  ...providerInstance,
  instanceId: alternateInstanceId,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test:alternate",
  },
  displayName: "Codex alternate test",
  orchestrationAdapter: {
    ...orchestrationAdapter,
    instanceId: alternateInstanceId,
  },
} satisfies ProviderInstance;
const claudeInstanceId = ProviderInstanceId.make("claude_test");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const claudeProviderInstance = {
  ...providerInstance,
  instanceId: claudeInstanceId,
  driverKind: claudeDriver,
  continuationIdentity: { driverKind: claudeDriver, continuationKey: "claude:test" },
  displayName: "Claude test",
  orchestrationAdapter: {
    ...orchestrationAdapter,
    instanceId: claudeInstanceId,
    driver: claudeDriver,
  },
} satisfies ProviderInstance;

const antigravityInstanceId = ProviderInstanceId.make("antigravity_test");
const antigravityDriver = ProviderDriverKind.make("antigravity");
const antigravityProviderInstance = {
  ...providerInstance,
  instanceId: antigravityInstanceId,
  driverKind: antigravityDriver,
  continuationIdentity: { driverKind: antigravityDriver, continuationKey: "antigravity:test" },
  displayName: "Antigravity test",
  orchestrationAdapter: {
    ...orchestrationAdapter,
    instanceId: antigravityInstanceId,
    driver: antigravityDriver,
    getCapabilities: () =>
      Effect.succeed({
        ...CodexProviderCapabilities,
        turns: { ...CodexProviderCapabilities.turns, supportsNativeGoals: true },
      }),
  },
} satisfies ProviderInstance;

const layerTestProviderInstanceRegistry = Layer.merge(
  ModelManifest.layerTest,
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(
        [
          providerInstance,
          alternateProviderInstance,
          claudeProviderInstance,
          antigravityProviderInstance,
        ].find((instance) => instanceId === instance.instanceId),
      ),
    listInstances: Effect.succeed([
      providerInstance,
      alternateProviderInstance,
      claudeProviderInstance,
      antigravityProviderInstance,
    ]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  }),
);

const seedProject = (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
  readonly createdAt: string;
}) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: input.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: input.defaultModelSelection,
        scripts: [],
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      },
    }),
  );

// Read-only oracle: projections still equal a replay of these unpruned test logs.
const layerProjectionReplayTest = ProjectionReplay.layer.pipe(
  Layer.provide(
    Layer.merge(
      EventStore.layerFromOrchestrationEventStore.pipe(
        Layer.provide(RuntimeLayer.layerEventInfrastructure),
      ),
      ProjectionStore.layer,
    ),
  ),
);

const layerTest = Layer.mergeAll(
  RuntimeLayer.layer,
  layerProjectionReplayTest,
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  EffectOutbox.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(layerProjectServiceTest),
  Layer.provide(layerPlatformTest),
  Layer.provide(FetchHttpClient.layer),
);

it.layer(layerTest)("OrchestrationV2LayerLive", (it) => {
  it.effect.each(["failed", "stop", "interrupt", "held"] as const)(
    "notifies the sender once only for terminal start failure (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sender = ThreadId.make(`send-failure-sender:${outcome}`);
        const target = ThreadId.make(`send-failure-target:${outcome}`);
        for (const threadId of [sender, target]) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${threadId}`),
            threadId,
            projectId: ProjectId.make(`send-failure-project:${outcome}`),
            title: threadId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: "/tmp/send-failure",
            createdBy: "user",
            creationSource: "web",
          });
        }
        if (outcome === "held") {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send-failure-active:${outcome}`),
            threadId: target,
            messageId: MessageId.make(`send-failure-active:${outcome}`),
            text: "Active work",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`send-failure-message:${outcome}`),
          threadId: target,
          messageId: MessageId.make(`send-failure-message:${outcome}`),
          text: "Report the result",
          attachments: [],
          senderThreadId: sender,
          createdBy: "agent",
          creationSource: "mcp",
          dispatchMode: { type: outcome === "held" ? "queue_after_active" : "start_immediately" },
        });
        const before = yield* orchestrator.getThreadProjection(target);
        const run = before.runs[0]!;
        if (outcome !== "failed") {
          if (outcome === "stop")
            yield* orchestrator.dispatch({
              type: "thread.stop",
              commandId: CommandId.make(`send-failure-stop:${outcome}`),
              threadId: target,
            });
          if (outcome === "interrupt")
            yield* orchestrator.dispatch({
              type: "run.interrupt",
              commandId: CommandId.make(`send-failure-interrupt:${outcome}`),
              threadId: target,
              runId: run.id,
            });
          if (outcome !== "held") yield* worker.drain();
          const senderState = yield* orchestrator.getThreadProjection(sender);
          assert.deepEqual(senderState.turnItems, []);
          assert.deepEqual(senderState.runs, []);
          if (outcome === "held") {
            assert.equal(
              (yield* orchestrator.getThreadProjection(target)).runs.at(-1)?.status,
              "queued",
            );
            yield* (yield* EffectOutbox.EffectOutboxV2).cancelUnsettled({
              threadId: target,
              effectTypes: ["provider-turn.start"],
              reason: "Held-message fixture finished",
            });
          }
          return;
        }
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`send-failure-remove-session:${outcome}`),
              type: "provider-thread.updated",
              threadId: target,
              occurredAt: now,
              payload: { ...before.providerThreads[0]!, providerSessionId: null },
            },
          ],
        });
        for (let attempt = 0; attempt < 5; attempt++) {
          yield* worker.drain();
          yield* TestClock.adjust("30 seconds");
        }
        yield* worker.drain();
        const failed = yield* orchestrator.getThreadProjection(target);
        assert.equal(failed.runs[0]!.status, "failed");
        const failure = failed.turnItems.find((item) => item.type === "error");
        assert.isDefined(failure);
        const source = yield* orchestrator.getThreadProjection(sender);
        const notices = source.turnItems.filter((item) => item.type === "system_notice");
        assert.lengthOf(notices, 1);
        assert.equal(notices[0]!.runId, null);
        assert.include(notices[0]!.message, failure.failure.message);
        assert.include(notices[0]!.message, "Report the result");
        assert.include(notices[0]!.message, target);
        assert.deepEqual(source.runs, []);
        assert.deepEqual(source.providerTurns, []);
        assert.isUndefined(failed.runs.find((candidate) => candidate.id !== run.id));
      }),
  );

  it.effect.each(["with-sender", "without-sender"] as const)(
    "notifies the sender when a queued send fails at start (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sender = ThreadId.make(`send-failure-queued-sender:${outcome}`);
        const target = ThreadId.make(`send-failure-queued-target:${outcome}`);
        for (const threadId of [sender, target]) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${threadId}`),
            threadId,
            projectId: ProjectId.make(`send-failure-queued-project:${outcome}`),
            title: threadId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: "/tmp/send-failure-queued",
            createdBy: "user",
            creationSource: "web",
          });
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`send-failure-queued-active:${outcome}`),
          threadId: target,
          messageId: MessageId.make(`send-failure-queued-active:${outcome}`),
          text: "Active work",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`send-failure-queued-message:${outcome}`),
          threadId: target,
          messageId: MessageId.make(`send-failure-queued-message:${outcome}`),
          text: "/goal pause",
          attachments: [],
          ...(outcome === "with-sender" ? { senderThreadId: sender } : {}),
          scheduledTaskId: ScheduledTaskId.make(`send-failure-queued-task:${outcome}`),
          createdBy: "agent",
          creationSource: "mcp",
          dispatchMode: { type: "queue_after_active" },
        });
        const queued = yield* orchestrator.getThreadProjection(target);
        assert.deepEqual(
          queued.runs.map((run) => run.status),
          ["starting", "queued"],
        );
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make(`send-failure-queued-interrupt:${outcome}`),
          threadId: target,
          runId: queued.runs[0]!.id,
          holdQueue: true,
        });
        yield* worker.drain();
        const interrupted = yield* orchestrator.getThreadProjection(target);
        assert.equal(interrupted.runs[0]!.status, "interrupted");
        assert.equal(interrupted.runs[1]!.status, "queued");
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`send-failure-queued-select:${outcome}`),
          threadId: target,
          modelSelection: { ...modelSelection, instanceId: claudeInstanceId },
        });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`send-failure-queued-resume:${outcome}`),
          threadId: target,
        });
        yield* orchestrator.resumeQueuedRuns;
        yield* orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.runId === queued.runs[1]!.id &&
              stored.event.payload.status === "failed",
          ),
          Stream.runHead,
        );
        yield* worker.drain();
        yield* worker.drain();
        const failed = yield* orchestrator.getThreadProjection(target);
        const failedRun = failed.runs.find((run) => run.id === queued.runs[1]!.id);
        assert.equal(failedRun?.status, "failed");
        assert.isNull(failedRun?.startedAt);
        const failure = failed.turnItems.find(
          (item) => item.type === "error" && item.runId === queued.runs[1]!.id,
        );
        assert.isDefined(failure);
        if (failure?.type !== "error") return;
        assert.equal(failure.title, "Queued provider could not start");
        assert.equal(
          (yield* outbox.get(`effect:send-failure-notice:${queued.runs[1]!.id}`))._tag,
          outcome === "with-sender" ? "Some" : "None",
        );
        const source = yield* orchestrator.getThreadProjection(sender);
        const notices = source.turnItems.filter((item) => item.type === "system_notice");
        if (outcome === "without-sender") {
          assert.deepEqual(notices, []);
          assert.deepEqual(source.runs, []);
          return;
        }
        assert.lengthOf(notices, 1);
        assert.equal(notices[0]!.runId, null);
        if (notices[0]!.type !== "system_notice") return;
        assert.include(notices[0]!.message, failure.failure.message);
        assert.include(notices[0]!.message, "/goal pause");
        assert.include(notices[0]!.message, target);
        assert.deepEqual(source.runs, []);
        assert.deepEqual(source.providerTurns, []);
      }),
  );
});

it.layer(layerTest)("OrchestrationV2LayerLive lifecycle", (it) => {
  it.effect.each(["usage_limit", "provider_error", "validation_error"] as const)(
    "handles a queued message after a %s failure",
    (failureClass) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`runtime-layer-failed-queue-${failureClass}`);

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Failed queue",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        for (const index of [0, 1]) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:message:${index}`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:${index}`),
            text: index === 0 ? "Active" : "Queued",
            attachments: [],
            modelSelection,
            dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
          });
        }

        const before = yield* orchestrator.getThreadProjection(threadId);
        const activeRun = before.runs.find((run) => run.status === "starting");
        const queuedRun = before.runs.find((run) => run.status === "queued");
        assert.isDefined(activeRun);
        assert.isDefined(queuedRun);
        assert.isNotNull(activeRun.rootNodeId);

        const promotedRunIds = yield* Queue.unbounded<RunId>();
        const heldRunIds = yield* Queue.unbounded<RunId>();
        const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
        yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.runForEach((stored) =>
            stored.event.type !== "run.updated"
              ? Effect.void
              : stored.event.payload.status === "starting"
                ? Queue.offer(promotedRunIds, stored.event.payload.id)
                : stored.event.payload.queueHeld === true
                  ? Queue.offer(heldRunIds, stored.event.payload.id)
                  : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:error`),
              type: "turn-item.updated",
              threadId,
              runId: activeRun.id,
              nodeId: activeRun.rootNodeId,
              providerInstanceId: activeRun.providerInstanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`${threadId}:error`),
                type: "error",
                threadId,
                runId: activeRun.id,
                nodeId: activeRun.rootNodeId,
                providerThreadId: activeRun.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "failed",
                title: "Provider failure",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: failureClass,
                  message: "Provider failed.",
                  code: "provider_failed",
                  retryable: null,
                  ...(failureClass === "usage_limit"
                    ? { resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })) }
                    : {}),
                },
              },
            },
            {
              id: EventId.make(`${threadId}:failed`),
              type: "run.updated",
              threadId,
              runId: activeRun.id,
              nodeId: activeRun.rootNodeId,
              providerInstanceId: activeRun.providerInstanceId,
              occurredAt: now,
              payload: { ...activeRun, status: "failed", completedAt: now },
            },
          ],
        });

        if (failureClass === "validation_error") {
          assert.equal(yield* Queue.take(promotedRunIds), queuedRun.id);
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.isFalse(after.runs.find((run) => run.id === queuedRun.id)?.queueHeld === true);
          return;
        }
        if (failureClass === "provider_error") {
          assert.equal(yield* Queue.take(heldRunIds), queuedRun.id);
          const held = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(held.runs.find((run) => run.id === queuedRun.id)?.status, "queued");
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make(`${threadId}:resume`),
            threadId,
          });
          assert.equal(yield* Queue.take(promotedRunIds), queuedRun.id);
          return;
        }
        yield* orchestrator.resumeQueuedRuns;
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(after.runs.find((run) => run.id === queuedRun.id)?.status, "queued");
        assert.isFalse(after.turnItems.some((item) => item.runId === queuedRun.id));
        const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        );
        assert.equal(shell?.latestRunId, activeRun.id);
        assert.equal(shell?.status, "failed");
        assert.equal(shell?.lastErrorClass, "usage_limit");
      }),
  );
});

/**
 * A thread whose first run failed on a usage limit that resets in a minute. `queueBehind` leaves a
 * message queued behind that run, which the limit holds without writing a hold on it.
 */
const failLimitedLead = Effect.fn("failLimitedLead")(function* (
  name: string,
  options?: { readonly queueBehind?: boolean },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const events = yield* EventSink.EventSinkV2;
  const threadId = ThreadId.make(name);
  const projectId = ProjectId.make(`${name}:project`);
  const now = yield* DateTime.now;
  yield* seedProject({
    projectId,
    title: "Hand-off project",
    workspaceRoot: process.cwd(),
    defaultModelSelection: modelSelection,
    createdAt: DateTime.formatIso(now),
  });
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`${name}:create`),
    threadId,
    projectId,
    title: "Limited lead",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`${name}:start`),
    threadId,
    messageId: MessageId.make(`${name}:start`),
    text: "Start work.",
    attachments: [],
    dispatchMode: { type: "defer_start" },
    createdBy: "user",
    creationSource: "web",
  });
  if (options?.queueBehind === true) {
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`${name}:queue`),
      threadId,
      messageId: MessageId.make(`${name}:queue`),
      text: "Follow up.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });
  }
  const [source] = (yield* orchestrator.getThreadProjection(threadId)).runs as [
    OrchestrationV2Run,
    ...Array<OrchestrationV2Run>,
  ];
  const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
  yield* events.write({
    events: [
      {
        id: EventId.make(`${name}:failed`),
        type: "run.updated",
        threadId,
        occurredAt: now,
        payload: { ...source, status: "failed", completedAt: now },
      },
      {
        id: EventId.make(`${name}:error`),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`${name}:error`),
          type: "error",
          threadId,
          runId: source.id,
          nodeId: source.rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "failed",
          title: "Usage limit reached",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          failure: {
            class: "usage_limit",
            message: "Plan limit reached.",
            code: "usageLimitExceeded",
            retryable: null,
            resetAt,
          },
        },
      },
    ],
  });
  const shellOf = Effect.map(orchestrator.getShellSnapshot(), (snapshot) =>
    snapshot.threads.find((thread) => thread.id === threadId)!,
  );
  return { orchestrator, threadId, source, resetAt, now, shellOf };
});

it.layer(layerTest)("usage-limit recovery", (it) => {
  it.effect("hands a limited lead on to a linked thread once, and stops its own resume", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, source, resetAt, now, shellOf } =
        yield* failLimitedLead("limited-lead");
      // Left alone, the recovery worker would arm this thread and resume it at the reset.
      assert.isNotNull(limitRecoveryCommand(yield* shellOf, true, DateTime.toEpochMillis(now)));

      const substitute = { instanceId: alternateInstanceId, model: "gpt-5.4" };
      const handOff = leadHandoffCommands({
        threadId,
        title: "Limited lead",
        runId: source.id,
        resetAt,
        substitute,
      });
      // The notice's button pressed twice: every command is sent again.
      for (const command of [...handOff, ...handOff]) yield* orchestrator.dispatch(command);

      const target = leadHandoffThreadId(source.id);
      const continued = yield* orchestrator.getThreadProjection(target);
      assert.deepInclude(continued.thread.lineage, {
        parentThreadId: threadId,
        relationshipToParent: "fork",
      });
      assert.deepEqual(continued.thread.forkedFrom, { type: "run", threadId, runId: source.id });
      assert.lengthOf(continued.runs, 1);
      assert.equal(continued.runs[0]?.providerInstanceId, alternateInstanceId);

      const old = yield* shellOf;
      assert.deepInclude(old.limitRecovery, { runId: source.id, autoResume: false });
      assert.isNull(limitRecoveryCommand(old, true, Date.parse(resetAt)));
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);

      // "Resume at reset" pressed on the old thread: refused, and the recovery stays disarmed.
      const rearm = yield* Effect.flip(
        orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("limited-lead:rearm"),
          threadId,
          limitRecovery: { runId: source.id, resetAt, autoResume: true },
        }),
      );
      assert.include(String(rearm.cause), "continues in a linked thread");
      assert.deepInclude((yield* shellOf).limitRecovery, { autoResume: false });
      // Snoozing the old thread until its reset resumes nothing, so it stays allowed.
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("limited-lead:snooze"),
        threadId,
        limitRecovery: { runId: source.id, resetAt, snooze: true },
      });
      assert.deepInclude((yield* shellOf).limitRecovery, { autoResume: false, snooze: true });
      // A resume that still reaches the old thread starts no run there.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("limited-lead:resume"),
        messageId: MessageId.make("limited-lead:resume"),
        threadId,
        usageLimitContinuationOfRunId: source.id,
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
      });
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);

      // The composer's "Resume thread", a typed message, and the send the CLI and tools make.
      const send = (name: string, extra: { readonly manualContinuationOfRunId?: RunId } = {}) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`limited-lead:${name}`),
          messageId: MessageId.make(`limited-lead:${name}`),
          threadId,
          ...extra,
          text: "Continue where you left off.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          ...(name === "cli"
            ? { deliveryIntent: "auto" as const, createdBy: "agent", creationSource: "mcp" }
            : { createdBy: "user", creationSource: "web" }),
        });
      for (const refusedSend of [
        send("manual-resume", { manualContinuationOfRunId: source.id }),
        send("typed"),
        send("cli"),
      ]) {
        const refused = yield* Effect.flip(refusedSend);
        assert.equal(refused._tag, "OrchestratorThreadHandedOnError");
        assert.equal(
          refused.message,
          "This conversation continues in a linked thread. Open that thread instead of resuming this one.",
        );
      }
      const kept = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        kept.runs.map((run) => run.id),
        [source.id],
      );
      assert.lengthOf(kept.messages, 1);

      // Deleting the linked thread reopens this one.
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("limited-lead:delete-continued"),
        threadId: target,
      });
      yield* send("reopened");
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
    }),
  );

  it.effect("records the worker's arming of a handed-on run as disarmed", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, source, resetAt, shellOf } =
        yield* failLimitedLead("limited-lead-armed");
      // Handed on with nothing to disarm, as when no recovery was on record yet.
      for (const command of leadHandoffCommands({
        threadId,
        title: "Limited lead",
        runId: source.id,
        resetAt: null,
        substitute: { instanceId: alternateInstanceId, model: "gpt-5.4" },
      }))
        yield* orchestrator.dispatch(command);
      assert.isUndefined((yield* shellOf).limitRecovery?.autoResume);
      yield* orchestrator.autoArmLimitRecovery({
        commandId: CommandId.make("limited-lead-armed:auto-arm"),
        threadId,
        limitRecovery: { runId: source.id, resetAt, autoResume: true },
      });
      const old = yield* shellOf;
      assert.deepInclude(old.limitRecovery, { runId: source.id, autoResume: false });
      assert.isNull(limitRecoveryCommand(old, true, Date.parse(resetAt)));
    }),
  );
});

// The orchestrator starts a thread's queue on a runtime mode change only under a managed ceiling.
const layerRuntimeModeCeilingTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  EffectOutbox.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(
    ServerSettings.layerTest(
      {},
      {
        organization: "Example Corp",
        lockedSettings: [],
        limits: { maxRuntimeMode: "full-access" },
      },
    ),
  ),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(layerProjectServiceTest),
  Layer.provide(layerPlatformTest),
  Layer.provide(FetchHttpClient.layer),
);

it.layer(layerRuntimeModeCeilingTest)("the queue of a handed-on thread", (it) => {
  it.effect("starts no queued run while the work continues in a linked thread", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, source, resetAt } = yield* failLimitedLead(
        "limited-lead-queue",
        { queueBehind: true },
      );
      const runsOf = Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
        runs.map((run) => [run.id, run.status]),
      );
      const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      assert.notEqual(queued.queueHeld, true);
      for (const command of leadHandoffCommands({
        threadId,
        title: "Limited lead",
        runId: source.id,
        resetAt,
        substitute: { instanceId: alternateInstanceId, model: "gpt-5.4" },
      }))
        yield* orchestrator.dispatch(command);
      // The queued message picked a provider with no limit, so the limit does not hold it: only
      // the hand-off stands between it and a second run here.
      const events = yield* EventSink.EventSinkV2;
      const substitute = { instanceId: alternateInstanceId, model: "gpt-5.4" };
      const { followsThreadSelection: _follows, ...queuedMessage } =
        (yield* orchestrator.getThreadProjection(threadId)).messages.find(
          (message) => message.id === queued.userMessageId,
        )!;
      yield* events.write({
        events: [
          {
            id: EventId.make("limited-lead-queue:other-provider-message"),
            type: "message.updated",
            threadId,
            runId: queued.id,
            occurredAt: yield* DateTime.now,
            payload: queuedMessage,
          },
          {
            id: EventId.make("limited-lead-queue:other-provider"),
            type: "run.updated",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...queued,
              modelSelection: substitute,
              providerInstanceId: alternateInstanceId,
            },
          },
        ],
      });

      // The CLI's, a tool's or another client's resume learns why nothing starts.
      for (const resume of [
        orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("limited-lead-queue:resume"),
          threadId,
        }),
        orchestrator.dispatch({
          type: "queued-run.start",
          commandId: CommandId.make("limited-lead-queue:start-queued"),
          threadId,
          runId: queued.id,
        }),
      ]) {
        const refused = yield* Effect.flip(resume);
        assert.equal(refused._tag, "OrchestratorThreadHandedOnError");
        assert.equal(
          refused.message,
          "This conversation continues in a linked thread. Open that thread instead of resuming this one.",
        );
      }
      // What starts a queue with no one asking settles quietly: a mode change, and recovery.
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("limited-lead-queue:mode"),
        threadId,
        runtimeMode: "approval-required",
      });
      yield* orchestrator.resumeQueuedRuns;
      assert.deepEqual(yield* runsOf, [
        [source.id, "failed"],
        [queued.id, "queued"],
      ]);

      // Deleting the linked thread gives the queue back.
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("limited-lead-queue:delete-continued"),
        threadId: leadHandoffThreadId(source.id),
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("limited-lead-queue:resume-reopened"),
        threadId,
      });
      const reopened = yield* runsOf;
      assert.lengthOf(reopened, 2);
      assert.notEqual(reopened[1]?.[1], "queued");
    }),
  );
});
