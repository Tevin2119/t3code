import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DeliveryService from "../delivery/DeliveryService.ts";
import { peerThreadVisibility } from "../delivery/linkedThreadAccess.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadHandlers from "../mcp/toolkits/thread/handlers.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import { resolveLinkOrigin } from "./threadLaunchLineage.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const forkCases = (
  [
    ["codex", "interrupted"],
    ["claudeAgent", "failed"],
  ] as const
).map(([driverName, status]) => {
  const driver = ProviderDriverKind.make(driverName);
  const instanceId = ProviderInstanceId.make(driver);
  const modelSelection = { instanceId, model: "test-model" };
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId,
    driver,
    getCapabilities: () =>
      Effect.succeed(driver === "codex" ? CodexProviderCapabilities : ClaudeProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("Execution is paused after dispatch for handoff inspection"),
  };
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name: `fork-boundary-${driver}` },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { runEffectWorker: false },
  );

  return { driver, status, instanceId, modelSelection, adapter, layer };
});

it.effect("a linked fork keeps its provenance and leaves PR watching with its parent", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const { instanceId, modelSelection } = forkCases[0]!;
    const sourceThreadId = ThreadId.make("fork-watch-source");
    const sourceRunId = RunId.make("fork-watch-source-run");
    const key = { host: "github.com", repository: "example/repo", number: 1 };
    const link = { url: "https://github.com/example/repo/pull/1", source: "agent" as const };

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("fork-watch-create"),
      threadId: sourceThreadId,
      projectId: ProjectId.make("fork-watch-project"),
      title: "Watching source",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("fork-watch-source-run"),
          type: "run.created",
          threadId: sourceThreadId,
          runId: sourceRunId,
          occurredAt: now,
          payload: {
            id: sourceRunId,
            threadId: sourceThreadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make("fork-watch-source-message"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make("fork-watch-parent-start"),
      threadId: sourceThreadId,
      ...key,
      watching: true,
      link,
    });
    const parentBefore = yield* orchestrator.getThreadShell(sourceThreadId);
    const parentWatch = parentBefore?.pullRequests?.[0]?.watch;
    assert.isDefined(parentWatch);
    assert.lengthOf(parentBefore?.pendingBackgroundTasks ?? [], 1);

    const linkOrigin = {
      sessionId: "peer-session",
      label: "Peer",
      access: "full-access",
    } as const;
    const forked = yield* Effect.gen(function* () {
      const toolkit = yield* ThreadToolkit;
      return yield* toolkit
        .handle("t3_thread_transfer", {
          action: "fork",
          threadId: sourceThreadId,
          sourcePoint: { type: "run", runId: sourceRunId },
        })
        .pipe(Stream.unwrap, Stream.runCollect);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ThreadHandlers.layer).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              DeliveryService.layerTest,
              NodeCrypto.layer,
              Layer.succeed(McpInvocationContext.McpInvocationContext, {
                environmentId: EnvironmentId.make("fork-watch-environment"),
                requestNamespace: "peer",
                thread: undefined,
                client: { ...linkOrigin, linked: true },
                capabilities: new Set(["orchestration" as const]),
                issuedAt: 0,
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: orchestrator.dispatch,
                getThreadShell: orchestrator.getThreadShell,
                getLegacyLaunchAncestor: orchestrator.getLegacyLaunchAncestor,
                getProjectThreadRecords: ({ threadId }, fields, filter) =>
                  orchestrator.getThreadRecords(threadId, fields, filter).pipe(Effect.orDie),
              }),
            ),
          ),
        ),
      ),
    );
    const result = forked.at(-1)?.result;
    assert.isDefined(result);
    const targetThreadId = "targetThreadId" in result ? result.targetThreadId : undefined;
    assert.isDefined(targetThreadId, JSON.stringify(result));
    const fork = yield* orchestrator.getThreadShell(targetThreadId);
    assert.isNotNull(fork);
    assert.deepEqual(fork.linkOrigin, linkOrigin);
    assert.equal(fork.lineage.parentThreadId, sourceThreadId);
    assert.equal(fork.lineage.rootThreadId, sourceThreadId);
    assert.deepEqual(fork.forkedFrom, {
      type: "run",
      threadId: sourceThreadId,
      runId: sourceRunId,
    });
    assert.deepEqual(fork.pullRequests, [
      {
        ...key,
        ...link,
        linkedAt: parentWatch.startedAt,
        snapshot: null,
        stack: null,
      },
    ]);
    assert.deepEqual(fork.pendingBackgroundTasks, []);
    assert.deepEqual(yield* orchestrator.getThreadShell(sourceThreadId), parentBefore);

    const stale = yield* orchestrator
      .dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("fork-watch-stale-sync"),
        threadId: targetThreadId,
        ...key,
        startedAt: parentWatch.startedAt,
        watch: parentWatch,
        wake: {
          messageId: MessageId.make("fork-watch-unwanted-wake"),
          text: "A check failed",
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "A check failed",
          },
        },
      })
      .pipe(Effect.flip);
    assert.equal(stale._tag, "OrchestratorDispatchError");
    assert.deepEqual((yield* orchestrator.getThreadProjection(targetThreadId)).runs, []);

    yield* TestClock.adjust("1 second");
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make("fork-watch-opt-in"),
      threadId: targetThreadId,
      ...key,
      watching: true,
      link,
    });
    const watchingFork = yield* orchestrator.getThreadShell(targetThreadId);
    assert.isDefined(watchingFork?.pullRequests?.[0]?.watch);
    assert.notEqual(watchingFork.pullRequests[0].watch.startedAt, parentWatch.startedAt);
    assert.lengthOf(watchingFork.pendingBackgroundTasks ?? [], 1);
    assert.deepEqual(yield* orchestrator.getThreadShell(sourceThreadId), parentBefore);

    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make("fork-watch-opt-out"),
      threadId: targetThreadId,
      ...key,
      watching: false,
    });
    const stoppedFork = yield* orchestrator.getThreadShell(targetThreadId);
    const [forkLink] = fork.pullRequests ?? [];
    assert.isDefined(forkLink);
    assert.deepEqual(stoppedFork?.pullRequests, [
      { ...forkLink, endedWatch: watchingFork.pullRequests[0].watch },
    ]);
    assert.deepEqual(stoppedFork?.pendingBackgroundTasks, []);
    assert.deepEqual(yield* orchestrator.getThreadShell(sourceThreadId), parentBefore);
  }).pipe(Effect.provide(forkCases[0]!.layer)),
);

