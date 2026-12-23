import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  NodeId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  briefMessageId,
  leadMessageId,
  seatCommandId,
  turnCommandId,
  stageMessageId,
} from "./boardTaskAttempts.ts";
import * as BoardTaskExecution from "./BoardTaskExecution.ts";
import * as BoardTaskThreads from "./BoardTaskThreads.ts";
import * as BoardThreadRows from "./boardThreadRows.ts";
import {
  scratchEngine,
  scratchEngineHttp,
  type ScratchEngine,
} from "./boardThreadEngine.testkit.ts";
import {
  boardTaskOf,
  boardTaskThreadCommandId,
  boardTaskThreadId,
  createBoardTaskThread,
} from "./boardThreadMarker.ts";
import * as DeliveryService from "./DeliveryService.ts";

/** The delivery service the case runs on, holding the board approval key a server would. */
const withBoardApprovalKey = (key: string | undefined) =>
  Effect.provideServiceEffect(
    DeliveryService.DeliveryService,
    Effect.gen(function* () {
      const delivery = yield* DeliveryService.DeliveryService;
      return { ...delivery, boardApprovalKey: Effect.succeed(key) };
    }),
  );

// A board task's engine steps on the real stack: the orchestrator, ProviderTurnStartService and
// NativeTeamChat, with a scripted provider and the scratch engine. Each seat starts, wakes its
// stage turn and stops on the paths a delegated task and a team round already take.
// BoardTaskExecution.test.ts covers the rest on a store.

const ENVIRONMENT = EnvironmentId.make("471fea73-5365-4bbb-96eb-8e35be50eaec");
const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const runSelection = { instanceId, model: "test-model" };
/** What the provider says each turn ran on, which differs from the model it was asked for. */
const RAN = "test-model-0601";
const TASK = boardTaskOf("work", "task-7")!;
const THREAD = boardTaskThreadId(TASK);

