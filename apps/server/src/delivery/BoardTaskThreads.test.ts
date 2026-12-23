import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  DeliveryRememberedLineup,
  DeliveryThreadBinding,
  DeliveryThreadPending,
  DeliveryThreadState,
  EnvironmentId,
  ModelSelection,
  TrimmedNonEmptyString,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { limitedLeadHandoffThreadId } from "@t3tools/shared/limitedSeat";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import { OrchestratorCommandRejectedError } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BoardConversation from "./BoardConversation.ts";
import { steerMessageId } from "./BoardConversation.ts";
import * as BoardTaskSideChats from "./BoardTaskSideChats.ts";
import * as BoardTaskThreads from "./BoardTaskThreads.ts";
import {
  scratchEngine,
  scratchEngineHttp,
  type ScratchEngine,
} from "./boardThreadEngine.testkit.ts";
import * as BoardThreadRows from "./boardThreadRows.ts";
import {
  boardTaskOf,
  boardTaskOfMarker,
  boardTaskThreadCommandId,
  boardTaskThreadId,
  createBoardTaskThread,
} from "./boardThreadMarker.ts";
import * as DeliveryService from "./DeliveryService.ts";
import * as LimitedSeats from "./LimitedSeats.ts";
import * as LimitedSeatSwap from "./LimitedSeatSwap.ts";

/** The delivery service the case runs on, holding the board approval key a server would. */
const withBoardApprovalKey = (key: string | undefined) =>
  Effect.provideServiceEffect(
    DeliveryService.DeliveryService,
    Effect.gen(function* () {
      const delivery = yield* DeliveryService.DeliveryService;
      return { ...delivery, boardApprovalKey: Effect.succeed(key) };
    }),
  );

// Every case here runs against the scratch engine of boardThreadEngine.testkit.ts, through the
// delivery service's real request path. BoardTaskThreads.engine.test.ts runs the real engine.

const ENVIRONMENT = EnvironmentId.make("471fea73-5365-4bbb-96eb-8e35be50eaec");
const OTHER = "0d9b2f0e-other-environment";
const REPO = "/work/repo";
const PROJECT = ProjectId.make("project:repo");
const TEAMS = [
  {
    team: "development",
    seats: [
      { seat: "developer", role: "lead-developer", harness: "claude", model: "claude-fable-5-1" },
      { seat: "lead", role: "team-lead", harness: "codex", model: "gpt-6-astra" },
    ],
  },
];

interface StoredThread {
  readonly commandId: string;
  readonly projectId: string;
  readonly title: string;
  readonly modelSelection: unknown;
  readonly marker: string | undefined;
  archivedAt: string | null;
  revision: number;
}

/**
 * What the thread store keeps across a server restart: threads, command receipts, and the
 * committed events with their global sequence, the messages they hold and the runs still active.
 */
function threadStore() {
  const threads = new Map<string, StoredThread>();
  const receipts = new Set<string>();
  const commands: Array<OrchestrationV2ServerCommand> = [];
  const hooks: { afterCreate: (() => void) | null } = { afterCreate: null };
  const events: Array<OrchestrationV2StoredEvent> = [];
  const messages = new Map<string, Set<string>>();
  const active = new Map<string, string>();
  const latestRuns = new Map<string, RunId>();
  const rejects = new Set<string>();
  /** Messages whose dispatch fails for now, by id prefix, as a busy or disabled thread does. */
  const unavailable = new Set<string>();
  const commit = (threadId: string, type: string, payload: Record<string, unknown>) =>
    events.push({
      sequence: events.length + 1,
      commandId: null,
      event: {
        type,
        threadId,
        occurredAt: DateTime.makeUnsafe(Date.parse("2026-11-22T10:00:00.000Z") + events.length),
        payload,
      },
    } as unknown as OrchestrationV2StoredEvent);
  /** A user message, complete, and the run it starts. */
  const say = (threadId: string, id: string, text: string, createdBy = "user") => {
    messages.set(threadId, (messages.get(threadId) ?? new Set()).add(id));
    commit(threadId, "message.updated", {
      id,
      role: "user",
      text,
      streaming: false,
      runId: null,
      createdBy,
    });
    active.set(threadId, `run:${id}`);
  };
  /** The active run's reply, streamed then complete, and the run's completion. */
  const reply = (threadId: string, text: string) => {
    const runId = active.get(threadId)!;
    const message = { id: `reply:${runId}`, role: "assistant", runId, createdBy: "agent" };
    commit(threadId, "message.updated", { ...message, text: text.slice(0, 5), streaming: true });
    commit(threadId, "message.updated", { ...message, text, streaming: false });
    commit(threadId, "run.updated", {
      id: runId,
      status: "completed",
      userMessageId: runId.slice("run:".length),
    });
    active.delete(threadId);
  };
  const dispatch = (command: OrchestrationV2ServerCommand) =>
    Effect.suspend(
      (): Effect.Effect<
        { readonly storedEvents: ReadonlyArray<never> },
        BoardTaskThreads.BoardTaskThreadsError | OrchestratorCommandRejectedError
      > => {
        commands.push(command);
        // A command already answered is answered again with what it did the first time.
        if (receipts.has(command.commandId)) return Effect.succeed({ storedEvents: [] });
        if (command.type === "message.dispatch") {
          if ([...unavailable].some((prefix) => command.messageId.startsWith(prefix)))
            return Effect.fail(new BoardTaskThreads.BoardTaskThreadsError({ reason: "thread" }));
          if (rejects.has(command.messageId))
            return Effect.fail(
              new OrchestratorCommandRejectedError({
                commandId: command.commandId,
                commandType: command.type,
              }),
            );
          receipts.add(command.commandId);
          say(command.threadId, command.messageId, command.text, command.createdBy);
        }
        if (command.type === "thread.create") {
          if (threads.has(command.threadId))
            return Effect.fail(new BoardTaskThreads.BoardTaskThreadsError({ reason: "thread" }));
          threads.set(command.threadId, {
            commandId: command.commandId,
            projectId: command.projectId,
            title: command.title,
            modelSelection: command.modelSelection,
            marker: command.engineIntake,
            archivedAt: null,
            revision: 0,
          });
          receipts.add(command.commandId);
          const after = hooks.afterCreate;
          hooks.afterCreate = null;
          after?.();
        }
        if (command.type === "thread.archive") {
          const thread = threads.get(command.threadId)!;
          thread.archivedAt = "2026-11-22T11:00:00.000Z";
          thread.revision += 1;
          receipts.add(command.commandId);
        }
        if (command.type === "thread.unarchive") {
          const thread = threads.get(command.threadId)!;
          thread.archivedAt = null;
          thread.revision += 1;
          receipts.add(command.commandId);
        }
        return Effect.succeed({ storedEvents: [] });
      },
    );
  /** A person restores an archived thread from the board's archive. */
  const restore = (threadId: ThreadId) =>
    dispatch({
      type: "thread.unarchive",
      commandId: CommandId.make(`person:restore:${threads.get(threadId)!.revision}`),
      threadId,
    });
  return {
    threads,
    commands,
    hooks,
    dispatch,
    restore,
    events,
    messages,
    active,
    latestRuns,
    rejects,
    unavailable,
    say,
    reply,
  };
}
type ThreadStore = ReturnType<typeof threadStore>;

const INSTANCES = [
  { instanceId: "codex", driverKind: "codex", enabled: true },
  { instanceId: "claudeAgent", driverKind: "claudeAgent", enabled: true },
];

function service(
  store: ThreadStore,
  options: {
    /** `"settings"` reads the key the delivery service holds, as a server does. */
    readonly key?: string | null | "settings";
    readonly instances?: ReadonlyArray<(typeof INSTANCES)[number]>;
    readonly projects?: ReadonlyArray<string>;
  } = {},
) {
  return Effect.gen(function* () {
    const conversation = yield* BoardConversation.make;
    return yield* BoardTaskThreads.make.pipe(
      Effect.provideService(BoardConversation.BoardConversation, conversation),
      // Side chats are recorded against the scratch engine in BoardTaskSideChats.test.ts.
      Effect.provideService(BoardTaskSideChats.BoardTaskSideChats, {
        record: () => Effect.void,
        sync: () => Effect.void,
        start: () => Effect.void,
      }),
      Effect.provide(LimitedSeatSwap.layer.pipe(Layer.provide(LimitedSeats.layer))),
      Effect.provideService(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
        get: () => Effect.die("A resumed hand-off keeps the successor's model"),
        list: () => Effect.succeed([]),
      }),
    );
  }).pipe(
    Effect.provideService(EventStore.EventStoreV2, {
      read: (input?: { readonly threadId?: string; readonly afterSequence?: number }) =>
        Stream.fromIterable(
          store.events.filter(
            (stored) =>
              stored.event.threadId === input?.threadId &&
              stored.sequence > (input?.afterSequence ?? 0),
          ),
        ),
    } as unknown as EventStore.EventStoreV2["Service"]),
    options.key === "settings"
      ? (effect) => effect
      : withBoardApprovalKey(
          options.key === null ? undefined : (options.key ?? "scratch approval passphrase"),
        ),
    Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(ENVIRONMENT),
    }),
    Effect.provideService(ThreadManagementService.ThreadManagementService, {
      dispatch: store.dispatch,
    } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
    Effect.provideService(ProjectionStore.ProjectionStoreV2, {
      findThread: (threadId: string) => {
        const thread = store.threads.get(threadId);
        return Effect.succeed(thread === undefined ? null : { ...thread, deletedAt: null });
      },
      getThreadShell: (threadId: string) => {
        const thread = store.threads.get(threadId);
        return Effect.succeed(
          thread === undefined
            ? null
            : {
                id: threadId,
                latestRunId: store.latestRuns.get(threadId) ?? null,
                latestUserAuthoredMessageAt:
                  store.events.findLast(
                    ({ event }) =>
                      event.threadId === threadId &&
                      event.type === "message.updated" &&
                      event.payload.createdBy === "user",
                  )?.event.occurredAt ?? null,
                modelSelection: thread.modelSelection,
                archivedAt: thread.archivedAt,
              },
        );
      },
      getThreadRecords: (threadId: string) =>
        Effect.succeed({
          thread: {
            lineage: { engineIntake: store.threads.get(threadId)?.marker },
            archivedAt: store.threads.get(threadId)?.archivedAt ?? null,
            modelSelection: store.threads.get(threadId)?.modelSelection,
          },
          runs: store.active.has(threadId) ? [{ id: store.active.get(threadId) }] : [],
        }),
      getMessagesById: (threadId: string, ids: ReadonlyArray<string>) =>
        Effect.succeed(
          new Map(
            store.events.flatMap(({ event }) =>
              event.threadId === threadId &&
              event.type === "message.updated" &&
              ids.includes(event.payload.id)
                ? [[event.payload.id, { id: event.payload.id, createdAt: event.occurredAt }]]
                : [],
            ),
          ),
        ),
    } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
    Effect.provideService(ProjectStore.ProjectStoreV2, {
      findActiveByWorkspaceRoot: (root: string) =>
        Effect.succeed(
          (options.projects ?? [REPO]).includes(root)
            ? Option.some({ projectId: PROJECT })
            : Option.none(),
        ),
    } as unknown as ProjectStore.ProjectStoreV2["Service"]),
    Effect.provideService(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      listInstances: Effect.succeed(options.instances ?? INSTANCES),
    } as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]),
    Effect.provideService(BoardThreadRows.BoardThreadRows, {
      list: ({ archived }: { readonly archived: boolean }) =>
        Effect.succeed(
          [...store.threads].flatMap(([threadId, thread]) => {
            const task = boardTaskOfMarker(thread.marker);
            return task === null || (thread.archivedAt !== null) !== archived
              ? []
              : [
                  {
                    threadId: ThreadId.make(threadId),
                    projectId: PROJECT,
                    title: thread.title,
                    archivedAt: thread.archivedAt,
                    revision: thread.revision,
                    task,
                    pullRequests: null,
                    issues: null,
                  },
                ];
          }),
        ),
    }),
  );
}

/** The delivery service as the server runs it, with the scratch engine behind its HTTP client. */
const deliveryLayer = (engine: ScratchEngine, prefix: string, legacyStore?: unknown) =>
  Layer.fresh(DeliveryService.layer(deriveProviderInstanceConfigMap)).pipe(
    Layer.provideMerge(
      legacyStore === undefined
        ? Layer.empty
        : Layer.effectDiscard(
            Effect.gen(function* () {
              const { stateDir } = yield* ServerConfig.ServerConfig;
              const fileSystem = yield* FileSystem.FileSystem;
              yield* fileSystem.makeDirectory(stateDir, { recursive: true });
              yield* fileSystem.writeFileString(
                `${stateDir}/delivery-threads.json`,
                JSON.stringify(legacyStore),
              );
            }).pipe(Effect.orDie),
          ),
    ),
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

function board(options: Parameters<typeof scratchEngine>[0] = {}) {
  const engine = scratchEngine(options);
  engine.setBoard("work", REPO);
  engine.setTeams(TEAMS);
  return engine;
}

const TASK = boardTaskOf("work", "task-7")!;
const THREAD = boardTaskThreadId(TASK);
const THEIRS = "thread:their/board-task:a:b%3Ac";
const creates = (store: ThreadStore) =>
  store.commands.filter((command) => command.type === "thread.create");
const puts = (engine: ScratchEngine) =>
  engine.requests.filter((request) => request.method === "PUT");
const linkWrites = (engine: ScratchEngine) =>
  engine.events.filter((event) => event.kind === "task.board-thread-set");

it.effect("keeps a relink to the old board lead with a newer user turn", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  const failedRun = RunId.make("failed-board-lead");
  const successor = limitedLeadHandoffThreadId(failedRun);
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    const [create] = creates(store);
    if (create?.type !== "thread.create") throw new Error("Expected the board lead to open");
    store.latestRuns.set(THREAD, failedRun);
    yield* store.dispatch({
      ...create,
      commandId: CommandId.make("create-successor"),
      threadId: successor,
    });
    store.say(successor, `limited-lead:${THREAD}:${failedRun}:continue`, "Continue", "agent");
    engine.writeLink("task-7", {
      environmentId: ENVIRONMENT,
      threadId: successor,
      setBy: ENVIRONMENT,
    });
    engine.writeLink("task-7", {
      environmentId: ENVIRONMENT,
      threadId: THREAD,
      setBy: ENVIRONMENT,
    });
    // A queued turn can leave the usage-limited run as the latest run in the shell.
    store.say(THREAD, "m-newer", "Continue here");
    const before = puts(engine).length;
    yield* threads.reconcile();
    assert.equal(engine.linkOf("task-7")?.threadId, THREAD);
    assert.lengthOf(puts(engine), before);
    assert.isNull(store.threads.get(THREAD)!.archivedAt);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-swap-relink-")));
});