it.effect.each(["owner", "link", "tied"] as const)(
  "resolves a %s launch ancestor after deletion",
  (kind) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const delivery = yield* DeliveryService.DeliveryService;
      const projectId = ProjectId.make("deleted-launcher-project");
      const ancestor = ThreadId.make(`deleted-launcher:${kind}`);
      const child = ThreadId.make(`deleted-launch-child:${kind}`);
      const linkOrigin = { sessionId: "peer", label: "Peer", access: "full-access" } as const;
      const shared = {
        type: "thread.create",
        projectId,
        title: "Launch ancestry",
        modelSelection: forkCases[0]!.modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      yield* orchestrator.dispatch({
        ...shared,
        commandId: CommandId.make(`${ancestor}:create`),
        threadId: ancestor,
        ...(kind === "link" ? { linkOrigin } : {}),
      });
      yield* orchestrator.dispatch({
        ...shared,
        commandId: CommandId.make(`${child}:create`),
        threadId: child,
        launchedFromThreadId: ancestor,
      });

      const shell = yield* orchestrator.getThreadShell(child);
      assert.isNotNull(shell);
      const expected = kind === "link" ? { linkOrigin } : {};
      assert.deepEqual(yield* resolveLinkOrigin(shell, orchestrator), expected);
      if (kind === "tied") {
        assert.equal(
          yield* peerThreadVisibility(
            shell,
            orchestrator,
            delivery,
            DeliveryService.ownerThreadIndexFixture(new Map([[ancestor, false]])),
            true,
          ),
          "hidden",
        );
      }

      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make(`${ancestor}:delete`),
        threadId: ancestor,
      });
      assert.isNull(yield* orchestrator.getThreadShell(ancestor));
      const surviving = yield* orchestrator.getThreadShell(child);
      assert.isNotNull(surviving);
      assert.deepEqual(yield* resolveLinkOrigin(surviving, orchestrator), expected);
      if (kind === "tied") {
        assert.equal(
          yield* peerThreadVisibility(
            surviving,
            orchestrator,
            delivery,
            DeliveryService.ownerThreadIndexFixture(new Map()),
            true,
          ),
          "hidden",
        );
      }
    }).pipe(Effect.provide(Layer.merge(forkCases[0]!.layer, DeliveryService.layerTest))),
);