/** The delivery service as the server runs it, with the scratch engine behind its client. */
const deliveryLayer = (engine: ScratchEngine, prefix: string) =>
  Layer.fresh(DeliveryService.layer(deriveProviderInstanceConfigMap)).pipe(
    Layer.provideMerge(ServerSecretStore.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
    Layer.provideMerge(Layer.succeed(HostProcess.Environment, {})),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(
      ServerSettings.layerTest({
        delivery: { enabled: true, engineUrl: "http://127.0.0.1:4320" },
      }),
    ),
    Layer.provideMerge(scratchEngineHttp(engine)),
  );

const instances = {
  listInstances: Effect.succeed([{ instanceId, driverKind: driver, enabled: true }]),
  getInstance: () => Effect.undefined,
} as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"];

/**
 * A provider that runs each turn until the case ends it, one event stream per session, and
 * reports the model it ran on. Its runs are prepared as the launch service prepares a delegated
 * task in a worktree that exists: released, once its folder is ready.
 */
const harness = Effect.fn("harness")(function* (
  name: string,
  engine: ScratchEngine,
  /** A database the case keeps across a restart, and whether the next build is that restart. */
  restart?: {
    readonly databaseLayer: Layer.Layer<SqlClient.SqlClient>;
    readonly restarted: () => boolean;
  },
) {
  const cwd = yield* checkpointWorkspace(name);
  const sessions = new Map<string, Queue.Queue<ProviderAdapter.ProviderAdapterEvent>>();
  const started: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
  const queueOf = (turn: ProviderAdapter.ProviderAdapterTurnInput) =>
    sessions.get(turn.providerThread.providerSessionId ?? "")!;
  const providerTurn = (
    turn: ProviderAdapter.ProviderAdapterTurnInput,
    status: "running" | "completed" | "interrupted",
    now: DateTime.Utc,
  ) => ({
    id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
    providerThreadId: turn.providerThread.id,
    nodeId: turn.rootNodeId,
    runAttemptId: turn.attemptId,
    nativeTurnRef: { driver, nativeId: `native:${turn.attemptId}`, strength: "strong" as const },
    ordinal: turn.providerTurnOrdinal,
    status,
    model: RAN,
    startedAt: now,
    completedAt: status === "running" ? null : now,
  });
  const end = (turn: ProviderAdapter.ProviderAdapterTurnInput, status: "interrupted") =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      yield* Queue.offer(queueOf(turn), {
        type: "provider_turn.updated",
        driver,
        threadId: turn.threadId,
        providerTurn: providerTurn(turn, status, now),
      });
      yield* Queue.offer(queueOf(turn), {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThread.id,
        providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
        runOrdinal: turn.runOrdinal,
        status,
        failure: null,
        threadDisposition: "reusable",
      });
    });
  /** The turn's answer, and its end. */
  const answer = (turn: ProviderAdapter.ProviderAdapterTurnInput, text: string) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const id = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
      yield* Queue.offer(queueOf(turn), {
        type: "turn_item.updated",
        driver,
        turnItem: {
          id: TurnItemId.make(`answer:${turn.attemptId}`),
          threadId: turn.threadId,
          runId: turn.runId,
          nodeId: turn.rootNodeId,
          providerTurnId: id,
          ordinal: 10,
          type: "assistant_message",
          status: "completed",
          text,
          providerThreadId: turn.providerThread.id,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          messageId: MessageId.make(`answer:${turn.attemptId}`),
          streaming: false,
        },
      });
      yield* Queue.offer(queueOf(turn), {
        type: "provider_turn.updated",
        driver,
        threadId: turn.threadId,
        providerTurn: providerTurn(turn, "completed", now),
      });
      yield* Queue.offer(queueOf(turn), {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThread.id,
        providerTurnId: id,
        runOrdinal: turn.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
    });
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        sessions.set(input.providerSessionId, events);
        const startTurn = (turn: ProviderAdapter.ProviderAdapterTurnInput) =>
          Effect.gen(function* () {
            started.push(turn);
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              threadId: turn.threadId,
              providerTurn: providerTurn(turn, "running", yield* DateTime.now),
            });
          });
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: runSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn,
          compactThread: startTurn,
          steerTurn: () => Effect.void,
          interruptTurn: ({ providerTurnId }) =>
            Effect.forEach(
              started.filter(
                (turn) => ProviderTurnId.make(`provider-turn:${turn.attemptId}`) === providerTurnId,
              ),
              (turn) => end(turn, "interrupted"),
              { discard: true },
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  const teamChat = Layer.mergeAll(
    deliveryLayer(engine, `${name}-team-`),
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, instances),
  ).pipe(Layer.orDie);
  // Each build is a server; once restarted, one on the same database that runs startup recovery.
  const layer = Layer.suspend(() =>
    ProviderReplayHarness.layerWithRegistry(
      { name },
      ProviderAdapterRegistry.layerSingle(adapter),
      restart?.restarted()
        ? { databaseLayer: restart.databaseLayer, recoverOnStartup: true, teamChat }
        : {
            ...(restart === undefined ? {} : { databaseLayer: restart.databaseLayer }),
            runEffectWorker: false,
            teamChat,
          },
    ),
  );
  const turnsOf = (threadId: ThreadId) => started.filter((turn) => turn.threadId === threadId);
  const seatTurns = () => started.filter((turn) => turn.threadId !== THREAD);
  return { cwd, layer, started, answer, turnsOf, seatTurns };
});

/** The service over the real orchestrator, with the scratch engine behind the delivery client. */
const execution = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    return yield* BoardTaskExecution.make.pipe(
      Effect.provideService(ThreadManagementService.ThreadManagementService, {
        dispatch: orchestrator.dispatch,
        cancelDelegatedTask: orchestrator.cancelDelegatedTask,
        stopDelegatedTasks: () => Effect.void,
        hasReceipt: (commandId: CommandId) =>
          receipts.getByCommandId(commandId).pipe(
            Effect.map(Option.isSome),
            Effect.orElseSucceed(() => false),
          ),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        getThreadRecords: orchestrator.getThreadRecords,
        getMessagesById: orchestrator.getMessagesById,
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      Effect.provideService(BoardTaskThreads.BoardTaskThreads, {
        holdTask: (_taskId: string, threadId: ThreadId) => Effect.succeed(threadId === THREAD),
        heartbeatLive: () => Effect.succeed(false),
        yieldTasks: () => Effect.void,
      } as unknown as BoardTaskThreads.BoardTaskThreads["Service"]),
      Effect.provideService(BoardThreadRows.BoardThreadRows, {
        list: () => Effect.succeed([{ threadId: THREAD }]),
      } as unknown as BoardThreadRows.BoardThreadRows["Service"]),
      Effect.provideService(ProviderInstanceRegistry.ProviderInstanceRegistry, instances),
      // A worktree that exists is prepared by releasing its run once its folder is ready, the
      // last step of the launch service's own preparation; setup scripts are not this case's.
      Effect.provideService(ThreadLaunchService.ThreadLaunchService, {
        prepareRun: (input: { commandId: CommandId; threadId: ThreadId; runId: RunId }) =>
          Effect.gen(function* () {
            const { runs } = yield* orchestrator.getThreadRecords(input.threadId, ["runs"]);
            const preparation = runs.find((run) => run.id === input.runId)?.workspacePreparation;
            if (preparation?.type === "existing_worktree")
              yield* orchestrator.dispatch({
                type: "thread.metadata.update",
                commandId: CommandId.make(`${input.commandId}:folder`),
                threadId: input.threadId,
                worktreePath: preparation.worktreePath,
              });
            yield* orchestrator.dispatch({
              type: "prepared-run.release",
              commandId: CommandId.make(`${input.commandId}:release`),
              threadId: input.threadId,
              runId: input.runId,
            });
          }).pipe(Effect.ignore),
      } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]),
      withBoardApprovalKey("scratch approval passphrase"),
      Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(ENVIRONMENT),
      }),
      Effect.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom))),
    );
  });