it.effect.each(["picked", "legacy"] as const)(
  "binds and links a started task on the %s lead model",
  (source) => {
    const engine = board();
    engine.addTask({
      id: "task-7",
      title: "Ship the thing",
      ...(source === "picked"
        ? { seatModels: { lead: { harness: "claude", model: "claude-sonnet", source } } }
        : {}),
    });
    engine.addTask({ id: "draft-1", lane: "draft", state: "draft", submitted: false });
    engine.addTask({ id: "done-1", lane: "completed", state: "completed" });
    // A split parent stands where its parts stand, and its parts are the work.
    engine.addTask({ id: "whole-1", lane: "child-work", state: "split" });
    engine.addTask({ id: "whole-2", lane: "in-work", state: "split" });
    const store = threadStore();
    return Effect.gen(function* () {
      const threads = yield* service(store);
      assert.deepEqual([...(yield* threads.reconcile())], []);
      // Only the task the engine says is in work has a thread.
      assert.deepEqual([...store.threads.keys()], [THREAD]);
      const [create] = creates(store);
      assert.equal(create?.type, "thread.create");
      if (create?.type !== "thread.create") return;
      assert.equal(create.commandId, boardTaskThreadCommandId(TASK));
      assert.equal(create.projectId, PROJECT);
      assert.equal(create.title, "Ship the thing");
      assert.deepEqual(boardTaskOfMarker(create.engineIntake), TASK);
      assert.deepEqual(
        { ...create.modelSelection },
        source === "picked"
          ? { instanceId: "claudeAgent", model: "claude-sonnet" }
          : { instanceId: "codex", model: "gpt-6-astra" },
      );
      const link = engine.linkOf("task-7");
      assert.deepEqual(
        { environmentId: link?.environmentId, threadId: link?.threadId, setBy: link?.setBy },
        { environmentId: ENVIRONMENT, threadId: THREAD, setBy: ENVIRONMENT },
      );
      const put = engine.requests.find((request) => request.method === "PUT");
      assert.deepInclude(put?.body, { expect: null });
      // The claim names the conversation that holds the task, and the next pass is its heartbeat.
      assert.equal(engine.leaseOf("task-7")?.origin, `thread:${ENVIRONMENT}/${THREAD}`);
      // The claim opts the task into the engine holding QA for the lead's hand-off.
      const claim = engine.requests.find((request) => request.path.endsWith("/claim"));
      assert.deepInclude(claim?.body, { handoffs: ["qa"] });
      engine.advance(100_000);
      yield* threads.reconcile();
      engine.advance(100_000);
      assert.isNotNull(engine.leaseOf("task-7"));
      // A second pass made nothing new and wrote nothing new.
      assert.equal(creates(store).length, 1);
      assert.equal(linkWrites(engine).length, 1);
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-create-")));
  },
);

const QUEUED = boardTaskOf("work", "queued-1")!;
const QUEUED_THREAD = boardTaskThreadId(QUEUED);
const claims = (engine: ScratchEngine, id: string) =>
  engine.requests.filter((request) => request.path === `/api/orchestration/tasks/${id}/claim`);

const sends = (store: ThreadStore, threadId: string) =>
  store.commands.filter(
    (command) => command.type === "message.dispatch" && command.threadId === threadId,
  );

it.effect("gives a submitted task an idle thread, and claims it only in work", () => {
  const engine = board();
  const queued = engine.addTask({ id: "queued-1", lane: "queue", state: "ready" });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    assert.deepEqual([...(yield* threads.reconcile())], []);
    yield* threads.reconcile();
    assert.deepEqual([...store.threads.keys()], [QUEUED_THREAD]);
    assert.equal(engine.linkOf("queued-1")?.threadId, QUEUED_THREAD);
    // Waiting for a slot takes no lease, so it never counts toward the board's task cap.
    assert.isNull(engine.leaseOf("queued-1"));
    assert.lengthOf(claims(engine, "queued-1"), 0);
    // Every message starts a lead turn, so a waiting thread is sent none and runs nothing.
    assert.lengthOf(sends(store, QUEUED_THREAD), 0);
    assert.isFalse(store.active.has(QUEUED_THREAD));
    assert.isFalse(store.events.some(({ event }) => event.threadId === QUEUED_THREAD));
    queued.lane = "in-work";
    queued.state = "triage";
    yield* threads.reconcile();
    yield* threads.reconcile();
    // Admitted, the same thread claims it. The pass still sends nothing: the engine's brief, sent
    // in the task's worktree (BoardTaskExecution), is the first message that starts a turn.
    assert.equal(engine.leaseOf("queued-1")?.origin, `thread:${ENVIRONMENT}/${QUEUED_THREAD}`);
    assert.lengthOf(creates(store), 1);
    assert.lengthOf(linkWrites(engine), 1);
    assert.lengthOf(sends(store, QUEUED_THREAD), 0);
    assert.isFalse(store.active.has(QUEUED_THREAD));
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-submit-")));
});

const acks = (engine: ScratchEngine, id?: string) =>
  engine.requests.filter(
    (request) =>
      request.path.endsWith("/board-thread/ack") &&
      (id === undefined || request.path === `/api/tasks/${id}/board-thread/ack`),
  );

it.effect(
  "renews the heartbeat of every thread linked from here on each pass, with no lease",
  () => {
    const engine = board();
    engine.addTask({ id: "queued-1", lane: "queue", state: "ready" });
    engine.addTask({ id: "task-7" });
    // Linked from another environment, or finished: never renewed from here.
    engine.addTask({ id: "theirs-1" });
    engine.writeLink("theirs-1", { environmentId: OTHER, threadId: THEIRS, setBy: OTHER });
    engine.addTask({ id: "done-1", lane: "completed", state: "completed" });
    engine.writeLink("done-1", {
      environmentId: ENVIRONMENT,
      threadId: "t-done",
      setBy: ENVIRONMENT,
    });
    const store = threadStore();
    return Effect.gen(function* () {
      const threads = yield* service(store);
      yield* threads.reconcile();
      // A thread linked in a pass beats in that pass.
      assert.lengthOf(acks(engine, "queued-1"), 1);
      assert.isTrue(yield* threads.heartbeatLive("queued-1", QUEUED_THREAD));
      yield* threads.reconcile();
      assert.deepEqual(acks(engine, "queued-1").at(-1)?.body, {
        environmentId: ENVIRONMENT,
        threadId: QUEUED_THREAD,
        setBy: ENVIRONMENT,
        key: "scratch approval passphrase",
      });
      assert.deepInclude(acks(engine, "task-7").at(-1)?.body, { threadId: THREAD });
      assert.lengthOf(acks(engine, "theirs-1"), 0);
      assert.lengthOf(acks(engine, "done-1"), 0);
      assert.isNotNull(engine.heartbeatOf("queued-1"));
      assert.isTrue(yield* threads.heartbeatLive("queued-1", QUEUED_THREAD));
      assert.isFalse(yield* threads.heartbeatLive("queued-1", THREAD));
      // The heartbeat is not a lease: the waiting task holds none.
      assert.isNull(engine.leaseOf("queued-1"));
      const before = acks(engine).length;
      engine.advance(100_000);
      yield* threads.reconcile();
      assert.equal(acks(engine).length, before + 2);
      engine.advance(100_000);
      assert.isNotNull(engine.heartbeatOf("queued-1"));
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-heartbeat-")));
  },
);

it.effect("neither beats nor claims a task given back to the engine, until it is no more", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    assert.isTrue(yield* threads.heartbeatLive("task-7", THREAD));
    assert.isNotNull(engine.leaseOf("task-7"));
    assert.isDefined(threads.leaseHolder("task-7", THREAD));
    assert.isUndefined(threads.leaseHolder("task-7", QUEUED_THREAD));
    assert.notInclude(
      JSON.stringify(threads.leaseHolder("task-7", THREAD)),
      engine.leaseOf("task-7")!.holder,
    );
    const original = threads.leaseHolder("task-7", THREAD);
    engine.answerNext(/orchestration\/tasks\/task-7\/ack$/, 503, { error: "Disconnected" });
    assert.isFalse(yield* threads.holdTask("task-7", THREAD));
    assert.isUndefined(threads.leaseHolder("task-7", THREAD));
    assert.isTrue(yield* threads.holdTask("task-7", THREAD));
    assert.strictEqual(threads.leaseHolder("task-7", THREAD), original);
    // A step of it that no provider here runs: the engine's fallback must not wait on this server.
    yield* threads.yieldTasks(new Set(["task-7"]));
    assert.isNull(engine.leaseOf("task-7"));
    assert.isUndefined(threads.leaseHolder("task-7", THREAD));
    assert.isFalse(yield* threads.heartbeatLive("task-7", THREAD));
    const before = acks(engine, "task-7").length;
    yield* threads.reconcile();
    assert.isFalse(yield* threads.holdTask("task-7", THREAD));
    assert.lengthOf(acks(engine, "task-7"), before);
    assert.isNull(engine.leaseOf("task-7"));
    yield* threads.yieldTasks(new Set());
    yield* threads.reconcile();
    assert.isTrue(yield* threads.heartbeatLive("task-7", THREAD));
    assert.isNotNull(engine.leaseOf("task-7"));
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-yield-")));
});

it.effect(
  "beats again first thing after a restart, and never renews a waiting task's lease",
  () => {
    const engine = board();
    engine.addTask({ id: "queued-1", lane: "queue", state: "ready" });
    const store = threadStore();
    return Effect.gen(function* () {
      yield* (yield* service(store)).reconcile();
      // A new server process: its heartbeats are in memory only.
      const restarted = yield* service(store);
      assert.isFalse(yield* restarted.heartbeatLive("queued-1", QUEUED_THREAD));
      // A lease taken for the waiting task, as a step's pass of an earlier build took it.
      assert.isTrue(yield* restarted.holdTask("queued-1", QUEUED_THREAD));
      engine.requests.length = 0;
      yield* restarted.reconcile();
      // The heartbeat goes out right after the lanes are read, before anything else is decided.
      assert.deepEqual(
        engine.requests.slice(0, 2).map((request) => request.path),
        ["/api/lanes", "/api/tasks/queued-1/board-thread/ack"],
      );
      assert.isTrue(yield* restarted.heartbeatLive("queued-1", QUEUED_THREAD));
      // The pass lets the lease go and never renews it while the task waits.
      assert.isNull(engine.leaseOf("queued-1"));
      for (let pass = 0; pass < 3; pass += 1) {
        engine.advance(60_000);
        yield* restarted.reconcile();
      }
      assert.isNull(engine.leaseOf("queued-1"));
      assert.isFalse(
        engine.requests.some((request) => request.path === "/api/orchestration/tasks/queued-1/ack"),
      );
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-heartbeat-restart-")));
  },
);

it.effect("shares the engine's two key checks: a link write waits behind two heartbeats", () => {
  const engine = board();
  for (const id of ["task-7", "task-8"]) {
    engine.addTask({ id });
    engine.writeLink(id, { environmentId: ENVIRONMENT, threadId: `t-${id}`, setBy: ENVIRONMENT });
  }
  engine.addTask({ id: "task-9" });
  const key = engine.key;
  return Effect.gen(function* () {
    const delivery = yield* DeliveryService.DeliveryService;
    const ack = (id: string) =>
      delivery.boardThreadAct({
        method: "POST",
        path: `/api/tasks/${id}/board-thread/ack`,
        body: { environmentId: ENVIRONMENT, threadId: `t-${id}`, setBy: ENVIRONMENT, key },
      });
    const put = delivery.boardThreadAct({
      method: "PUT",
      path: "/api/tasks/task-9/board-thread",
      body: { environmentId: ENVIRONMENT, threadId: "t-task-9", setBy: ENVIRONMENT, key },
    });
    const answers = yield* Effect.all([ack("task-7"), ack("task-8"), put], {
      concurrency: "unbounded",
    });
    // A refused write would fail the three; each was answered.
    assert.lengthOf(answers, 3);
    assert.equal(engine.keyChecks.most, 2);
    assert.equal(engine.keyChecks.refused, 0);
    assert.equal(engine.linkOf("task-9")?.threadId, "t-task-9");
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-key-checks-")));
});

it.effect("makes a person's relayed keyed write wait behind two heartbeats, never refused", () => {
  const engine = board();
  for (const id of ["task-7", "task-8"]) {
    engine.addTask({ id });
    engine.writeLink(id, { environmentId: ENVIRONMENT, threadId: `t-${id}`, setBy: ENVIRONMENT });
  }
  const key = engine.key;
  return Effect.gen(function* () {
    const delivery = yield* DeliveryService.DeliveryService;
    const ack = (id: string) =>
      delivery.boardThreadAct({
        method: "POST",
        path: `/api/tasks/${id}/board-thread/ack`,
        body: { environmentId: ENVIRONMENT, threadId: `t-${id}`, setBy: ENVIRONMENT, key },
      });
    const approved = yield* Effect.all(
      [
        ack("task-7"),
        ack("task-8"),
        delivery.act({ path: "/api/tasks/task-7/approve", body: { by: "Tevin", key } }),
      ],
      { concurrency: "unbounded" },
    );
    assert.deepEqual(approved[2].body, { task: "task-7", approved: true });
    assert.equal(engine.keyChecks.most, 2);
    assert.equal(engine.keyChecks.refused, 0);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-relayed-key-")));
});

it.effect.each([
  [409, "conflict"],
  [409, "moved"],
  [404, "not-found"],
] as const)("stops renewing a heartbeat the engine answers %s %s", ([status, code]) => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    // The thread linked in the first pass beat in it; the second pass's heartbeat is refused.
    assert.lengthOf(acks(engine, "task-7"), 1);
    engine.answerNext(/^\/api\/tasks\/task-7\/board-thread\/ack$/, status, { code });
    yield* threads.reconcile();
    assert.lengthOf(acks(engine, "task-7"), 2);
    assert.isFalse(yield* threads.heartbeatLive("task-7", THREAD));
    yield* threads.reconcile();
    yield* threads.reconcile();
    assert.lengthOf(acks(engine, "task-7"), 2);
    // The claim and the link are the pass's own business, untouched by the heartbeat.
    assert.isNotNull(engine.leaseOf("task-7"));
  }).pipe(Effect.provide(deliveryLayer(engine, `board-threads-heartbeat-${code}-`)));
});

it.effect("renews every other heartbeat when one is lost or refused, and fails no pass", () => {
  const engine = board();
  for (const id of ["task-7", "task-8", "task-9"]) engine.addTask({ id });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    // The first pass's heartbeats lapse before the next.
    engine.advance(130_000);
    engine.dropNext(/^\/api\/tasks\/task-7\/board-thread\/ack$/);
    engine.answerNext(/^\/api\/tasks\/task-8\/board-thread\/ack$/, 403, { code: "refused" });
    yield* threads.reconcile();
    assert.isNull(engine.heartbeatOf("task-7"));
    assert.isNull(engine.heartbeatOf("task-8"));
    assert.isNotNull(engine.heartbeatOf("task-9"));
    // Neither is stopped: the next pass renews both.
    yield* threads.reconcile();
    assert.isNotNull(engine.heartbeatOf("task-7"));
    assert.isNotNull(engine.heartbeatOf("task-8"));
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-heartbeat-lost-")));
});

it.effect("gives no thread at submit to a draft, a finished task, or one submitted earlier", () => {
  const engine = board();
  engine.addTask({ id: "draft-1", lane: "draft", state: "draft", submitted: false });
  const old = engine.addTask({ id: "queued-1", lane: "queue", state: "ready" });
  engine.addTask({
    id: "queued-2",
    lane: "queue",
    state: "intake",
    served: { submitted: "2026-11-22T09:45:00.000Z" },
  });
  engine.addTask({
    id: "closed-1",
    lane: "queue",
    state: "closed",
    served: { submitted: "2026-11-22T09:45:00.000Z" },
  });
  const threadOf = (id: string) => boardTaskThreadId(boardTaskOf("work", id)!);
  const store = threadStore();
  return Effect.gen(function* () {
    // This build first runs after queued-1 was submitted (09:00) and before queued-2 was.
    yield* TestClock.setTime(Date.parse("2026-11-22T09:30:00.000Z"));
    yield* (yield* service(store)).reconcile();
    assert.deepEqual([...store.threads.keys()], [threadOf("queued-2")]);
    // A restart keeps the line where this build first ran.
    yield* TestClock.setTime(Date.parse("2026-11-22T10:30:00.000Z"));
    engine.addTask({
      id: "queued-3",
      lane: "queue",
      state: "ready",
      served: { submitted: "2026-11-22T09:50:00.000Z" },
    });
    const restarted = yield* service(store);
    yield* restarted.reconcile();
    assert.isTrue(store.threads.has(threadOf("queued-3")));
    // An open task submitted earlier is not backfilled: its thread comes once it is in work.
    old.lane = "in-work";
    old.state = "triage";
    yield* restarted.reconcile();
    yield* restarted.reconcile();
    assert.isTrue(store.threads.has(QUEUED_THREAD));
    assert.isNotNull(engine.leaseOf("queued-1"));
    assert.isFalse(store.threads.has(threadOf("draft-1")));
    assert.isFalse(store.threads.has(threadOf("closed-1")));
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-no-backfill-")));
});

it.effect("links every task when a seat has no model yet or one card cannot be read", () => {
  const engine = board();
  const unpicked = { harness: "codex", model: null, source: "profile" };
  engine.addTask({
    id: "task-7",
    seatModels: {
      lead: { harness: "claude", model: "claude-sonnet", source: "picked" },
      "qa-validate": unpicked,
    },
  });
  // A lead with no model yet runs on its roster model, as when the engine serves no picks.
  engine.addTask({ id: "task-8", seatModels: { lead: unpicked } });
  engine.addTask({ id: "task-9" });
  // A pick this build cannot read is no pick.
  engine.addTask({
    id: "task-10",
    seatModels: { lead: { harness: "claude", model: "m", source: "unheard-of" } },
  });
  engine.addTask({ id: "task-bad", served: { set: 7 } });
  const store = threadStore();
  const threadOf = (id: string) => boardTaskThreadId(boardTaskOf("work", id)!);
  return Effect.gen(function* () {
    const threads = yield* service(store);
    assert.deepEqual([...(yield* threads.reconcile())], []);
    assert.deepEqual(
      ["task-7", "task-8", "task-9", "task-10", "task-bad"].map((id) => ({
        id,
        linked: engine.linkOf(id)?.threadId ?? null,
        model: store.threads.get(threadOf(id))?.modelSelection ?? null,
      })),
      [
        {
          id: "task-7",
          linked: threadOf("task-7"),
          model: { instanceId: "claudeAgent", model: "claude-sonnet" },
        },
        {
          id: "task-8",
          linked: threadOf("task-8"),
          model: { instanceId: "codex", model: "gpt-6-astra" },
        },
        {
          id: "task-9",
          linked: threadOf("task-9"),
          model: { instanceId: "codex", model: "gpt-6-astra" },
        },
        {
          id: "task-10",
          linked: threadOf("task-10"),
          model: { instanceId: "codex", model: "gpt-6-astra" },
        },
        { id: "task-bad", linked: null, model: null },
      ],
    );
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-unpicked-seat-")));
});

it.effect("keeps holding a linked task over fields it cannot read, until it leaves work", () => {
  const engine = board();
  const unread = engine.addTask({ id: "task-7" });
  const unlisted = engine.addTask({ id: "task-8" });
  const whole = engine.addTask({ id: "task-9" });
  const store = threadStore();
  const threadOf = (id: string) => boardTaskThreadId(boardTaskOf("work", id)!);
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    unread.seatModels = { lead: { harness: "codex", model: "m", source: "future-source" } };
    unread.served = { hold: { stage: "qa", deadline: "later", handoff: "declined" } };
    store.say(THREAD, "m-1", "Build it", "system");
    store.reply(THREAD, "Done");
    engine.queueSteer("task-7", "Please continue");
    // A split parent holds no claim: its parts are the work.
    whole.state = "split";
    for (let pass = 0; pass < 5; pass++) {
      engine.advance(30_000);
      yield* threads.reconcile();
    }
    assert.isNotNull(engine.leaseOf("task-7"));
    assert.isAbove(engine.activityOf("task-7").length, 0);
    assert.isTrue(steerSends(store).some((send) => send.threadId === THREAD));
    assert.isNull(engine.leaseOf("task-9"));
    assert.isNull(store.threads.get(threadOf("task-9"))!.archivedAt);
    // A card it cannot read is judged from the task's detail: another conversation holds it.
    unlisted.served = { set: 7 };
    engine.writeLink("task-8", { environmentId: OTHER, threadId: "successor", setBy: OTHER });
    yield* threads.reconcile();
    assert.isNotNull(store.threads.get(threadOf("task-8"))!.archivedAt);
    assert.isNull(store.threads.get(THREAD)!.archivedAt);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-unread-linked-")));
});

it.effect(
  "archives the old board lead as displaced only after its successor takes the link",
  () => {
    const engine = board();
    engine.addTask({ id: "task-7" });
    const store = threadStore();
    const failedRun = RunId.make("failed-board-lead");
    const successor = limitedLeadHandoffThreadId(failedRun);
    return Effect.gen(function* () {
      const threads = yield* service(store);
      yield* threads.reconcile();
      const [create] = creates(store);
      if (create?.type !== "thread.create") throw new Error("Expected the board lead to open");
      store.latestRuns.set(THREAD, failedRun);
      yield* store.dispatch({
        ...create,
        commandId: CommandId.make("create-successor"),
        threadId: successor,
      });
      const withoutKey = yield* service(store, { key: null });
      yield* withoutKey.reconcile();
      assert.isNull(store.threads.get(successor)!.archivedAt);
      const previous = engine.linkOf("task-7");
      const moved = engine.handle("PUT", "/api/tasks/task-7/board-thread", {
        key: engine.key,
        environmentId: ENVIRONMENT,
        threadId: successor,
        setBy: ENVIRONMENT,
        expect: previous,
      });
      assert.equal(moved?.status, 200);
      engine.advance(120_001);
      yield* threads.reconcile();
      assert.equal(engine.leaseOf("task-7")?.origin, `thread:${ENVIRONMENT}/${successor}`);
      assert.isTrue(
        store.messages.get(successor)?.has(`limited-lead:${THREAD}:${failedRun}:continue`),
      );
      assert.deepInclude(store.commands.at(-1), {
        type: "thread.archive",
        threadId: THREAD,
        commandId: CommandId.make(`${create.engineIntake}:archive:${THREAD}:displaced:0`),
      });
      assert.isNotNull(store.threads.get(THREAD)!.archivedAt);
      assert.isNull(store.threads.get(successor)!.archivedAt);
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-swap-")));
  },
);

it.effect("makes one thread when a task is started twice and by two servers at once", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    const first = yield* service(store);
    const second = yield* service(store);
    yield* Effect.all(
      [first.reconcile(), first.reconcile(), second.reconcile(), second.reconcile()],
      { concurrency: "unbounded" },
    );
    assert.deepEqual([...store.threads.keys()], [THREAD]);
    assert.equal(linkWrites(engine).length, 1);
    assert.equal(engine.linkOf("task-7")?.threadId, THREAD);
    assert.isNull(store.threads.get(THREAD)!.archivedAt);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-double-")));
});

it.effect("retries a dropped board lead link move during reconciliation", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  const failedRun = RunId.make("failed-board-lead");
  const successor = limitedLeadHandoffThreadId(failedRun);
  return Effect.gen(function* () {
    const threads = yield* service(store);
    const delivery = yield* DeliveryService.DeliveryService;
    yield* threads.reconcile();
    const [create] = creates(store);
    if (create?.type !== "thread.create") throw new Error("Expected the board lead to open");
    store.latestRuns.set(THREAD, failedRun);
    yield* store.dispatch({
      ...create,
      commandId: CommandId.make("create-successor"),
      threadId: successor,
    });
    const path = "/api/tasks/task-7/board-thread";
    const previous = engine.linkOf("task-7");
    const body = {
      environmentId: ENVIRONMENT,
      threadId: successor,
      setBy: ENVIRONMENT,
      expect: previous,
      key: engine.key,
    };
    engine.dropNext(/\/api\/tasks\/task-7\/board-thread$/);
    const failed = yield* delivery
      .boardThreadAct({ method: "PUT", path, body })
      .pipe(Effect.result);
    assert.equal(failed._tag, "Failure");
    assert.equal(engine.linkOf("task-7")?.threadId, THREAD);
    assert.isNull(store.threads.get(THREAD)!.archivedAt);

    const holder = engine.leaseOf("task-7")?.holder;
    yield* threads.reconcile();

    assert.deepEqual(puts(engine).at(-1), { method: "PUT", path, body });
    assert.equal(engine.linkOf("task-7")?.threadId, successor);
    assert.isDefined(holder);
    assert.equal(engine.leaseOf("task-7")?.holder, holder);
    assert.isTrue(
      store.messages.get(successor)?.has(`limited-lead:${THREAD}:${failedRun}:continue`),
    );
    assert.deepInclude(store.commands.at(-1), {
      type: "thread.archive",
      threadId: THREAD,
      commandId: CommandId.make(`${create.engineIntake}:archive:${THREAD}:displaced:0`),
    });
    assert.isNotNull(store.threads.get(THREAD)!.archivedAt);
    assert.isNull(store.threads.get(successor)!.archivedAt);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-swap-retry-")));
});

it.effect("starts the successor once after a restart between its create and first turn", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  const failedRun = RunId.make("failed-board-lead");
  const successor = limitedLeadHandoffThreadId(failedRun);
  const messageId = `limited-lead:${THREAD}:${failedRun}:continue`;
  return Effect.gen(function* () {
    yield* (yield* service(store)).reconcile();
    const [create] = creates(store);
    if (create?.type !== "thread.create") throw new Error("Expected the board lead to open");
    store.latestRuns.set(THREAD, failedRun);
    yield* store.dispatch({
      ...create,
      commandId: CommandId.make("create-successor"),
      threadId: successor,
    });
    assert.isFalse(store.messages.has(successor));
    const restarted = yield* service(store);
    // The restarted server holds no claim until the old lease lapses: the hand-off waits for it.
    yield* restarted.reconcile();
    assert.equal(engine.linkOf("task-7")?.threadId, THREAD);
    assert.isFalse(store.messages.has(successor));
    engine.advance(120_001);
    yield* restarted.reconcile();
    assert.equal(engine.linkOf("task-7")?.threadId, successor);
    assert.isTrue(store.messages.get(successor)?.has(messageId));
    yield* restarted.reconcile();
    const turns = store.commands.filter(
      (command) => command.type === "message.dispatch" && command.threadId === successor,
    );
    assert.lengthOf(turns, 1);
    assert.deepInclude(turns[0], {
      commandId: CommandId.make(messageId),
      messageId: MessageId.make(messageId),
      createdBy: "agent",
      dispatchMode: { type: "queue_after_active" },
    });
    // The continuation is an engine notice, so the successor's lineup starts no team round on it.
    assert.deepInclude(turns[0]?.type === "message.dispatch" ? turns[0].notification : undefined, {
      source: { kind: "system" },
      outcome: "updated",
    });
    const delivery = yield* DeliveryService.DeliveryService;
    assert.deepEqual(
      (yield* delivery.threadState(successor)).lineup,
      (yield* delivery.threadState(THREAD)).lineup,
    );
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-swap-restart-")));
});

/** A board lead whose usage-limit successor exists while the engine still links the lead. */
function pendingHandoff(engine: ScratchEngine, store: ThreadStore) {
  const failedRun = RunId.make("failed-board-lead");
  const successor = limitedLeadHandoffThreadId(failedRun);
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    const [create] = creates(store);
    if (create?.type !== "thread.create") throw new Error("Expected the board lead to open");
    store.latestRuns.set(THREAD, failedRun);
    yield* store.dispatch({
      ...create,
      commandId: CommandId.make("create-successor"),
      threadId: successor,
    });
    return { threads, successor, continuation: `limited-lead:${THREAD}:${failedRun}:continue` };
  });
}

it.effect.each([
  { linked: "lead", why: "names the lead" },
  { linked: "successor", why: "already names the successor" },
] as const)(
  "finishes a lead hand-off from the task's detail when its card cannot be read and the link $why",
  ({ linked }) => {
    const engine = board();
    const task = engine.addTask({ id: "task-7" });
    const store = threadStore();
    return Effect.gen(function* () {
      const { threads, successor } = yield* pendingHandoff(engine, store);
      if (linked === "successor")
        engine.writeLink("task-7", {
          environmentId: ENVIRONMENT,
          threadId: successor,
          setBy: ENVIRONMENT,
        });
      task.served = { set: 7 };
      yield* threads.reconcile();
      assert.equal(engine.linkOf("task-7")?.threadId, successor);
      assert.isNull(store.threads.get(successor)!.archivedAt);
      assert.isNotNull(store.threads.get(THREAD)!.archivedAt);
      // The successor holds the task: archiving the lead keeps the claim, and later passes renew
      // it while the card still cannot be read.
      assert.isNotNull(engine.leaseOf("task-7"));
      for (let pass = 0; pass < 5; pass++) {
        engine.advance(30_000);
        yield* threads.reconcile();
      }
      assert.equal(engine.linkOf("task-7")?.threadId, successor);
      assert.isNull(store.threads.get(successor)!.archivedAt);
      assert.isNotNull(engine.leaseOf("task-7"));
    }).pipe(Effect.provide(deliveryLayer(engine, `board-threads-swap-unread-${linked}-`)));
  },
);

it.effect(
  "archives both threads of a pending lead hand-off once the engine says the task is gone",
  () => {
    const engine = board();
    const task = engine.addTask({ id: "task-7" });
    const store = threadStore();
    return Effect.gen(function* () {
      const { threads, successor } = yield* pendingHandoff(engine, store);
      task.served = { set: 7 };
      // No answer is no verdict: both threads wait for the next pass.
      engine.dropNext(/^\/api\/tasks\/task-7$/);
      yield* threads.reconcile();
      assert.isNull(store.threads.get(THREAD)!.archivedAt);
      assert.isNull(store.threads.get(successor)!.archivedAt);
      engine.removeTask("task-7");
      yield* threads.reconcile();
      assert.isNotNull(store.threads.get(THREAD)!.archivedAt);
      assert.isNotNull(store.threads.get(successor)!.archivedAt);
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-swap-deleted-")));
  },
);

it.effect.each([
  { state: "split", lane: "child-work" },
  { state: "rejected", lane: "implementation" },
  // The engine claims no closed state, though these still stand in a lane of their own.
  { state: "approved", lane: "approved" },
  { state: "pr-open", lane: "pull-request" },
])(
  "keeps a lead hand-off pending while its task is $state, and finishes it after",
  ({ state, lane }) => {
    const engine = board();
    const task = engine.addTask({ id: "task-7" });
    const store = threadStore();
    return Effect.gen(function* () {
      const { threads, successor, continuation } = yield* pendingHandoff(engine, store);
      task.state = state;
      task.lane = lane;
      yield* threads.reconcile();
      assert.equal(engine.linkOf("task-7")?.threadId, THREAD);
      assert.isNull(store.threads.get(THREAD)!.archivedAt);
      assert.isNull(store.threads.get(successor)!.archivedAt);
      assert.isFalse(store.messages.has(successor));
      assert.isNull(engine.leaseOf("task-7"));
      task.state = "running";
      task.lane = "implementation";
      yield* threads.reconcile();
      assert.equal(engine.linkOf("task-7")?.threadId, successor);
      assert.isTrue(store.messages.get(successor)?.has(continuation));
    }).pipe(Effect.provide(deliveryLayer(engine, `board-threads-swap-${state}-`)));
  },
);

it.effect("keeps a lead hand-off pending until this server holds the task claim again", () => {
  const engine = board({ cap: 1 });
  const task = engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    const { threads, successor, continuation } = yield* pendingHandoff(engine, store);
    task.state = "approved";
    task.lane = "approved";
    yield* threads.reconcile();
    assert.isNull(engine.leaseOf("task-7"));
    engine.addTask({ id: "task-8" });
    yield* threads.reconcile();
    assert.isNotNull(engine.leaseOf("task-8"));
    // Back in work while the cap is reached: the claim is refused, and the hand-off waits for it.
    task.state = "rework";
    task.lane = "in-work";
    yield* threads.reconcile();
    assert.isNull(engine.leaseOf("task-7"));
    assert.equal(engine.linkOf("task-7")?.threadId, THREAD);
    assert.isFalse(store.messages.has(successor));
    assert.isNull(store.threads.get(THREAD)!.archivedAt);
    engine.removeTask("task-8");
    yield* threads.reconcile();
    assert.isNotNull(engine.leaseOf("task-7"));
    assert.equal(engine.linkOf("task-7")?.threadId, successor);
    assert.isTrue(store.messages.get(successor)?.has(continuation));
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-swap-capped-")));
});

it.effect.each(["lapses during the pass", "is taken before the restart"] as const)(
  "keeps a lead hand-off pending when its claim %s and another server holds it",
  (when) => {
    const engine = board({ cap: 4 });
    const task = engine.addTask({ id: "task-7" });
    const store = threadStore();
    return Effect.gen(function* () {
      const others = Array.from({ length: 32 }, (_, index) => `other-${index}`);
      for (const id of others) engine.addTask({ id });
      const { successor, continuation } = yield* pendingHandoff(engine, store);
      task.served = { set: 7 };
      for (const id of others) engine.task(id).served = { set: 7 };
      // The old lease lapses, as across a restart.
      engine.advance(120_001);
      const claimPath = "/api/orchestration/tasks/task-7/claim";
      const compete = () => engine.handle("POST", claimPath, { origin: "other-server" }).status;
      if (when === "is taken before the restart") assert.equal(compete(), 200);
      const restarted = yield* service(store);
      const handle = engine.handle;
      let elapsed = 0;
      // A slow engine: each other claim takes 4 s, so this task's new lease lapses mid-pass.
      engine.handle = (method, path, body) => {
        if (
          when === "lapses during the pass" &&
          method === "POST" &&
          /^\/api\/orchestration\/tasks\/other-\d+\/claim$/.test(path)
        ) {
          engine.advance(4_000);
          elapsed += 4_000;
          if (elapsed === 124_000) assert.equal(compete(), 200);
        }
        return handle(method, path, body);
      };
      yield* restarted.reconcile();
      engine.handle = handle;
      const sent = () =>
        store.commands.filter(
          (command) => command.type === "message.dispatch" && command.messageId === continuation,
        ).length;
      assert.equal(engine.leaseOf("task-7")?.origin, "other-server");
      assert.equal(engine.linkOf("task-7")?.threadId, THREAD);
      assert.equal(sent(), 0);
      assert.isNull(store.threads.get(THREAD)!.archivedAt);
      assert.isNull(store.threads.get(successor)!.archivedAt);
      // The other lease lapses: this server claims the task and the hand-off finishes once.
      engine.advance(120_001);
      yield* restarted.reconcile();
      yield* restarted.reconcile();
      assert.equal(engine.linkOf("task-7")?.threadId, successor);
      assert.equal(sent(), 1);
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-swap-competing-")));
  },
);

it.effect("stops a lead hand-off when the task it reads before continuing is finished", () => {
  const engine = board();
  const task = engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    const { threads, successor } = yield* pendingHandoff(engine, store);
    const handle = engine.handle;
    // Rejected after the lanes were read, before the hand-off reads the task itself.
    engine.handle = (method, path, body) => {
      if (method === "GET" && path === "/api/tasks/task-7") task.state = "rejected";
      return handle(method, path, body);
    };
    yield* threads.reconcile();
    assert.equal(task.state, "rejected");
    assert.equal(engine.linkOf("task-7")?.threadId, THREAD);
    assert.isFalse(store.messages.has(successor));
    assert.isNull(store.threads.get(THREAD)!.archivedAt);
    assert.isNull(store.threads.get(successor)!.archivedAt);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-swap-fresh-")));
});

it.effect(
  "finishes a lead hand-off over a title it cannot read, and still serves other tasks",
  () => {
    const engine = board();
    const task = engine.addTask({ id: "task-7" });
    engine.addTask({ id: "task-8" });
    const store = threadStore();
    return Effect.gen(function* () {
      const { threads, successor, continuation } = yield* pendingHandoff(engine, store);
      task.served = { title: null };
      engine.queueSteer("task-8", "Please continue");
      yield* threads.reconcile();
      assert.equal(engine.linkOf("task-7")?.threadId, successor);
      assert.isTrue(store.messages.get(successor)?.has(continuation));
      const other = boardTaskThreadId(boardTaskOf("work", "task-8")!);
      assert.isTrue(steerSends(store).some((send) => send.threadId === other));
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-swap-title-")));
  },
);

it.effect("finishes the link after a restart between the create and the engine write", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    // The server stops answering right after the thread exists: the link is never written.
    store.hooks.afterCreate = () => engine.setDown(true);
    const before = yield* service(store);
    const failed = yield* before.reconcile().pipe(Effect.result);
    assert.equal(failed._tag, "Failure");
    assert.deepEqual([...store.threads.keys()], [THREAD]);
    assert.isNull(engine.linkOf("task-7"));
    // A new server process: nothing in memory, the same stored thread and receipts.
    engine.setDown(false);
    const after = yield* service(store);
    yield* after.reconcile();
    assert.deepEqual([...store.threads.keys()], [THREAD]);
    assert.equal(creates(store).length, 2);
    assert.equal(engine.linkOf("task-7")?.threadId, THREAD);
    assert.equal(linkWrites(engine).length, 1);
    // The claim of the process that died lapses, and the same thread holds the task again.
    engine.advance(121_000);
    yield* after.reconcile();
    assert.equal(engine.leaseOf("task-7")?.origin, `thread:${ENVIRONMENT}/${THREAD}`);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-restart-")));
});

it.effect("adopts the link another writer set first and never overwrites it", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    engine.beforeNextPut(() => {
      engine.writeLink("task-7", { environmentId: OTHER, threadId: THEIRS, setBy: OTHER });
    });
    const threads = yield* service(store);
    yield* threads.reconcile();
    // The engine's value is read back after the refusal and stands as it was written: a thread id
    // of another environment keeps its colons, slash and percent sign.
    assert.deepEqual(
      engine.requests.slice(-2).map((request) => `${request.method} ${request.path}`),
      ["PUT /api/tasks/task-7/board-thread", "GET /api/tasks/task-7"],
    );
    assert.equal(engine.linkOf("task-7")?.threadId, THEIRS);
    assert.equal(engine.linkOf("task-7")?.setBy, OTHER);
    // The thread made here holds no task: it is archived, not deleted, and claims nothing.
    assert.isNotNull(store.threads.get(THREAD)!.archivedAt);
    assert.isNull(engine.leaseOf("task-7"));
    yield* threads.reconcile();
    assert.equal(engine.linkOf("task-7")?.threadId, THEIRS);
    assert.equal(linkWrites(engine).length, 1);
    assert.equal(engine.requests.filter((request) => request.method === "PUT").length, 1);
    // A person restores the displaced thread. The task is still another conversation's, so the
    // next pass archives it again, each time it is restored: it never sits open in no list.
    for (const restored of [1, 2]) {
      yield* store.restore(THREAD);
      assert.isNull(store.threads.get(THREAD)!.archivedAt);
      yield* threads.reconcile();
      assert.isNotNull(store.threads.get(THREAD)!.archivedAt, `restore ${restored}`);
    }
    assert.equal(engine.linkOf("task-7")?.threadId, THEIRS);
    assert.equal(puts(engine).length, 1);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-conflict-")));
});

it.effect("makes no thread for a moved task, and archives one the engine refuses as moved", () => {
  const engine = board();
  engine.addTask({ id: "moved-1", state: "moved" });
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    // The task moves to another machine after the lanes were read and before the link is written.
    store.hooks.afterCreate = () => {
      engine.task("task-7").state = "moved";
    };
    const threads = yield* service(store);
    const holds = yield* threads.reconcile();
    assert.deepEqual([...holds], [["task-7", "moved"]]);
    assert.deepEqual([...store.threads.keys()], [THREAD]);
    assert.isNotNull(store.threads.get(THREAD)!.archivedAt);
    assert.isNull(engine.linkOf("task-7"));
    assert.isNull(engine.leaseOf("task-7"));
    // The task that had already moved was never given a thread or a write.
    assert.isFalse(engine.requests.some((request) => request.path.includes("moved-1")));
    // The refusal is final: a later pass that sees the task in work, on this server or on a new
    // one after a restart, writes nothing while the thread stays archived.
    engine.task("task-7").state = "running";
    assert.deepEqual([...(yield* threads.reconcile())], [["task-7", "archived-thread"]]);
    assert.deepEqual(
      [...(yield* (yield* service(store)).reconcile())],
      [["task-7", "archived-thread"]],
    );
    assert.equal(puts(engine).length, 1);
    assert.isNull(engine.linkOf("task-7"));
    // Restored while the task is still on the other machine. The lanes no longer list it, so
    // the task's own detail is what says it moved: the thread holds nothing and is archived
    // again, each time it is restored, on this server and on a new one after a restart.
    engine.task("task-7").state = "moved";
    for (const pass of [threads, yield* service(store)]) {
      yield* store.restore(THREAD);
      assert.isNull(store.threads.get(THREAD)!.archivedAt);
      assert.deepEqual([...(yield* pass.reconcile())], []);
      assert.isNotNull(store.threads.get(THREAD)!.archivedAt);
      assert.deepEqual(engine.requests.at(-1), {
        method: "GET",
        path: "/api/tasks/task-7",
        body: undefined,
      });
    }
    assert.equal(puts(engine).length, 1);
    // The task came back and its link is free: restoring the thread is what links it, on the
    // next pass, and it is the task's conversation from then on.
    engine.task("task-7").state = "running";
    assert.deepEqual([...(yield* threads.reconcile())], [["task-7", "archived-thread"]]);
    yield* store.restore(THREAD);
    assert.deepEqual([...(yield* threads.reconcile())], []);
    assert.equal(engine.linkOf("task-7")?.threadId, THREAD);
    assert.equal(engine.linkOf("task-7")?.environmentId, ENVIRONMENT);
    assert.isNotNull(engine.leaseOf("task-7"));
    yield* threads.reconcile();
    assert.isNull(store.threads.get(THREAD)!.archivedAt);
    assert.equal(store.threads.size, 1);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-moved-")));
});

it.effect(
  "archives a moved task's thread once its link is gone, and keeps one it still holds",
  () => {
    const engine = board();
    engine.addTask({ id: "task-7" });
    engine.addTask({ id: "task-8" });
    engine.addTask({ id: "task-9" });
    const store = threadStore();
    const threadOf = (id: string) => boardTaskThreadId(boardTaskOf("work", id)!);
    return Effect.gen(function* () {
      const threads = yield* service(store);
      yield* threads.reconcile();
      // Three linked tasks leave this machine. One lost its link first, one keeps it, and one is
      // still on its way, which the lanes go on listing.
      engine.handle("DELETE", "/api/tasks/task-7/board-thread", { key: engine.key });
      engine.task("task-7").state = "moved";
      engine.task("task-8").state = "moved";
      engine.task("task-9").state = "moving";
      yield* threads.reconcile();
      assert.isNotNull(store.threads.get(THREAD)!.archivedAt);
      // A thread its moved task still names stays the task's conversation, and claims nothing.
      for (const id of ["task-8", "task-9"]) {
        assert.isNull(store.threads.get(threadOf(id))!.archivedAt, id);
        assert.equal(engine.linkOf(id)?.threadId, threadOf(id));
        assert.isNull(engine.leaseOf(id), id);
      }
      assert.isNull(engine.leaseOf("task-7"));
      // A forced restore of the moved task's thread cannot leave it open in no list.
      yield* store.restore(THREAD);
      yield* threads.reconcile();
      assert.isNotNull(store.threads.get(THREAD)!.archivedAt);
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-moved-away-")));
  },
);

it.effect("archives the thread of a task the engine no longer has, and never asks again", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    // The task is deleted after the lanes were read and before the link is written.
    store.hooks.afterCreate = () => engine.removeTask("task-7");
    const threads = yield* service(store);
    assert.deepEqual([...(yield* threads.reconcile())], []);
    assert.isNotNull(store.threads.get(THREAD)!.archivedAt);
    assert.equal(puts(engine).length, 1);
    engine.addTask({ id: "task-7" });
    assert.deepEqual(
      [...(yield* (yield* service(store)).reconcile())],
      [["task-7", "archived-thread"]],
    );
    assert.equal(puts(engine).length, 1);
    assert.isNull(engine.linkOf("task-7"));
    assert.equal(store.threads.size, 1);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-not-found-")));
});

it.effect("sends the engine one link write at a time, however many tasks have no link", () => {
  const engine = board();
  const ids = Array.from({ length: 12 }, (_, index) => `task-${index}`);
  for (const id of ids) engine.addTask({ id });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* Effect.all([threads.reconcile(), threads.reconcile(), threads.reconcile()], {
      concurrency: "unbounded",
    });
    assert.equal(engine.linkWrites.most, 1);
    assert.equal(puts(engine).length, ids.length);
    assert.deepEqual(
      ids.map((id) => engine.linkOf(id)?.threadId),
      ids.map((id) => boardTaskThreadId(boardTaskOf("work", id)!)),
    );
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-queue-")));
});

it.effect("refuses a board id with a colon at write, and links a thread id that has them", () => {
  const engine = board();
  engine.setBoard("team:alpha", REPO);
  engine.addTask({ id: "t1", set: "team:alpha" });
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    // No thread, no command and no write for the id the marker cannot carry.
    assert.deepEqual([...(yield* threads.reconcile())], [["t1", "unmarkable-id"]]);
    assert.deepEqual([...store.threads.keys()], [THREAD]);
    assert.isFalse(engine.requests.some((request) => request.path.includes("/t1/")));
    // The thread id T3 writes carries two colons, and the engine takes it as it is.
    assert.equal(THREAD.split(":").length, 3);
    assert.equal(engine.linkOf("task-7")?.threadId, THREAD);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-colon-")));
});

it.effect("says why a started task has no thread instead of falling back to a default", () => {
  const cases = [
    {
      hold: "no-lead",
      teams: [{ team: "development", seats: [{ seat: "qa", role: "qa", harness: "kimi" }] }],
    },
    {
      hold: "no-lead-model",
      teams: [
        { team: "development", seats: [{ seat: "lead", role: "team-lead", harness: "codex" }] },
      ],
    },
    {
      hold: "no-provider",
      teams: [
        {
          team: "development",
          seats: [{ seat: "lead", role: "team-lead", harness: "hermes", model: "m" }],
        },
      ],
    },
    {
      hold: "ambiguous-provider",
      instances: [
        { instanceId: "codex-work", driverKind: "codex", enabled: true },
        { instanceId: "codex-home", driverKind: "codex", enabled: true },
      ],
    },
    { hold: "no-project", projects: [] },
  ] as const;
  return Effect.forEach(cases, (entry) => {
    const engine = board();
    engine.addTask({ id: "task-7" });
    if ("teams" in entry) engine.setTeams(entry.teams);
    const store = threadStore();
    return Effect.gen(function* () {
      const threads = yield* service(store, {
        ...("instances" in entry ? { instances: entry.instances } : {}),
        ...("projects" in entry ? { projects: entry.projects } : {}),
      });
      assert.deepEqual([...(yield* threads.reconcile())], [["task-7", entry.hold]]);
      assert.equal(store.threads.size, 0);
      assert.isNull(engine.linkOf("task-7"));
    }).pipe(Effect.provide(deliveryLayer(engine, `board-threads-${entry.hold}-`)));
  });
});

it.effect("writes no link without the approval key, and none on a wrong one", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    const keyless = yield* service(store, { key: null });
    assert.deepEqual([...(yield* keyless.reconcile())], [["task-7", "no-key"]]);
    // Nothing is sent: a keyless write would count against a person's approval attempts.
    assert.isFalse(engine.requests.some((request) => request.method === "PUT"));
    const wrong = yield* service(store, { key: "not the passphrase" });
    assert.deepEqual([...(yield* wrong.reconcile())], [["task-7", "refused"]]);
    assert.isNull(engine.linkOf("task-7"));
    assert.isNull(store.threads.get(THREAD)!.archivedAt);
    const keyed = yield* service(store);
    assert.deepEqual([...(yield* keyed.reconcile())], []);
    assert.equal(engine.linkOf("task-7")?.threadId, THREAD);
    assert.equal(store.threads.size, 1);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-key-")));
});

it.effect(
  "links a task once its approval key is saved in Settings, and none once it is cleared",
  () => {
    const engine = board();
    engine.addTask({ id: "task-7" });
    const store = threadStore();
    return Effect.gen(function* () {
      const threads = yield* service(store, { key: "settings" });
      assert.deepEqual([...(yield* threads.reconcile())], [["task-7", "no-key"]]);
      assert.isNull(engine.linkOf("task-7"));
      const delivery = yield* DeliveryService.DeliveryService;
      assert.deepEqual(yield* delivery.setBoardApprovalKey("scratch approval passphrase"), {
        source: "settings",
        stored: true,
      });
      assert.deepEqual([...(yield* threads.reconcile())], []);
      assert.equal(engine.linkOf("task-7")?.threadId, THREAD);

      // Cleared, the key leaves the store and the next task waits for one again.
      assert.deepEqual(yield* delivery.setBoardApprovalKey(null), {
        source: "none",
        stored: false,
      });
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      assert.isTrue(Option.isNone(yield* secrets.get(DeliveryService.BOARD_APPROVAL_KEY_SECRET)));
      engine.addTask({ id: "task-8" });
      assert.deepEqual([...(yield* threads.reconcile())], [["task-8", "no-key"]]);
      assert.isNull(engine.linkOf("task-8"));
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-saved-key-")));
  },
);

it.effect(
  "archives the thread of a task that was deleted, and leaves a finished task's open",
  () => {
    const engine = board();
    engine.addTask({ id: "task-7" });
    engine.addTask({ id: "task-8" });
    const store = threadStore();
    return Effect.gen(function* () {
      const threads = yield* service(store);
      yield* threads.reconcile();
      const finished = boardTaskThreadId(boardTaskOf("work", "task-8")!);
      engine.task("task-8").lane = "completed";
      engine.task("task-8").state = "completed";
      engine.removeTask("task-7");
      yield* threads.reconcile();
      assert.isNotNull(store.threads.get(THREAD)!.archivedAt);
      // A finished task keeps its conversation where the task view reads it; its slot is freed.
      assert.isNull(store.threads.get(finished)!.archivedAt);
      assert.equal(engine.linkOf("task-8")?.threadId, finished);
      assert.isNull(engine.leaseOf("task-8"));
      // A person restores the deleted task's thread. Its task is gone, so no list would show it
      // and the board's archive no longer would either: the next pass archives it again, on this
      // server and on a new one after a restart, however often it is restored.
      yield* store.restore(THREAD);
      assert.isNull(store.threads.get(THREAD)!.archivedAt);
      yield* threads.reconcile();
      assert.isNotNull(store.threads.get(THREAD)!.archivedAt);
      yield* store.restore(THREAD);
      yield* (yield* service(store)).reconcile();
      assert.isNotNull(store.threads.get(THREAD)!.archivedAt);
      // A pass repeated over an archived thread sends no further archive.
      const archives = () =>
        store.commands.filter((command) => command.type === "thread.archive").length;
      const sent = archives();
      yield* threads.reconcile();
      assert.equal(archives(), sent);
      assert.isNull(store.threads.get(finished)!.archivedAt);
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-ended-")));
  },
);

it.effect("makes nothing on an engine that serves no board thread link", () => {
  const engine = board({ servesLink: false });
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    assert.deepEqual([...(yield* threads.reconcile())], []);
    assert.equal(store.threads.size, 0);
    assert.deepEqual(
      engine.requests.map((request) => request.method),
      ["GET"],
    );
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-old-engine-")));
});

it.effect("keeps the link and claim routes for the server: a client's act is refused", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  return Effect.gen(function* () {
    const delivery = yield* DeliveryService.DeliveryService;
    for (const path of [
      "/api/tasks/task-7/board-thread",
      "/api/orchestration/tasks/task-7/claim",
      "/api/orchestration/tasks/task-7/release",
      "/api/tasks/task-7/activity",
      "/api/tasks/task-7/steers/1/delivered",
      "/api/tasks/task-7/lead-pick",
    ]) {
      const refused = yield* delivery.act({ path, body: { key: engine.key } }).pipe(Effect.result);
      assert.equal(refused._tag, "Failure");
    }
    assert.deepEqual(engine.requests, []);
    // The server's own clear is answered 204 with no body, whether or not a link was set.
    const cleared = yield* delivery.boardThreadAct({
      method: "DELETE",
      path: "/api/tasks/task-7/board-thread",
      body: { key: engine.key, setBy: ENVIRONMENT },
    });
    assert.isNull(cleared.body);
    const unknown = yield* delivery
      .boardThreadAct({
        method: "DELETE",
        path: "/api/tasks/no-such-task/board-thread",
        body: { key: engine.key, setBy: ENVIRONMENT },
      })
      .pipe(Effect.result);
    assert.equal(unknown._tag === "Failure" ? unknown.failure.status : null, 404);
    const pick = yield* delivery
      .boardThreadAct({ method: "POST", path: "/api/tasks/task-7/lead-pick", body: {} })
      .pipe(Effect.result);
    assert.equal(pick._tag === "Failure" ? pick.failure.status : null, 404);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-act-")));
});

const ingests = (engine: ScratchEngine) =>
  engine.requests.filter((request) => request.path.endsWith("/activity")).length;
const undelivered = (store: ThreadStore) =>
  store.commands.flatMap((command) =>
    command.type === "message.dispatch" &&
    command.messageId.startsWith("message:board-steer-undelivered:")
      ? [command]
      : [],
  );
const steerSends = (store: ThreadStore) =>
  store.commands.filter((command) => command.type === "message.dispatch");

it.effect("mirrors each conversation event once, across a restart and a replaced thread", () => {
  const engine = board();
  // A run under way takes the person's words as a steer, so no undelivered notice is mirrored.
  engine.addTask({ id: "task-7", run: { id: "run-1" } });
  const store = threadStore();
  return Effect.gen(function* () {
    const first = yield* service(store);
    yield* first.reconcile();
    store.say(THREAD, "m-1", "Build the  thing\nplease", "system");
    store.reply(THREAD, "x".repeat(300));
    store.say(THREAD, "m-2", "a person's words", "user");
    store.say(THREAD, "message:board-brief:att-plan", "The engine's brief", "system");
    store.reply(THREAD, "The engine's plan");
    yield* first.reconcile();
    // Each seq is the event store's own; a streamed reply counts once, when its run completes. A
    // person's words are a steer with no excerpt, so they never reach the card. An engine step and
    // its answer are left out whole: the engine has its own record of both.
    assert.deepEqual(
      engine.activityOf("task-7").map((row) => [row.seq, row.kind, row.excerpt, row.setBy]),
      [
        [1, "message", "Build the thing please", ENVIRONMENT],
        [4, "summary", `${"x".repeat(199)}…`, ENVIRONMENT],
        [5, "steer", null, ENVIRONMENT],
      ],
    );
    yield* first.reconcile();
    assert.equal(ingests(engine), 3);
    // A restarted server starts from the engine's highest seq and sends nothing it already has.
    const after = yield* service(store);
    yield* after.reconcile();
    assert.equal(ingests(engine), 3);
    // A replacing conversation's events come later in the one sequence, so no seq is reused.
    const replacement = ThreadId.make("board-task:work:task-7:replacement");
    engine.writeLink("task-7", {
      environmentId: ENVIRONMENT,
      threadId: replacement,
      setBy: ENVIRONMENT,
    });
    store.say(replacement, "m-3", "Start again", "system");
    yield* after.reconcile();
    assert.deepEqual(
      engine.activityOf("task-7").map((row) => row.seq),
      [1, 4, 5, 10],
    );
    const delivery = yield* DeliveryService.DeliveryService;
    yield* delivery.boardThreadAct({
      method: "POST",
      path: "/api/tasks/task-7/activity",
      body: {
        seq: 11,
        at: "2026-11-23T00:00:00.000Z",
        kind: "message",
        setBy: "previous-environment",
        key: engine.key,
      },
    });
    store.say(replacement, "m-4", "From a separate sequence", "system");
    store.say(replacement, "m-5", "Another event after transfer", "system");
    const beforeTransfer = ingests(engine);
    yield* (yield* service(store)).reconcile();
    assert.equal(ingests(engine), beforeTransfer);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-mirror-")));
});

it.effect("tells the lead once per QA entry when its hand-off is awaited", () => {
  const engine = board();
  const task = engine.addTask({ id: "task-7", run: { id: "run-1" } });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    const firstDeadline = "2026-11-22T10:30:00.000Z";
    const reworkDeadline = "2026-11-22T11:00:00.000Z";
    for (const { hold, noticeCount } of [
      { hold: null, noticeCount: 0 },
      { hold: { stage: "qa", deadline: firstDeadline, handoff: "handed" }, noticeCount: 0 },
      { hold: { stage: "qa", deadline: firstDeadline, handoff: null }, noticeCount: 1 },
      { hold: { stage: "qa", deadline: reworkDeadline, handoff: null }, noticeCount: 2 },
    ] as const) {
      task.hold = hold;
      yield* threads.reconcile();
      yield* threads.reconcile();
      assert.lengthOf(steerSends(store), noticeCount);
    }
    const [first, rework] = steerSends(store);
    assert.include(first?.text, firstDeadline);
    assert.include(rework?.text, reworkDeadline);
    assert.match(String(first?.text), /delivery_seat_handoff/);
    assert.notEqual(first?.messageId, rework?.messageId);
    assert.notEqual(first?.commandId, rework?.commandId);
    task.seatModels = { lead: { harness: "codex", model: "gpt-6-sol", source: "picked" } };
    task.hold = { stage: "qa", deadline: "2026-11-22T11:30:00.000Z", handoff: null };
    yield* threads.reconcile();
    assert.lengthOf(steerSends(store), 3);
    assert.deepEqual(steerSends(store)[2]?.modelSelection, {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6-sol",
    });
    task.hold = { stage: "qa", deadline: "2026-11-22T12:00:00.000Z", handoff: null };
    engine.dropNext(/^\/api\/tasks\/task-7$/);
    yield* threads.reconcile();
    assert.lengthOf(steerSends(store), 4);
    assert.include(steerSends(store)[3]?.text, task.hold.deadline);
    assert.isUndefined(steerSends(store)[3]?.modelSelection);
    yield* threads.reconcile();
    assert.lengthOf(steerSends(store), 4);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-handoff-notice-")));
});

const ownSeqs = (engine: ScratchEngine) =>
  engine
    .activityOf("task-7")
    .filter((row) => row.setBy === ENVIRONMENT)
    .map((row) => row.seq);

it.effect("mirrors beside another environment on a scoped engine, from its own floor", () => {
  const engine = board({ sourceScoped: true });
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    const first = yield* service(store);
    yield* first.reconcile();
    engine.writeLink("task-7", { environmentId: OTHER, threadId: THEIRS, setBy: OTHER });
    engine.ingestFrom("task-7", { seq: 1, setBy: OTHER });
    engine.ingestFrom("task-7", { seq: 90, setBy: OTHER });
    engine.writeLink("task-7", {
      environmentId: ENVIRONMENT,
      threadId: THREAD,
      setBy: ENVIRONMENT,
    });
    store.say(THREAD, "m-1", "One", "system");
    store.say(THREAD, "m-2", "Two", "system");
    yield* (yield* service(store)).reconcile();
    assert.deepEqual(ownSeqs(engine), [1, 2]);
    // The same seq from two sources is kept twice.
    assert.deepEqual(
      engine
        .activityOf("task-7")
        .filter((row) => row.seq === 1)
        .map((row) => row.setBy)
        .toSorted(),
      [ENVIRONMENT, OTHER].toSorted(),
    );
    // A restarted server resumes from its own entry in the floors (2), never the other's (90).
    store.say(THREAD, "m-3", "Three", "system");
    const before = ingests(engine);
    yield* (yield* service(store)).reconcile();
    assert.deepEqual(ownSeqs(engine), [1, 2, 3]);
    assert.equal(ingests(engine), before + 1);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-scoped-")));
});

it.effect("stays paused beside another source on an older engine, then resumes", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    engine.ingestFrom("task-7", { seq: 7, setBy: OTHER });
    store.say(THREAD, "m-1", "One", "system");
    // Without the marker the other source's row would be taken for this one's floor.
    yield* threads.reconcile();
    yield* threads.reconcile();
    assert.equal(ingests(engine), 0);
    // The engine is installed under the running server: the pause lifts, from no floor.
    engine.setSourceScoped(true);
    yield* threads.reconcile();
    assert.deepEqual(ownSeqs(engine), [1]);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-paused-")));
});

it.effect.each([
  { harness: "codex", model: "gpt-6-sol", follows: true },
  { harness: "claude", model: "claude-sonnet", follows: false },
  { harness: "codex", model: null, follows: false },
])(
  "delivers and confirms a queued steer when the published model is $model",
  ({ harness, model, follows }) => {
    const engine = board();
    engine.addTask({ id: "task-7" });
    const store = threadStore();
    return Effect.gen(function* () {
      const threads = yield* service(store);
      yield* threads.reconcile();
      engine.task("task-7").seatModels = { lead: { harness, model, source: "picked" } };
      store.say(THREAD, "m-1", "Build it", "system");
      const steer = engine.queueSteer("task-7", "Use the other API");
      yield* threads.reconcile();
      // The running turn is never interrupted: the steer waits, pending.
      assert.equal(steerSends(store).length, 0);
      assert.equal(engine.steer(steer).state, "pending");
      store.reply(THREAD, "Done");
      // The confirmation is lost on the way, after the steer reached the conversation.
      engine.dropNext(/\/steers\/\d+\/delivered$/);
      yield* threads.reconcile();
      assert.equal(steerSends(store).length, 1);
      assert.deepInclude(steerSends(store)[0], {
        threadId: THREAD,
        messageId: steerMessageId(TASK, steer),
        text: "Use the other API",
        dispatchMode: { type: "queue_after_active" },
      });
      assert.deepEqual(
        steerSends(store)[0]?.modelSelection,
        follows && model !== null
          ? { instanceId: ProviderInstanceId.make("codex"), model }
          : undefined,
      );
      assert.equal(engine.steer(steer).state, "pending");
      // A restarted server confirms it from the conversation and never sends it twice.
      const after = yield* service(store);
      yield* after.reconcile();
      yield* after.reconcile();
      assert.equal(steerSends(store).length, 1);
      assert.equal(engine.steer(steer).state, "delivered");
      assert.deepInclude(engine.activityOf("task-7").at(-1), { kind: "steer", excerpt: null });
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-steer-")));
  },
);

it.effect(
  "keeps a steer pending while its conversation is archived, and tells a refusal failed",
  () => {
    const engine = board();
    engine.addTask({ id: "task-7" });
    const store = threadStore();
    return Effect.gen(function* () {
      const threads = yield* service(store);
      yield* threads.reconcile();
      const steer = engine.queueSteer("task-7", "Stop and ask first");
      store.threads.get(THREAD)!.archivedAt = "2026-11-22T11:00:00.000Z";
      yield* threads.reconcile();
      assert.equal(steerSends(store).length, 0);
      assert.equal(engine.steer(steer).state, "pending");
      yield* store.restore(THREAD);
      store.rejects.add(steerMessageId(TASK, steer));
      yield* threads.reconcile();
      assert.deepInclude(engine.steer(steer), { state: "failed" });
      assert.match(engine.steer(steer).failure ?? "", /rejected/);
      // A failed steer is settled for good: it is not sent again.
      yield* threads.reconcile();
      assert.equal(steerSends(store).length, 1);
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-steer-failed-")));
  },
);

it.effect.each(["approved", "pr-open", "merged", "rejected", "closed"])(
  "never delivers a steer to a task that closed as %s after the lanes read",
  (closed) => {
    const engine = board();
    engine.addTask({ id: "task-7" });
    const store = threadStore();
    return Effect.gen(function* () {
      const threads = yield* service(store);
      yield* threads.reconcile();
      const steer = engine.queueSteer("task-7", "Use the other API");
      engine.beforeNextDetail(() => {
        engine.task("task-7").state = closed;
      });
      yield* threads.reconcile();
      assert.equal(steerSends(store).length, 0);
      assert.deepInclude(engine.steer(steer), { state: "failed" });
      assert.include(engine.steer(steer).failure ?? "", closed);
      yield* threads.reconcile();
      assert.equal(steerSends(store).length, 0);
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-steer-closed-")));
  },
);

it.effect("confirms a delivered steer delivered after its task closes", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    const steer = engine.queueSteer("task-7", "Use the other API");
    engine.dropNext(/\/steers\/\d+\/delivered$/);
    yield* threads.reconcile();
    assert.equal(steerSends(store).length, 1);
    assert.equal(engine.steer(steer).state, "pending");
    engine.task("task-7").state = "merged";
    yield* threads.reconcile();
    assert.equal(engine.steer(steer).state, "delivered");
    assert.equal(steerSends(store).length, 1);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-steer-closed-delivered-")));
});

it.effect("tells a lost failed confirmation again once the task is off the steered set", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    const steer = engine.queueSteer("task-7", "Use the other API");
    engine.beforeNextDetail(() => {
      engine.task("task-7").state = "approved";
    });
    engine.dropNext(/\/steers\/\d+\/failed$/);
    yield* threads.reconcile();
    assert.equal(engine.steer(steer).state, "pending");
    yield* threads.reconcile();
    assert.equal(engine.steer(steer).state, "failed");
    assert.equal(steerSends(store).length, 0);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-steer-closed-retry-")));
});

it.effect.each([
  { lane: "completed", reason: "The task is completed." },
  { lane: "closed-not-done", reason: "The task was closed." },
])("names the $lane lane when the lane finished the task", ({ lane, reason }) => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    const steer = engine.queueSteer("task-7", "Use the other API");
    engine.beforeNextDetail(() => {
      engine.task("task-7").lane = lane;
    });
    yield* threads.reconcile();
    assert.deepInclude(engine.steer(steer), { state: "failed", failure: reason });
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-steer-closed-lane-")));
});

const CLAUDE = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-fable-5-1" };
/** A lineup as plain data, so it compares by value. */
const plainLineup = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const state = yield* (yield* DeliveryService.DeliveryService).threadState(threadId);
    const lineup = state.boardLineup ?? state.lineup;
    return lineup === undefined ? undefined : JSON.parse(JSON.stringify(lineup));
  });
const DEVELOPER = {
  seat: "developer",
  role: "lead-developer",
  modelSelection: { instanceId: "claudeAgent", model: "claude-fable-5-1" },
};
/** A lead and two seats, each with its duty. */
const TEAM_OF_THREE = [
  {
    team: "development",
    seats: [
      { ...TEAMS[0]!.seats[0]!, stages: ["build"] },
      TEAMS[0]!.seats[1]!,
      { seat: "reviewer", role: "reviewer", harness: "codex", model: "gpt-6-sol", stages: ["qa"] },
    ],
  },
];

/** A person's own lineup and team, as a build before board lineups could have saved them. */
const PERSONAL = {
  participants: [
    { seat: "scout", role: "researcher", modelSelection: CLAUDE },
    { seat: "critic", role: "reviewer", modelSelection: CLAUDE },
  ],
};
const legacyStoreOn = (threadId: ThreadId) => ({
  threads: {
    [threadId]: {
      threadId,
      orchestration: PERSONAL,
      session: "session-1",
      team: "research",
      role: "reviewer",
      seat: "critic",
      harness: "codex",
      driver: "codex",
      workspace: REPO,
      configuration: "research@1#digest",
      requestedModel: null,
      memoryScope: "conversation",
      tools: [],
      project: PROJECT,
      boundAt: "2026-11-20T00:00:00.000Z",
    },
  },
  lineups: { [threadId]: PERSONAL },
});

it.effect(
  "makes a task's conversation a team thread: every seat but the lead's, on the engine's picks",
  () => {
    const engine = board();
    engine.setTeams(TEAM_OF_THREE);
    engine.addTask({
      id: "task-7",
      seatModels: {
        lead: { harness: "codex", model: "gpt-6-astra", source: "profile" },
        reviewer: { harness: "claude", model: "claude-sonnet", source: "picked" },
      },
    });
    const store = threadStore();
    return Effect.gen(function* () {
      const threads = yield* service(store);
      assert.deepEqual([...(yield* threads.reconcile())], []);
      const reviewer = {
        seat: "reviewer",
        role: "reviewer",
        modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet" },
        duty: "qa",
      };
      // Read-only seats, and no swap or critique setting: the engine picks.
      assert.deepEqual(yield* plainLineup(THREAD), {
        team: "development",
        participants: [{ ...DEVELOPER, duty: "build" }, reviewer],
      });
      // The lineup only: the lead is bound to no team, so it takes no engine tools.
      const delivery = yield* DeliveryService.DeliveryService;
      assert.isNull((yield* delivery.threadState(THREAD)).binding);
      // Not a snapshot: the engine's next pick reaches the thread on the next pass.
      engine.task("task-7").seatModels = {
        lead: { harness: "codex", model: "gpt-6-astra", source: "profile" },
        reviewer: { harness: "codex", model: "gpt-6-sol", source: "picked" },
      };
      yield* threads.reconcile();
      assert.deepEqual(yield* plainLineup(THREAD), {
        team: "development",
        participants: [
          { ...DEVELOPER, duty: "build" },
          { ...reviewer, modelSelection: { instanceId: "codex", model: "gpt-6-sol" } },
        ],
      });
      // A seat that can no longer run here leaves it, and a restarted server keeps what it shows.
      const restarted = yield* service(store, { instances: [INSTANCES[1]!] });
      yield* restarted.reconcile();
      assert.deepEqual(yield* plainLineup(THREAD), {
        team: "development",
        participants: [{ ...DEVELOPER, duty: "build" }],
      });
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-lineup-")));
  },
);

it.effect("shows the board's lineup on a linked conversation over a person's old one", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  engine.addTask({ id: "task-8" });
  const store = threadStore();
  return Effect.gen(function* () {
    // A conversation linked by a server from before task threads had a lineup, on which a
    // person's lineup and team were saved.
    yield* store.dispatch(
      createBoardTaskThread(TASK, {
        commandId: boardTaskThreadCommandId(TASK),
        threadId: THREAD,
        projectId: PROJECT,
        title: "Task task-7",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
      }),
    );
    engine.writeLink("task-7", {
      environmentId: ENVIRONMENT,
      threadId: THREAD,
      setBy: ENVIRONMENT,
    });
    engine.writeLink("task-8", { environmentId: OTHER, threadId: THEIRS, setBy: OTHER });
    // By its id alone the thread is the board's: nothing a person saved on it is shown.
    assert.isUndefined(yield* plainLineup(THREAD));
    const threads = yield* service(store);
    assert.deepEqual([...(yield* threads.reconcile())], []);
    const shown = yield* plainLineup(THREAD);
    assert.deepEqual(shown, { team: "development", participants: [DEVELOPER] });
    // Another environment's conversation is never given one here.
    assert.isUndefined(yield* plainLineup(ThreadId.make(THEIRS)));
    yield* threads.reconcile();
    yield* (yield* service(store)).reconcile();
    assert.deepEqual(yield* plainLineup(THREAD), shown);
    assert.lengthOf(creates(store), 1);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-backfill-", legacyStoreOn(THREAD))));
});

it.effect(
  "keeps board lineups out of the store an older build reads, so a rollback keeps working",
  () => {
    const engine = board();
    engine.addTask({ id: "task-7" });
    const store = threadStore();
    return Effect.gen(function* () {
      yield* (yield* service(store)).reconcile();
      assert.deepEqual(yield* plainLineup(THREAD), {
        team: "development",
        participants: [DEVELOPER],
      });
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const legacy = yield* fileSystem
        .readFileString(`${stateDir}/delivery-threads.json`)
        .pipe(Effect.orElseSucceed(() => "{}"));
      assert.notInclude(legacy, "developer");
      assert.include(
        yield* fileSystem.readFileString(`${stateDir}/delivery-board-lineups.json`),
        "developer",
      );
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-rollback-")));
  },
);

it.effect(
  "refuses a person's lineup or team on a board task's thread, with or without a shell",
  () => {
    const engine = board();
    const store = threadStore();
    return Effect.gen(function* () {
      const delivery = yield* DeliveryService.DeliveryService;
      // No thread exists for this id yet: its form alone says it is a board task's.
      const lineup = yield* delivery
        .setThreadLineup({ threadId: THREAD, orchestration: PERSONAL })
        .pipe(Effect.flip);
      assert.equal(lineup.reason, "refused");
      const cleared = yield* delivery
        .setThreadLineup({ threadId: THREAD, orchestration: null })
        .pipe(Effect.flip);
      assert.equal(cleared.reason, "refused");
      const bound = yield* delivery
        .bindThread({ threadId: THREAD, team: "research", driver: "codex", cwd: REPO })
        .pipe(Effect.flip);
      assert.equal(bound.reason, "refused");
      // A successor's id has no such form: the board's lineup makes it the board's.
      const successor = limitedLeadHandoffThreadId(RunId.make("failed-board-lead"));
      yield* delivery.setBoardLineup(successor, null);
      const onSuccessor = yield* delivery
        .setThreadLineup({ threadId: successor, orchestration: PERSONAL })
        .pipe(Effect.flip);
      assert.equal(onSuccessor.reason, "refused");
      assert.lengthOf(store.commands, 0);
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-refuse-")));
  },
);

it.effect("keeps claims and steers going when the teams cannot be read", () => {
  const engine = board();
  // A lead alone: its thread has no lineup, so every pass asks for the teams.
  engine.setTeams([{ team: "development", seats: [TEAMS[0]!.seats[1]!] }]);
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    assert.equal(engine.linkOf("task-7")?.threadId, THREAD);
    const steer = engine.queueSteer("task-7", "Use the other API");
    engine.advance(100_000);
    engine.dropNext(/^\/api\/teams$/);
    yield* threads.reconcile();
    assert.equal(engine.steer(steer).state, "delivered");
    engine.advance(100_000);
    assert.isNotNull(engine.leaseOf("task-7"));
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-teams-down-")));
});

it.effect("sends every engine notice into a task's conversation as a system notice", () => {
  const engine = board();
  const task = engine.addTask({ id: "task-7", run: { id: "run-1" } });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    engine.queueSteer("task-7", "Use the other API");
    task.hold = { stage: "qa", deadline: "2026-11-22T10:30:00.000Z", handoff: null };
    yield* threads.reconcile();
    const sends = steerSends(store);
    assert.lengthOf(sends, 2);
    // A notice is what `NativeTeamChat.prepareTurn` answers with no team round, and what the
    // orchestrator takes only as a server-created, queued agent message.
    for (const send of sends) {
      if (send.type !== "message.dispatch") throw new Error("Expected a message");
      assert.deepInclude(send, {
        createdBy: "agent",
        creationSource: "server",
        dispatchMode: { type: "queue_after_active" },
      });
      assert.deepEqual(send.notification, {
        source: { kind: "system" },
        outcome: "updated",
        summary: send.notification?.summary ?? "",
        detail: send.text,
      });
    }
    assert.deepEqual(
      sends.map((send) => (send.type === "message.dispatch" ? send.notification?.summary : null)),
      ["A steer from the board", "The engine is holding QA for your hand-off"],
    );
    // A steer is still a person's words to the card: it is mirrored as one, with no excerpt.
    yield* threads.reconcile();
    assert.isTrue(
      engine.activityOf("task-7").some((row) => row.kind === "steer" && row.excerpt === null),
    );
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-notices-")));
});

it.effect("gives a lead and one seat a one-participant lineup, still a team thread", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    assert.deepEqual([...(yield* threads.reconcile())], []);
    assert.equal(engine.linkOf("task-7")?.threadId, THREAD);
    assert.deepEqual(yield* plainLineup(THREAD), {
      team: "development",
      participants: [DEVELOPER],
    });
    // A person still cannot set a one-participant lineup: only a board task's team may be one.
    const delivery = yield* DeliveryService.DeliveryService;
    const set = yield* delivery
      .setThreadLineup({
        threadId: ThreadId.make("a-person's-thread"),
        orchestration: { participants: [{ ...DEVELOPER, modelSelection: CLAUDE }] },
      })
      .pipe(Effect.flip);
    assert.equal(set.reason, "invalid");
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-one-seat-")));
});

it.effect.each([
  { name: "its lead alone", extra: [] },
  // A seat whose harness no provider here runs does not count toward the team.
  {
    name: "its lead and a seat no provider here runs",
    extra: [{ seat: "researcher", role: "researcher", harness: "hermes", model: "m" }],
  },
])("gives a task whose team is $name a thread with no lineup, nor a person's", ({ extra }) => {
  const engine = board();
  engine.setTeams([{ team: "development", seats: [TEAMS[0]!.seats[1]!, ...extra] }]);
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    // Every task in work gets its conversation: nothing is held for want of a team.
    assert.deepEqual([...(yield* threads.reconcile())], []);
    assert.equal(engine.linkOf("task-7")?.threadId, THREAD);
    assert.isUndefined(yield* plainLineup(THREAD));
    yield* threads.reconcile();
    assert.isUndefined(yield* plainLineup(THREAD));
    // Once the team has a seat that runs here, the next pass gives the thread its lineup.
    engine.setTeams(TEAMS);
    yield* threads.reconcile();
    assert.deepEqual(yield* plainLineup(THREAD), {
      team: "development",
      participants: [DEVELOPER],
    });
  }).pipe(
    Effect.provide(deliveryLayer(engine, "board-threads-lead-alone-", legacyStoreOn(THREAD))),
  );
});

it.effect(
  "shows the other tasks' teams and keeps their steers going past one unreadable pick",
  () => {
    const engine = board();
    engine.addTask({ id: "task-7" });
    engine.addTask({ id: "task-8" });
    const store = threadStore();
    const other = boardTaskThreadId(boardTaskOf("work", "task-8")!);
    return Effect.gen(function* () {
      const threads = yield* service(store);
      yield* threads.reconcile();
      const steer = engine.queueSteer("task-8", "Please continue");
      // A blank model this build cannot read on one task's seat leaves only that seat out.
      engine.task("task-7").seatModels = {
        developer: { harness: "claude", model: " ", source: "picked" },
      };
      engine.task("task-8").seatModels = {
        lead: { harness: "codex", model: "gpt-6-astra", source: "profile" },
        developer: { harness: "claude", model: "claude-sonnet", source: "picked" },
      };
      const pass = yield* threads.reconcile().pipe(Effect.result);
      assert.equal(pass._tag, "Success");
      assert.equal(engine.steer(steer).state, "delivered");
      assert.deepEqual(yield* plainLineup(other), {
        team: "development",
        participants: [
          { ...DEVELOPER, modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet" } },
        ],
      });
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-bad-pick-")));
  },
);

it.effect("holds only the tasks awaiting a thread when the teams cannot be read", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    const steer = engine.queueSteer("task-7", "Use the other API");
    engine.advance(100_000);
    // A task that waits for its first thread needs the teams; the pass goes on without them.
    engine.addTask({ id: "task-8" });
    engine.dropNext(/^\/api\/teams$/);
    assert.deepEqual([...(yield* threads.reconcile())], [["task-8", "no-teams"]]);
    assert.equal(engine.steer(steer).state, "delivered");
    engine.advance(100_000);
    assert.isNotNull(engine.leaseOf("task-7"));
    // The next pass reads them and makes the waiting task's thread.
    assert.deepEqual([...(yield* threads.reconcile())], []);
    assert.isNotNull(engine.linkOf("task-8"));
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-teams-hold-")));
});

it.effect("makes a successor made before board lineups the board's from its marker", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  const successor = limitedLeadHandoffThreadId(RunId.make("old-failed-run"));
  return Effect.gen(function* () {
    yield* store.dispatch(
      createBoardTaskThread(TASK, {
        commandId: CommandId.make("create-old-successor"),
        threadId: successor,
        projectId: PROJECT,
        title: "Task task-7",
        modelSelection: CLAUDE,
      }),
    );
    engine.writeLink("task-7", {
      environmentId: ENVIRONMENT,
      threadId: successor,
      setBy: ENVIRONMENT,
    });
    const delivery = yield* DeliveryService.DeliveryService;
    // Read with its marker's word, before any pass: a person's team saved there is not shown.
    const hinted = yield* delivery.threadState(successor, { boardOwned: true });
    assert.isNull(hinted.binding);
    assert.isUndefined(hinted.lineup);
    // Even when the teams cannot be read, the pass makes it the board's.
    engine.dropNext(/^\/api\/teams$/);
    yield* (yield* service(store)).reconcile();
    assert.isUndefined(yield* plainLineup(successor));
    assert.isNull((yield* delivery.threadState(successor)).binding);
  }).pipe(
    Effect.provide(deliveryLayer(engine, "board-threads-old-successor-", legacyStoreOn(successor))),
  );
});

// Live: an atomic save waits on real time before it gives up.
it.live("saves board lineups again once a save that failed can go through", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  return Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const file = `${stateDir}/delivery-board-lineups.json`;
    // Something in the way of the file: the first save fails, and the lineup is shown anyway.
    yield* fileSystem.makeDirectory(file, { recursive: true });
    const threads = yield* service(threadStore());
    yield* threads.reconcile();
    assert.deepEqual(yield* plainLineup(THREAD), {
      team: "development",
      participants: [DEVELOPER],
    });
    yield* fileSystem.remove(file, { recursive: true });
    yield* threads.reconcile();
    assert.include(yield* fileSystem.readFileString(file), "developer");
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-save-retry-")));
});

it.effect(
  "starts a board task's sessions on the board's team, never a person's old binding",
  () => {
    const engine = board();
    engine.addTask({ id: "task-7" });
    const legacy = legacyStoreOn(THREAD);
    // A person bound the thread to research on Claude before the upgrade.
    Object.assign(legacy.threads[THREAD]!, { driver: "claudeAgent", harness: "claude" });
    return Effect.gen(function* () {
      yield* (yield* service(threadStore())).reconcile();
      const delivery = yield* DeliveryService.DeliveryService;
      const shown = yield* delivery.threadState(THREAD);
      assert.isNull(shown.binding);
      assert.equal(shown.boardLineup?.team, "development");
      // The board's lead runs on Codex: its session starts as an ordinary one, as the panel says.
      assert.isFalse(yield* delivery.prepareThread(THREAD, { driver: "codex", cwd: REPO }));
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-legacy-binding-", legacy)));
  },
);

it.effect(
  "hides a person's held team choice on a board task's thread, and keeps it on disk",
  () => {
    const engine = board();
    engine.addTask({ id: "task-7" });
    const ordinary = ThreadId.make("ordinary");
    // A person's bind to research that never completed before the upgrade.
    const legacy = {
      ...legacyStoreOn(ordinary),
      pending: {
        [THREAD]: {
          threadId: THREAD,
          team: "research",
          role: "reviewer",
          driver: "codex",
          cwd: REPO,
          since: "2026-11-20T00:00:00.000Z",
          why: "the engine was offline",
        },
      },
    };
    return Effect.gen(function* () {
      yield* (yield* service(threadStore())).reconcile();
      const delivery = yield* DeliveryService.DeliveryService;
      for (const state of [
        yield* delivery.threadState(THREAD),
        yield* delivery.threadState(THREAD, { boardOwned: true }),
      ]) {
        assert.isNull(state.pending);
        assert.isNull(state.binding);
        assert.equal(state.boardLineup?.team, "development");
      }
      assert.isFalse(yield* delivery.prepareThread(THREAD, { driver: "codex", cwd: REPO }));
      // A person's own conversation keeps what it had.
      assert.equal((yield* delivery.threadState(ordinary)).binding?.team, "research");
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      assert.include(
        yield* fileSystem.readFileString(`${stateDir}/delivery-threads.json`),
        "the engine was offline",
      );
    }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-held-choice-", legacy)));
  },
);

it.effect("starts an old successor as the board's even when the engine cannot be read", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  const successor = limitedLeadHandoffThreadId(RunId.make("old-failed-run"));
  return Effect.gen(function* () {
    yield* store.dispatch(
      createBoardTaskThread(TASK, {
        commandId: CommandId.make("create-old-successor"),
        threadId: successor,
        projectId: PROJECT,
        title: "Task task-7",
        modelSelection: CLAUDE,
      }),
    );
    engine.writeLink("task-7", {
      environmentId: ENVIRONMENT,
      threadId: successor,
      setBy: ENVIRONMENT,
    });
    // The first pass cannot read the lanes: it still makes the thread the board's by its marker.
    engine.dropNext(/^\/api\/lanes$/);
    const pass = yield* (yield* service(store)).reconcile().pipe(Effect.result);
    assert.equal(pass._tag, "Failure");
    const delivery = yield* DeliveryService.DeliveryService;
    assert.isNull((yield* delivery.threadState(successor)).binding);
    // Its session starts as the read says: not on the person's old binding.
    assert.isFalse(yield* delivery.prepareThread(successor, { driver: "claudeAgent", cwd: REPO }));
  }).pipe(
    Effect.provide(
      deliveryLayer(engine, "board-threads-successor-offline-", legacyStoreOn(successor)),
    ),
  );
});

/**
 * The thread state a client from before board lineups decodes (`cee1846c`), frozen here so this
 * stays a test of what such a client reads.
 */
const MasterThreadState = Schema.Struct({
  binding: Schema.NullOr(DeliveryThreadBinding),
  pending: Schema.NullOr(DeliveryThreadPending),
  lineup: Schema.optional(
    Schema.Struct({
      participants: Schema.Array(
        Schema.Struct({
          seat: TrimmedNonEmptyString,
          role: TrimmedNonEmptyString,
          modelSelection: ModelSelection,
          access: Schema.optional(
            Schema.Literals(["read-only", "approval-required", "full-access"]),
          ),
          picked: Schema.optional(Schema.Boolean),
          duty: Schema.optional(Schema.Literals(["build", "qa"])),
          substitute: Schema.optional(ModelSelection),
        }),
      ).check(Schema.isMinLength(2), Schema.isMaxLength(12)),
      critique: Schema.optional(Schema.Literals(["first", "always", "never"])),
      limitedSeat: Schema.optional(Schema.Literals(["swap", "ask", "skip"])),
      access: Schema.optional(Schema.Literals(["approval-required", "full-access"])),
      team: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
  rememberedLineup: Schema.optional(DeliveryRememberedLineup),
});
const encodeThreadState = Schema.encodeEffect(DeliveryThreadState);
const decodeByOlderClient = Schema.decodeUnknownEffect(MasterThreadState);
/** A thread's state as the RPC sends it, read back by a client from before board lineups. */
const readByOlderClient = (state: DeliveryThreadState) =>
  encodeThreadState(state).pipe(Effect.flatMap(decodeByOlderClient));

it.effect.each([
  { name: "a lead and one seat", teams: TEAMS, seats: 1 },
  { name: "a lead and two seats", teams: TEAM_OF_THREE, seats: 2 },
])("sends $name in a thread state a client from before board lineups reads", ({ teams, seats }) => {
  const engine = board();
  engine.setTeams(teams);
  engine.addTask({ id: "task-7" });
  return Effect.gen(function* () {
    yield* (yield* service(threadStore())).reconcile();
    const delivery = yield* DeliveryService.DeliveryService;
    for (const state of [
      yield* delivery.threadState(THREAD),
      yield* delivery.threadState(THREAD, { boardOwned: true }),
    ]) {
      // An older client reads a team it can show, or, for one seat, an ordinary conversation.
      const older = yield* readByOlderClient(state);
      assert.equal(older.lineup?.participants.length, seats === 1 ? undefined : seats);
      assert.isNull(older.binding);
      // Clients that know board lineups read the team, one seat included.
      assert.lengthOf(state.boardLineup?.participants ?? [], seats);
    }
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-older-client-")));
});

it.effect("gives each part of a split task its own thread, and none to the parent", () => {
  const engine = board();
  // A parent putting its parts together is in work by its lane, and still gets no thread.
  const whole = engine.addTask({ id: "whole-3", lane: "in-work", state: "doing" });
  engine.addTask({
    id: "part-1",
    served: { partOf: { id: "whole-3", number: 1002, title: "The whole", here: true } },
  });
  // A part whose parent is not here is worked like any other part.
  engine.addTask({
    id: "part-2",
    served: { partOf: { id: "whole-elsewhere", number: null, title: null, here: false } },
  });
  const store = threadStore();
  const threadOf = (id: string) => boardTaskThreadId(boardTaskOf("work", id)!);
  return Effect.gen(function* () {
    const threads = yield* service(store);
    // Before its split the task is worked as itself, with a thread and a claim.
    yield* threads.reconcile();
    assert.isNotNull(engine.leaseOf("whole-3"));
    whole.served = { split: true };
    engine.advance(30_000);
    assert.deepEqual([...(yield* threads.reconcile())], []);
    assert.deepEqual(
      [...store.threads.keys()].toSorted(),
      [threadOf("part-1"), threadOf("part-2"), threadOf("whole-3")].toSorted(),
    );
    assert.equal(engine.linkOf("part-1")?.threadId, threadOf("part-1"));
    assert.equal(engine.linkOf("part-2")?.threadId, threadOf("part-2"));
    assert.isNotNull(engine.leaseOf("part-1"));
    assert.isNotNull(engine.leaseOf("part-2"));
    // Split, the parent releases its claim and keeps the thread it had, unarchived.
    assert.isNull(engine.leaseOf("whole-3"));
    assert.isNull(store.threads.get(threadOf("whole-3"))!.archivedAt);
    // A parent split before it had a thread is never given one.
    engine.addTask({ id: "whole-4", lane: "in-work", state: "doing", served: { split: true } });
    yield* threads.reconcile();
    assert.isFalse(store.threads.has(threadOf("whole-4")));
    assert.isNull(engine.linkOf("whole-4"));
    assert.isNull(engine.leaseOf("whole-4"));
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-parts-")));
});

it.effect("tells the engine a person's words in a task thread as a thread steer, once", () => {
  const engine = board();
  const task = engine.addTask({ id: "task-7", run: { id: "run-1" } });
  const store = threadStore();
  const steered = () => engine.steeredOf("task-7").map(({ text, by, from }) => [text, by, from]);
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    store.say(THREAD, "m-1", "Build it", "system");
    store.reply(THREAD, "Planned");
    store.say(THREAD, "m-2", "Use the other API", "user");
    yield* threads.reconcile();
    // Only a person's words are a steer; the engine's own brief is not.
    assert.deepEqual(steered(), [["Use the other API", "person", "thread"]]);
    // The engine queues no thread steer back, so nothing is delivered into the thread again.
    assert.deepEqual(steerSends(store), []);
    assert.equal(engine.requests.filter((r) => r.path.includes("/steers/")).length, 0);
    yield* threads.reconcile();
    yield* (yield* service(store)).reconcile();
    assert.deepEqual(steered(), [["Use the other API", "person", "thread"]]);

    // The engine away: the words are told on a later pass, before their mirror.
    engine.dropNext(/\/steer$/);
    store.reply(THREAD, "On it");
    store.say(THREAD, "m-3", "Also add tests", "user");
    const before = ingests(engine);
    yield* threads.reconcile();
    assert.equal(steered().length, 1);
    // The mirror never waits on a steer: the reply and the words are both mirrored.
    assert.equal(ingests(engine), before + 2);
    yield* threads.reconcile();
    assert.deepEqual(steered().at(-1), ["Also add tests", "person", "thread"]);

    // A mirror lost after its steer went through sends only the mirror again.
    engine.dropNext(/\/activity$/);
    store.reply(THREAD, "Tests added");
    store.say(THREAD, "m-4", "Thanks", "user");
    yield* threads.reconcile();
    yield* threads.reconcile();
    yield* threads.reconcile();
    assert.deepEqual(
      steered().map(([text]) => text),
      ["Use the other API", "Also add tests", "Thanks"],
    );
    assert.deepEqual(
      engine.activityOf("task-7").map((row) => row.kind),
      ["message", "summary", "steer", "summary", "steer", "summary", "steer"],
    );

    // Words the run took are told in no notice.
    assert.equal(undelivered(store).length, 0);
    // With no run under way the engine refuses the steer; the words stay mirrored and are not
    // tried again.
    task.run = null;
    store.reply(THREAD, "Done");
    store.say(THREAD, "m-5", "One more thing", "user");
    yield* threads.reconcile();
    yield* threads.reconcile();
    assert.equal(steered().length, 3);
    assert.equal(engine.requests.filter((r) => r.path.endsWith("/steer")).length, 4);
    assert.equal(engine.activityOf("task-7").at(-1)?.kind, "steer");
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-thread-steer-")));
});

it.effect("tells a person's words once across a restart after their mirror was lost", () => {
  const engine = board();
  engine.addTask({ id: "task-7", run: { id: "run-1" } });
  const store = threadStore();
  return Effect.gen(function* () {
    yield* (yield* service(store)).reconcile();
    store.say(THREAD, "m-1", "Use the other API", "user");
    // The steer is taken, then its mirror is lost, and the server restarts before the next pass.
    engine.dropNext(/\/activity$/);
    yield* (yield* service(store)).reconcile();
    assert.equal(engine.steeredOf("task-7").length, 1);
    assert.equal(engine.activityOf("task-7").length, 0);
    const restarted = yield* service(store);
    yield* restarted.reconcile();
    yield* restarted.reconcile();
    assert.deepEqual(
      engine.steeredOf("task-7").map(({ text }) => text),
      ["Use the other API"],
    );
    // The steer carries a key stable per message, for an engine that dedupes on it.
    const refs = engine.requests
      .filter((request) => request.path.endsWith("/steer"))
      .map((request) => (request.body as { ref?: string }).ref);
    assert.deepEqual(refs, [`thread:${THREAD}:m-1`]);
    assert.deepEqual(
      engine.activityOf("task-7").map((row) => row.kind),
      ["steer"],
    );
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-steer-restart-")));
});

it.effect("tells a thread steer again with its ref after an engine error, applied once", () => {
  const engine = board();
  engine.addTask({ id: "task-7", run: { id: "run-1" } });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    store.say(THREAD, "m-1", "Use the other API", "user");
    engine.answerNext(/\/steer$/, 500, { error: "the run could not be told" });
    yield* threads.reconcile();
    // The mirror does not wait for the steer.
    assert.equal(engine.activityOf("task-7").length, 1);
    yield* threads.reconcile();
    yield* threads.reconcile();
    const sent = engine.requests.filter((request) => request.path.endsWith("/steer"));
    assert.deepEqual(
      sent.map((request) => (request.body as { ref?: string }).ref),
      [`thread:${THREAD}:m-1`, `thread:${THREAD}:m-1`],
    );
    assert.equal(engine.steeredOf("task-7").length, 1);
    assert.deepEqual(
      engine.activityOf("task-7").map((row) => row.kind),
      ["steer"],
    );
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-steer-error-")));
});

it.effect("gives up on a thread steer the engine keeps failing, and says so once", () => {
  const engine = board();
  engine.addTask({ id: "task-7", run: { id: "run-1" } });
  const store = threadStore();
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-22T10:00:00.000Z"));
    const threads = yield* service(store);
    yield* threads.reconcile();
    store.say(THREAD, "m-1", "Use the other API", "user");
    engine.answerNext(/\/steer$/, 500, { error: "the run could not be told" });
    yield* threads.reconcile();
    // Within the hand-off wait it is tried again; the mirror goes on.
    assert.equal(undelivered(store).length, 0);
    assert.equal(engine.activityOf("task-7").length, 1);
    yield* TestClock.adjust("31 minutes");
    engine.answerNext(/\/steer$/, 500, { error: "the run could not be told" });
    yield* threads.reconcile();
    const [notice] = undelivered(store);
    assert.include(notice?.text, "This message didn't reach the team");
    assert.include(notice?.text, "Use the other API");
    // A system notice: the lead reads it, and no team round starts on it.
    assert.equal(notice?.notification?.source.kind, "system");
    assert.equal(engine.steeredOf("task-7").length, 0);
    // The words, then the notice, are mirrored.
    assert.deepEqual(
      engine.activityOf("task-7").map((row) => row.kind),
      ["steer", "steer"],
    );
    const restarted = yield* service(store);
    yield* restarted.reconcile();
    yield* restarted.reconcile();
    assert.equal(undelivered(store).length, 1);
    // Past the window it is given up without being sent again.
    assert.equal(engine.requests.filter((r) => r.path.endsWith("/steer")).length, 1);
    // The notice is mirrored like the engine's other notices, with no excerpt.
    assert.deepEqual(
      engine.activityOf("task-7").map((row) => [row.kind, row.excerpt]),
      [
        ["steer", null],
        ["steer", null],
      ],
    );
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-steer-give-up-")));
});

it.effect("says once in the thread when the engine refuses a person's words", () => {
  const engine = board();
  // Awaiting approval: no run under way, so the engine refuses a steer with 409.
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    yield* (yield* service(store)).reconcile();
    store.say(THREAD, "m-1", "Use the other API", "user");
    yield* (yield* service(store)).reconcile();
    const [notice] = undelivered(store);
    assert.include(notice?.text, "no run is under way on this task");
    assert.deepEqual(
      engine.activityOf("task-7").map((row) => row.kind),
      ["steer"],
    );
    const restarted = yield* service(store);
    yield* restarted.reconcile();
    yield* restarted.reconcile();
    assert.equal(undelivered(store).length, 1);
    assert.equal(engine.requests.filter((r) => r.path.endsWith("/steer")).length, 1);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-steer-refused-")));
});

it.effect("tells words still being retried as undelivered once their task leaves work", () => {
  const engine = board();
  const task = engine.addTask({ id: "task-7", run: { id: "run-1" } });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    store.say(THREAD, "m-1", "Use the other API", "user");
    engine.answerNext(/\/steer$/, 500, { error: "the run could not be told" });
    yield* threads.reconcile();
    assert.equal(undelivered(store).length, 0);
    // Approved: out of work, so the words can no longer reach a run.
    task.state = "approved";
    yield* threads.reconcile();
    yield* threads.reconcile();
    assert.equal(undelivered(store).length, 1);
    assert.include(undelivered(store)[0]?.text, "the task is no longer in work");
    assert.equal(engine.requests.filter((r) => r.path.endsWith("/steer")).length, 2);
    assert.equal(engine.activityOf("task-7")[0]?.kind, "steer");
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-steer-left-work-")));
});

it.effect("gives up on a lost steer answer past the hand-off wait", () => {
  const engine = board();
  engine.addTask({ id: "task-7", run: { id: "run-1" } });
  const store = threadStore();
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-22T10:00:00.000Z"));
    const threads = yield* service(store);
    yield* threads.reconcile();
    store.say(THREAD, "m-1", "Use the other API", "user");
    engine.dropNext(/\/steer$/);
    yield* threads.reconcile();
    assert.equal(undelivered(store).length, 0);
    // Past the window it is given up without being sent again: stale words never reach a run.
    yield* TestClock.adjust("31 minutes");
    yield* threads.reconcile();
    assert.equal(engine.requests.filter((r) => r.path.endsWith("/steer")).length, 0);
    assert.equal(undelivered(store).length, 1);
    assert.include(undelivered(store)[0]?.text, "could not take it for 30 minutes");
    assert.equal(engine.activityOf("task-7")[0]?.kind, "steer");
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-steer-lost-answer-")));
});

it.effect("posts a notice the thread could not take later, never steering again", () => {
  const engine = board();
  engine.addTask({ id: "task-7" });
  const store = threadStore();
  return Effect.gen(function* () {
    yield* (yield* service(store)).reconcile();
    store.say(THREAD, "m-1", "Use the other API", "user");
    store.unavailable.add("message:board-steer-undelivered:");
    yield* (yield* service(store)).reconcile();
    // Refused 409 and settled; the notice is owed, and the mirror is not held for it.
    assert.equal(undelivered(store).length, 1);
    assert.isFalse(store.messages.get(THREAD)?.has(undelivered(store)[0]!.messageId) ?? false);
    assert.equal(engine.activityOf("task-7")[0]?.kind, "steer");
    // A restart keeps the notice owed, and the steer is never sent again.
    const restarted = yield* service(store);
    yield* restarted.reconcile();
    store.unavailable.clear();
    yield* restarted.reconcile();
    yield* restarted.reconcile();
    const posted = undelivered(store).filter((command) =>
      store.messages.get(THREAD)?.has(command.messageId),
    );
    assert.equal(new Set(posted.map((command) => command.messageId)).size, 1);
    assert.equal(engine.requests.filter((r) => r.path.endsWith("/steer")).length, 1);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-steer-notice-later-")));
});

it.effect("posts a notice owed on an approved task after a restart", () => {
  const engine = board();
  const task = engine.addTask({ id: "task-7", run: { id: "run-1" } });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    store.say(THREAD, "m-1", "Use the other API", "user");
    engine.answerNext(/\/steer$/, 500, { error: "the run could not be told" });
    yield* threads.reconcile();
    // Approved while the steer is retried, and the thread cannot take the notice yet.
    task.state = "approved";
    store.unavailable.add("message:board-steer-undelivered:");
    yield* threads.reconcile();
    // A restart forgets every scan and floor; the ledger still owes the notice.
    store.unavailable.clear();
    const restarted = yield* service(store);
    yield* restarted.reconcile();
    yield* restarted.reconcile();
    const posted = undelivered(store).filter((command) =>
      store.messages.get(THREAD)?.has(command.messageId),
    );
    assert.equal(new Set(posted.map((command) => command.messageId)).size, 1);
    assert.include(posted[0]?.text, "the task is no longer in work");
    assert.equal(engine.requests.filter((r) => r.path.endsWith("/steer")).length, 2);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-steer-approved-restart-")));
});

it.effect("gives up a steer still retried when its task moves, and says so once", () => {
  const engine = board();
  const task = engine.addTask({ id: "task-7", run: { id: "run-1" } });
  const store = threadStore();
  return Effect.gen(function* () {
    const threads = yield* service(store);
    yield* threads.reconcile();
    store.say(THREAD, "m-1", "Use the other API", "user");
    engine.answerNext(/\/steer$/, 500, { error: "the run could not be told" });
    yield* threads.reconcile();
    assert.equal(undelivered(store).length, 0);
    task.state = "moving";
    yield* threads.reconcile();
    task.state = "moved";
    yield* threads.reconcile();
    yield* (yield* service(store)).reconcile();
    assert.equal(undelivered(store).length, 1);
    assert.include(undelivered(store)[0]?.text, "the task moved to another machine");
    // Told once more before it is given up, in case the engine took it before a crash.
    assert.equal(engine.requests.filter((r) => r.path.endsWith("/steer")).length, 2);
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-steer-moved-")));
});

it.effect("never mirrors a person's words the steer ledger could not save", () => {
  const engine = board();
  engine.addTask({ id: "task-7", run: { id: "run-1" } });
  const store = threadStore();
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const ledger = `${stateDir}/delivery-thread-steers.json`;
    yield* (yield* service(store)).reconcile();
    store.say(THREAD, "m-1", "Use the other API", "user");
    // A directory where the ledger goes: every write of it fails.
    yield* fileSystem.remove(ledger, { force: true });
    yield* fileSystem.makeDirectory(ledger, { recursive: true });
    yield* (yield* service(store)).reconcile();
    assert.equal(engine.activityOf("task-7").length, 0);
    assert.equal(engine.steeredOf("task-7").length, 0);
    // Writable again, a restarted server finds the words, tells them and mirrors them.
    yield* fileSystem.remove(ledger, { recursive: true });
    const restarted = yield* service(store);
    yield* restarted.reconcile();
    assert.deepEqual(
      engine.steeredOf("task-7").map(({ text }) => text),
      ["Use the other API"],
    );
    assert.deepEqual(
      engine.activityOf("task-7").map((row) => row.kind),
      ["steer"],
    );
  }).pipe(Effect.provide(deliveryLayer(engine, "board-threads-steer-ledger-fails-")));
});