const createThread = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch(
    createBoardTaskThread(TASK, {
      commandId: boardTaskThreadCommandId(TASK),
      threadId: THREAD,
      projectId: ProjectId.make("project:board"),
      title: "Ship the export",
      modelSelection: runSelection,
    }),
  );
});

/**
 * Lets the orchestrator apply what was sent and what the provider reported: the effect worker's
 * queue, then the event fibers that run as the test clock moves, a few hops deep.
 */
const settle = Effect.gen(function* () {
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  yield* worker.drain();
  yield* TestClock.adjust("5 seconds");
  yield* worker.drain();
  yield* TestClock.adjust("5 seconds");
  yield* worker.drain();
  yield* TestClock.adjust("5 seconds");
  yield* worker.drain();
});

const board = () => {
  const engine = scratchEngine();
  engine.addTask({ id: "task-7", title: "Ship the export" });
  engine.writeLink("task-7", { environmentId: ENVIRONMENT, threadId: THREAD, setBy: ENVIRONMENT });
  return engine;
};

it.effect("runs a stage's seats to the end, wakes the lead, and reports what really ran", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const engine = board();
      const { cwd, layer, answer, turnsOf, seatTurns } = yield* harness(
        "board-execution-real-stage",
        engine,
      );
      for (const id of ["att-qa-1", "att-qa-2"])
        engine.queueAttempt({
          id,
          task: "task-7",
          stage: "qa",
          kind: "qa",
          seat: id,
          worktree: cwd,
          harness: "codex",
          model: "test-model",
        });
      const body = Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* createThread;
        const service = yield* execution();
        yield* service.reconcile();
        yield* settle;
        // The next pass prepares each seat's run, as the seat's start wakes it in the server.
        yield* service.reconcile();
        yield* settle;
        assert.lengthOf(seatTurns(), 2, "both seats run");
        let projection = yield* orchestrator.getThreadProjection(THREAD);
        const stage = projection.runs.find(
          (run) => run.userMessageId === stageMessageId("att-qa-1"),
        )!;
        // Held at its start while its seats work.
        assert.equal(stage.status, "starting");
        assert.lengthOf(turnsOf(THREAD), 0);
        assert.deepEqual(
          projection.subagents.map((task) => task.teamChat?.stage),
          ["engine", "engine"],
        );
        for (const task of projection.subagents)
          assert.equal(
            (yield* orchestrator.getThreadProjection(task.childThreadId!)).thread.worktreePath,
            cwd,
          );
        // Each seat's end wakes the turn held at its start; once both have ended, the lead's
        // turn runs with their results.
        for (const [index, turn] of seatTurns().entries())
          yield* answer(turn, `QA ${index + 1}: all items pass.`);
        yield* settle;
        const [lead] = turnsOf(THREAD);
        assert.isDefined(lead, "the lead's turn started");
        assert.include(lead!.message.text, "Engine:");
        yield* answer(lead!, "Both QA seats pass; the task is ready for review.");
        yield* settle;
        projection = yield* orchestrator.getThreadProjection(THREAD);
        assert.equal(projection.runs.find((run) => run.id === stage.id)?.status, "completed");
        yield* service.reconcile();
        for (const [index, id] of ["att-qa-1", "att-qa-2"].entries()) {
          const record = engine.attempts.get(id)!;
          assert.equal(record.state, "completed");
          assert.deepInclude(record.result!, {
            text: `QA ${index + 1}: all items pass.`,
            model: RAN,
            harness: "codex",
          });
        }
      }).pipe(Effect.provide(deliveryLayer(engine, "board-execution-real-stage-")));
      yield* body.pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("stops a running seat the engine cancels, as a delegated task is cancelled", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const engine = board();
      const { cwd, layer, seatTurns } = yield* harness("board-execution-real-cancel", engine);
      engine.queueAttempt({
        id: "att-build",
        task: "task-7",
        stage: "build",
        kind: "build",
        seat: "developer",
        worktree: cwd,
        harness: "codex",
        model: "test-model",
      });
      const body = Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* createThread;
        const service = yield* execution();
        yield* service.reconcile();
        yield* settle;
        yield* service.reconcile();
        yield* settle;
        assert.lengthOf(seatTurns(), 1, "the seat runs");
        engine.cancelAttempt("att-build");
        yield* service.reconcile();
        const childId = seatTurns()[0]!.threadId;
        const turns = () => orchestrator.getThreadRecords(childId, ["providerTurns"]);
        assert.isUndefined((yield* turns()).providerTurns[0]?.providerConfirmedEnd);
        // A stop waits a grace period for the provider to confirm, which the clock passes.
        yield* settle;
        const [task] = (yield* orchestrator.getThreadProjection(THREAD)).subagents;
        assert.include(["cancelled", "interrupted"], task?.status);
        assert.isTrue((yield* turns()).providerTurns[0]?.providerConfirmedEnd);
        yield* service.reconcile();
        // The child ended interrupted, but the engine asked: it is told its own cancel.
        assert.equal(engine.attempts.get("att-build")!.state, "cancelled");
      }).pipe(Effect.provide(deliveryLayer(engine, "board-execution-real-cancel-")));
      yield* body.pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("gives the thread back its folder and mode after a person's turn ends", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const engine = board();
      const { cwd, layer, answer, turnsOf } = yield* harness(
        "board-execution-real-give-back",
        engine,
      );
      engine.queueAttempt({
        id: "att-plan",
        task: "task-7",
        stage: "plan",
        kind: "team-plan",
        seat: "lead",
        lead: true,
        access: "read-only",
        worktree: cwd,
        harness: "codex",
        model: "test-model",
      });
      const body = Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* createThread;
        const service = yield* execution();
        yield* service.reconcile();
        yield* settle;
        assert.lengthOf(turnsOf(THREAD), 1, "the brief runs");
        let thread = (yield* orchestrator.getThreadProjection(THREAD)).thread;
        assert.equal(thread.worktreePath, cwd);
        assert.equal(thread.runtimeMode, "full-access");
        yield* answer(turnsOf(THREAD)[0]!, '{"approach":"Ship it"}');
        yield* settle;
        // A person writes as the plan ends, before T3's next pass: their turn holds the thread.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("person"),
          threadId: THREAD,
          messageId: MessageId.make("message:person"),
          text: "And the tests?",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "auto",
          createdBy: "user",
          creationSource: "web",
        });
        yield* settle;
        assert.lengthOf(turnsOf(THREAD), 2, "the person's turn runs");
        yield* service.reconcile();
        assert.equal(engine.attempts.get("att-plan")!.state, "completed");
        assert.deepInclude(engine.attempts.get("att-plan")!.result!, {
          model: RAN,
          harness: "codex",
        });
        thread = (yield* orchestrator.getThreadProjection(THREAD)).thread;
        assert.equal(thread.worktreePath, cwd, "held while the person's turn runs");
        yield* answer(turnsOf(THREAD)[1]!, "Next the tests.");
        yield* settle;
        // The engine lists no finished attempt: what is owed is read from the thread alone.
        yield* service.reconcile();
        yield* settle;
        thread = (yield* orchestrator.getThreadProjection(THREAD)).thread;
        assert.isNull(thread.worktreePath);
        assert.equal(thread.runtimeMode, "full-access");
      }).pipe(Effect.provide(deliveryLayer(engine, "board-execution-real-give-back-")));
      yield* body.pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("cancels a stage turn still queued behind the brief", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const engine = board();
      const { cwd, layer } = yield* harness("board-execution-real-stop", engine);
      const step = { task: "task-7", worktree: cwd, harness: "codex", model: "test-model" };
      engine.queueAttempt({
        ...step,
        id: "att-plan",
        stage: "plan",
        kind: "team-plan",
        seat: "lead",
        lead: true,
      });
      engine.queueAttempt({ ...step, id: "att-build", stage: "build", kind: "build", seat: "dev" });
      const body = Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* createThread;
        const service = yield* execution();
        yield* service.reconcile();
        yield* worker.drain();
        const runOf = (messageId: MessageId) =>
          orchestrator
            .getThreadProjection(THREAD)
            .pipe(
              Effect.map((projection) =>
                projection.runs.find((run) => run.userMessageId === messageId),
              ),
            );
        assert.equal((yield* runOf(stageMessageId("att-build")))?.status, "queued");
        assert.notEqual((yield* runOf(briefMessageId("att-plan")))?.status, "queued");
        engine.cancelAttempt("att-build");
        yield* service.reconcile();
        yield* worker.drain();
        // A queued turn is cancelled, never interrupted, which the orchestrator refuses; so no
        // child of it ever starts.
        assert.equal((yield* runOf(stageMessageId("att-build")))?.status, "cancelled");
        yield* service.reconcile();
        assert.equal(engine.attempts.get("att-build")!.state, "cancelled");
        // Nothing ran it, so it is told no model or harness.
        assert.isNull(engine.attempts.get("att-build")!.result?.model);
        assert.isNull(engine.attempts.get("att-build")!.result?.harness);
      }).pipe(Effect.provide(deliveryLayer(engine, "board-execution-real-stop-")));
      yield* body.pipe(Effect.provide(layer));
    }),
  ),
);

it.effect(
  "reports a step a T3 restart cut as interrupted, and an engine's cancel as cancelled",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const engine = board();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-board-restart-" });
        const databaseLayer = SqlitePersistence.layerFromPath(
          path.join(directory, "state.sqlite"),
        ).pipe(Layer.provide(NodeServices.layer), Layer.orDie);
        yield* Effect.provide(Effect.void, databaseLayer);
        let restarted = false;
        const { cwd, layer, seatTurns } = yield* harness("board-execution-real-restart", engine, {
          databaseLayer,
          restarted: () => restarted,
        });
        const step = { task: "task-7", worktree: cwd, harness: "codex", model: "test-model" };
        engine.queueAttempt({
          ...step,
          id: "att-build",
          stage: "build",
          kind: "build",
          seat: "dev",
        });
        engine.queueAttempt({ ...step, id: "att-qa", stage: "qa", kind: "qa", seat: "qa" });
        const beforeRestart = Effect.gen(function* () {
          yield* createThread;
          const service = yield* execution();
          yield* service.reconcile();
          yield* settle;
          yield* service.reconcile();
          yield* settle;
          assert.lengthOf(seatTurns(), 1, "the build's seat runs; QA's stage turn waits behind it");
          // The engine stops QA before T3 restarts.
          engine.cancelAttempt("att-qa");
          yield* service.reconcile();
          yield* settle;
        }).pipe(Effect.provide(deliveryLayer(engine, "board-execution-real-restart-")));
        yield* beforeRestart.pipe(Effect.provide(layer));
        restarted = true;
        // Boot recovery cancels the build's child and the stage turn held at its start.
        const afterRestart = Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* settle;
          yield* orchestrator.recoverDelegatedTasks;
          const service = yield* execution();
          yield* service.reconcile();
          yield* settle;
          yield* service.reconcile();
          const build = engine.attempts.get("att-build")!;
          // The engine never asked: a step T3 could not finish, reported as interrupted.
          assert.equal(build.state, "interrupted");
          assert.isNull(build.result?.model);
          assert.isNull(build.result?.harness);
          assert.equal(engine.attempts.get("att-qa")!.state, "cancelled");
        }).pipe(Effect.provide(deliveryLayer(engine, "board-execution-real-restart-2-")));
        yield* afterRestart.pipe(Effect.provide(layer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a rejected board dispatch cannot start after the engine accepts non-start", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const engine = scratchEngine({ leadExecution: true });
      engine.addTask({ id: TASK.id, held: true });
      const { layer, turnsOf } = yield* harness("board-rejected-lead", engine);
      const id = "att-lost";
      const commandId = turnCommandId(briefMessageId(id));
      const attempt = engine.queueAttempt({
        id,
        task: TASK.id,
        stage: "plan",
        kind: "plan",
        seat: "lead",
        lead: true,
        leadCandidate: null,
        state: "claimed",
        owner: "t3-board:" + ENVIRONMENT,
        cancelRequested: true,
        leadBinding: {
          environmentId: ENVIRONMENT,
          threadId: THREAD,
          commandId,
          childThreadId: null,
        },
      });
      const body = Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* createThread;
        yield* (yield* execution()).reconcile();
        assert.equal(attempt.state, "cancelled");
        const receipt = yield* (yield* CommandReceiptStore.CommandReceiptStoreV2).getByCommandId(
          commandId,
        );
        assert.equal(Option.getOrUndefined(receipt)?.status, "rejected");
        const delayed = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId,
            threadId: THREAD,
            messageId: leadMessageId(id),
            text: "Late plan",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(Effect.result);
        assert.equal(delayed._tag, "Failure");
        if (delayed._tag === "Failure")
          assert.equal(delayed.failure._tag, "OrchestratorCommandPreviouslyRejectedError");
        assert.isEmpty((yield* orchestrator.getThreadProjection(THREAD)).runs);
        assert.isEmpty(turnsOf(THREAD));
      }).pipe(Effect.provide(deliveryLayer(engine, "board-rejected-lead-")));
      yield* body.pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("fences a reserved child across restart before it can start from a delayed stage", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const engine = scratchEngine({ leadExecution: true });
      engine.addTask({ id: TASK.id, held: true });
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "board-reserved-",
      });
      const databaseLayer = SqlitePersistence.layerFromPath(
        (yield* Path.Path).join(directory, "state.sqlite"),
      ).pipe(Layer.provide(NodeServices.layer), Layer.orDie);
      let restarted = false;
      const { layer, seatTurns } = yield* harness("board-reserved-child", engine, {
        databaseLayer,
        restarted: () => restarted,
      });
      const id = "att-reserved";
      const commandId = seatCommandId(THREAD, id);
      const childThreadId = IdAllocator.derive.delegatedTaskThread({ commandId });
      const attempt = engine.queueAttempt({
        id,
        task: TASK.id,
        stage: "build",
        kind: "build",
        seat: "builder",
        leadCandidate: null,
        state: "claimed",
        owner: "t3-board:" + ENVIRONMENT,
        cancelRequested: true,
        leadBinding: { environmentId: ENVIRONMENT, threadId: THREAD, commandId, childThreadId },
        native: { environmentId: ENVIRONMENT, childThreadId },
      });
      engine.answerNext(/att-reserved\/complete$/, 503, { error: "disconnected" });
      const before = Effect.gen(function* () {
        yield* createThread;
        yield* (yield* execution()).reconcile();
        assert.equal(attempt.state, "claimed");
      }).pipe(Effect.provide(deliveryLayer(engine, "board-reserved-before-")));
      yield* before.pipe(Effect.provide(layer));
      restarted = true;
      const after = Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const receipt = Option.getOrThrow(
          yield* (yield* CommandReceiptStore.CommandReceiptStoreV2).getByCommandId(commandId),
        );
        assert.equal(receipt.status, "rejected");
        assert.equal(receipt.commandType, "delegated_task.request");
        yield* (yield* execution()).reconcile();
        assert.equal(attempt.state, "cancelled");
        const proofs = engine.requests.filter((request) =>
          request.path.endsWith("/att-reserved/complete"),
        );
        assert.lengthOf(proofs, 2);
        assert.deepEqual(proofs[0]!.body, proofs[1]!.body);
        assert.deepEqual(proofs[1]!.body, {
          key: "scratch approval passphrase",
          owner: "t3-board:" + ENVIRONMENT,
          environmentId: ENVIRONMENT,
          childThreadId,
          state: "cancelled",
          text: "",
          reconciliation: {
            commandId,
            outcome: "not-started",
            dispatchFenced: true,
            rejection: {
              threadId: THREAD,
              commandId,
              commandType: "delegated_task.request",
              status: "rejected",
            },
          },
        });
        const delayed = yield* orchestrator
          .dispatch({
            type: "delegated_task.request",
            commandId,
            parentThreadId: THREAD,
            parentRunId: RunId.make("stage"),
            parentNodeId: NodeId.make("root"),
            task: "late worker",
            modelSelection: runSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "system",
            creationSource: "server",
            completionWake: "settled_only",
          })
          .pipe(Effect.result);
        assert.equal(delayed._tag, "Failure");
        if (delayed._tag === "Failure")
          assert.equal(delayed.failure._tag, "OrchestratorCommandPreviouslyRejectedError");
        assert.isEmpty((yield* orchestrator.getThreadProjection(THREAD)).subagents);
        assert.isEmpty(seatTurns());
      }).pipe(Effect.provide(deliveryLayer(engine, "board-reserved-after-")));
      yield* after.pipe(Effect.provide(layer));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["failure", "restart", "released", "stop", "released-stop"] as const)(
  "reconciles preparation only with durable proof of non-start (%s)",
  (reason) =>
    Effect.scoped(
      Effect.gen(function* () {
        const engine = scratchEngine({ leadExecution: true });
        engine.addTask({ id: TASK.id, held: true });
        const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          prefix: "t3-preparation-",
        });
        const databaseLayer = SqlitePersistence.layerFromPath(directory + "/state.sqlite").pipe(
          Layer.provide(NodeServices.layer),
          Layer.orDie,
        );
        let restarted = false;
        const { layer, cwd, seatTurns } = yield* harness("board-failed-preparation", engine, {
          databaseLayer,
          restarted: () => restarted,
        });
        const id = "att-failed-preparation";
        const commandId = seatCommandId(THREAD, id);
        const childThreadId = IdAllocator.derive.delegatedTaskThread({ commandId });
        const record = engine.queueAttempt({
          id,
          task: TASK.id,
          stage: "build",
          kind: "build",
          seat: "developer",
          leadCandidate: null,
          state: "claimed",
          owner: "t3-board:" + ENVIRONMENT,
          cancelRequested: true,
          leadBinding: { environmentId: ENVIRONMENT, threadId: THREAD, commandId, childThreadId },
          native: { environmentId: ENVIRONMENT, childThreadId },
        });
        const body = Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* createThread;
          const messageId = stageMessageId(id);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            threadId: THREAD,
            messageId,
            commandId: turnCommandId(messageId),
            text: "Stage",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const parent = (yield* orchestrator.getThreadProjection(THREAD)).runs[0]!;
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId,
            parentThreadId: THREAD,
            parentRunId: parent.id,
            parentNodeId: parent.rootNodeId!,
            teamChat: { stage: "engine", sourceRunId: parent.id, seat: "developer" },
            task: "Build",
            modelSelection: runSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "system",
            creationSource: "server",
            workspaceStrategy: { type: "existing_worktree", worktreePath: cwd },
            completionWake: "settled_only",
          });
          const runId = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!.id;
          if (reason === "failure")
            yield* orchestrator.dispatch({
              type: "prepared-run.fail",
              threadId: childThreadId,
              runId,
              commandId: CommandId.make(commandId + ":fail"),
              failure: {
                class: "validation_error",
                message: "Setup failed",
                code: null,
                retryable: false,
              },
            });
          if (reason === "released" || reason === "released-stop")
            yield* orchestrator.dispatch({
              type: "prepared-run.release",
              threadId: childThreadId,
              runId,
              commandId: CommandId.make(commandId + ":release"),
            });
          if (reason === "stop" || reason === "released-stop") {
            yield* orchestrator.dispatch({
              type: "thread.stop",
              commandId: CommandId.make("command:stop-child"),
              threadId: childThreadId,
              stopDelegatedTasks: false,
            });
            const interrupted = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
            assert.equal(interrupted.status, "interrupted");
            assert.equal(
              interrupted.preparationCancelledBy,
              reason === "stop" ? "command:stop-child" : undefined,
            );
          }
          return runId;
        });
        const runId = yield* body.pipe(Effect.provide(layer));
        restarted = true;
        const reconcile = Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* settle;
          yield* orchestrator.recoverDelegatedTasks;
          yield* (yield* execution()).reconcile();
          if (reason === "released" || reason === "released-stop") {
            assert.equal(record.state, "claimed");
            assert.isEmpty(seatTurns());
            return;
          }
          assert.equal(record.state, "cancelled");
          const late = yield* orchestrator
            .dispatch({
              type: "prepared-run.release",
              threadId: childThreadId,
              runId,
              commandId: CommandId.make(commandId + ":release"),
            })
            .pipe(Effect.flip);
          assert.equal(late._tag, "OrchestratorCommandPreviouslyRejectedError");
          assert.isEmpty(seatTurns());
        }).pipe(Effect.provide(deliveryLayer(engine, "board-failed-preparation-")));
        yield* reconcile.pipe(Effect.provide(layer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
