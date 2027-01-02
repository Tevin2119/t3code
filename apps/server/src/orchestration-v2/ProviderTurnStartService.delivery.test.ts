import * as SendFailureNotice from "./SendFailureNotice.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import {
  CheckpointScopeId,
  EnvironmentId,
  CommandId,
  ContextHandoffId,
  ContextTransferId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  ProjectId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import {
  type OrchestrationV2ThreadProjection,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as NativeTeamChat from "../delivery/NativeTeamChat.ts";
import * as DeliveryService from "../delivery/DeliveryService.ts";
import { emptyDiscovery } from "../delivery/deliveryDiscovery.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as DeliveryThreadSession from "../delivery/DeliveryThreadSession.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import { layerNoTaskFolders } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EventSink from "./EventSink.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);

const managedWorktreesDir = "/tmp/provider-turn-start-worktrees";
const layerWorktreeLocation = (worktreesDir = managedWorktreesDir) =>
  Layer.mergeAll(
    Path.layer,
    NodeCrypto.layer,
    Layer.mock(ServerConfig.ServerConfig)({
      worktreesDir,
      stateDir: "/tmp/provider-turn-start-state",
    } as ServerConfig.ServerConfig["Service"]),
    ServerSettings.layerTest(),
  );

function makeLocalCommandHarness(input: {
  readonly text: string;
  readonly senderThreadId?: ThreadId;
  readonly manualContinuation?: boolean;
  readonly deliveryDiscovery?: boolean;
  readonly cancelDuringDiscovery?: boolean;
  readonly nativeResumeUnsupported?: boolean;
  readonly steeringRestart?: boolean;
  readonly nativeGoals?: boolean;
  readonly canForkWhileSourceRunning?: boolean;
  readonly exposesNativeTurnId?: boolean;
  readonly goalDriver?: "opencode" | "antigravity";
  readonly worktreePath?: string;
  readonly worktreesDir?: string;
  readonly workspaceRoot?: string;
  readonly gitWorkflow?: GitWorkflow.GitWorkflowService["Service"];
  readonly fileSystem?: FileSystem.FileSystem;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly recreatedBeforeDispatch?: boolean;
  readonly previousNativeSession?: boolean;
  readonly previousMessages?: ReadonlyArray<string>;
  readonly createdBy?: "agent" | "system";
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly logoutFailure?: string;
  readonly openFailure?: unknown;
  readonly invalidTeamRoster?: boolean;
  readonly refreshedTeam?: "idle" | "busy" | "background" | "shared";
  readonly teamPreparationFailure?: string;
  readonly teamPreparationReason?: "roster" | "state" | "dispatch";
  readonly ensureThreadFailure?: unknown;
  readonly historyReadFailureAfterFallback?: unknown;
  readonly resumeFailure?: ProviderAdapter.ProviderAdapterError;
  readonly interruptOpen?: boolean;
  readonly interruptRunBeforeOpenFailure?: boolean;
  readonly writeFailure?: unknown;
  readonly failReadsAfterRunning?: boolean;
  readonly missingProviderSession?: boolean;
  readonly recoveryReadFailure?: string;
  readonly previousTurn?: {
    readonly runStatus: "failed" | "completed" | "interrupted";
    readonly turnStatus: "running" | "completed" | "interrupted";
    readonly differentThread?: boolean;
    readonly liveSession?: boolean;
    readonly interruptFailure?: boolean;
    readonly interruptCurrentRun?: boolean;
    /** Puts the running turn on an attempt a steering restart superseded. */
    readonly supersededTurn?: boolean;
  };
  /**
   * A side chat whose context targets this run, an earlier run that failed or was cancelled before
   * the provider, or an earlier run that delivered it. `nativeForkFrom` plans a native fork of the
   * parent. `switchedProvider` puts the earlier run and its context on another provider thread.
   */
  readonly sideChat?: {
    readonly contextRun: "current" | "failed" | "cancelled" | "delivered";
    readonly unsentResume?: boolean;
    readonly repeatedResume?: boolean;
    readonly acceptedResume?: boolean;
    readonly restartedResume?: boolean;
    readonly nativeForkFrom?: "idle" | "busy";
    readonly sourceBoundary?: "native" | "synthetic";
    readonly sourceRolledBack?: boolean;
    readonly switchedProvider?: boolean;
    readonly threadRuntimeMode?: OrchestrationV2ThreadProjection["thread"]["runtimeMode"];
  };
}) {
  const settledRuns: Array<string> = [];
  const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
  const threadId = ThreadId.make("thread-native-account-command");
  const runId = RunId.make("run-native-account-command");
  const rootNodeId = NodeId.make("root-native-account-command");
  const attemptId = RunAttemptId.make("attempt-native-account-command");
  const providerThreadId = ProviderThreadId.make("new-provider-thread");
  const providerSessionId = ProviderSessionId.make("new-provider-session");
  const oldProviderThreadId = ProviderThreadId.make("existing-native-provider-thread");
  const oldInstanceId = ProviderInstanceId.make("antigravity-personal");
  const newInstanceId = ProviderInstanceId.make("codex-personal");
  const checkpointScopeId = CheckpointScopeId.make("scope-native-account-command");
  const messageId = MessageId.make("message-native-account-command");
  const run: OrchestrationV2ThreadProjection["runs"][number] = {
    ...(input.manualContinuation ? { manualContinuationOfRunId: RunId.make("stopped-run") } : {}),
    id: runId,
    threadId,
    ordinal: 2,
    providerInstanceId: newInstanceId,
    modelSelection: { instanceId: newInstanceId, model: "gpt-5.4" },
    providerThreadId,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver: ProviderDriverKind.make(
      input.nativeGoals === undefined ? "codex" : (input.goalDriver ?? "opencode"),
    ),
    providerInstanceId: newInstanceId,
    providerSessionId: input.missingProviderSession === true ? null : providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "not_loaded",
    firstRunOrdinal: 2,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const message: OrchestrationV2ThreadProjection["messages"][number] = {
    id: messageId,
    threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: input.text,
    ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
    attachments: [],
    streaming: false,
    createdBy: input.createdBy ?? "user",
    creationSource: input.createdBy === undefined ? "web" : "mcp",
    ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
    createdAt: now,
    updatedAt: now,
  };
  let projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      activeProviderThreadId: providerThreadId,
      projectId: ProjectId.make("project-native-account-command"),
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: input.worktreePath === undefined ? null : "feature/restore",
      worktreePath: input.worktreePath ?? null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    } as OrchestrationV2ThreadProjection["thread"],
    runs: [
      ...(input.previousNativeSession
        ? [
            {
              ...run,
              id: RunId.make("previous-native-run"),
              ordinal: 1,
              status: "completed" as const,
              providerInstanceId: oldInstanceId,
              providerThreadId: oldProviderThreadId,
            },
          ]
        : []),
      run,
    ],
    attempts: [
      {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId: newInstanceId,
        providerThreadId,
        providerTurnId: null,
        reason: input.steeringRestart ? "steering_restart" : "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerThreads: [
      ...(input.previousNativeSession
        ? [
            {
              ...providerThread,
              id: oldProviderThreadId,
              providerInstanceId: oldInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              lastRunOrdinal: 1,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("antigravity"),
                nativeId: "existing-session",
                strength: "strong" as const,
              },
            },
          ]
        : []),
      providerThread,
    ],
    messages: [
      ...(input.previousMessages ?? []).map((text, index) => ({
        ...message,
        id: MessageId.make(`previous-message-${index}`),
        text,
      })),
      message,
    ],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/native-account-command",
        createdAt: now,
      },
    ],
    providerSessions: [],
    providerTurns: [],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  };
  const parentThreadId = ThreadId.make("side-chat-parent");
  const parentRunId = RunId.make("side-chat-parent-run");
  const parentProviderThread = {
    ...providerThread,
    id: ProviderThreadId.make("side-chat-parent-provider-thread"),
    appThreadId: parentThreadId,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-parent-native",
      strength: "strong" as const,
    },
  };
  const parentProviderTurn = (ordinal: number, attemptRunId: RunId) => ({
    attempt: {
      ...projection.attempts[0]!,
      id: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      runId: attemptRunId,
      providerThreadId: parentProviderThread.id,
      status: "completed" as const,
    },
    turn: {
      id: ProviderTurnId.make(`side-chat-parent-turn-${ordinal}`),
      providerThreadId: parentProviderThread.id,
      nodeId: rootNodeId,
      runAttemptId: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      nativeTurnRef:
        ordinal === 1 && input.sideChat?.sourceBoundary === "synthetic"
          ? null
          : {
              driver: providerThread.driver,
              nativeId: `side-chat-parent-native-turn-${ordinal}`,
              strength: "strong" as const,
            },
      ordinal,
      status: "completed" as const,
      startedAt: now,
      completedAt: now,
    },
  });
  const parentRolledBackRunId = RunId.make("side-chat-parent-rolled-back-run");
  const parentTurns = [
    parentProviderTurn(1, parentRunId),
    parentProviderTurn(2, parentRolledBackRunId),
  ];
  const parentRecords = {
    ...projection,
    thread: { ...projection.thread, id: parentThreadId },
    runs: [
      {
        ...run,
        id: parentRunId,
        threadId: parentThreadId,
        ordinal: 1,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[0]!.attempt.id,
        status:
          input.sideChat?.sourceRolledBack === true
            ? ("rolled_back" as const)
            : ("completed" as const),
        completedAt: now,
      },
      {
        ...run,
        id: parentRolledBackRunId,
        threadId: parentThreadId,
        ordinal: 2,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[1]!.attempt.id,
        status: "rolled_back" as const,
        completedAt: now,
      },
      ...(input.sideChat?.nativeForkFrom === "busy"
        ? [
            {
              ...run,
              id: RunId.make("side-chat-parent-busy-run"),
              threadId: parentThreadId,
              ordinal: 3,
              providerThreadId: parentProviderThread.id,
              status: "running" as const,
            },
          ]
        : []),
    ],
    providerThreads: [parentProviderThread],
    attempts: parentTurns.map(({ attempt }) => attempt),
    providerTurns: parentTurns.map(({ turn }) => turn),
    turnItems: [],
  };
  if (input.sideChat !== undefined) {
    const earlierRunId = RunId.make("side-chat-earlier-run");
    projection = {
      ...projection,
      thread: {
        ...projection.thread,
        runtimeMode: input.sideChat.threadRuntimeMode ?? "full-access",
        lineage: {
          parentThreadId,
          relationshipToParent: "fork",
          rootThreadId: parentThreadId,
          sideChat: true,
        },
      },
      runs:
        input.sideChat.contextRun === "current"
          ? projection.runs
          : [
              {
                ...run,
                id: earlierRunId,
                ordinal: 1,
                userMessageId: MessageId.make("side-chat-earlier-message"),
                activeAttemptId: RunAttemptId.make("side-chat-earlier-attempt"),
                ...(input.sideChat.switchedProvider
                  ? { providerThreadId: oldProviderThreadId }
                  : {}),
                status:
                  input.sideChat.contextRun === "delivered"
                    ? "completed"
                    : input.sideChat.contextRun,
                completedAt: now,
              },
              run,
            ],
      contextTransfers:
        input.sideChat.nativeForkFrom === undefined
          ? []
          : [
              {
                id: ContextTransferId.make("side-chat-fork"),
                type: "fork",
                sourceThreadId: parentThreadId,
                targetThreadId: threadId,
                sourcePoint: { threadId: parentThreadId, runId: parentRunId },
                basePoint: null,
                sourceProviderInstanceId: newInstanceId,
                targetProviderInstanceId: newInstanceId,
                targetRunId: runId,
                status: "pending",
                resolution: null,
                createdBy: "user",
                error: null,
                createdAt: now,
                updatedAt: now,
                consumedAt: null,
              },
            ],
      contextHandoffs: [
        {
          id: ContextHandoffId.make("side-chat-context"),
          transferId: ContextTransferId.make("side-chat-fork"),
          threadId,
          targetRunId: input.sideChat.contextRun === "current" ? runId : earlierRunId,
          fromProviderThreadIds: [],
          toProviderThreadId: input.sideChat.switchedProvider
            ? oldProviderThreadId
            : providerThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: "SIDE_CHAT_CONTEXT",
          createdByProviderInstanceId: null,
          createdAt: now,
          updatedAt: now,
          ...(input.sideChat.contextRun === "delivered"
            ? {
                delivery: {
                  nativeThreadId: "side-chat-native",
                  status: "inline" as const,
                  itemIds: [],
                },
              }
            : {}),
        },
      ],
    };
  }
  if (input.sideChat?.unsentResume) {
    const originalMessageId = MessageId.make("original-unsent-message");
    projection = {
      ...projection,
      runs: [
        {
          ...run,
          id: RunId.make("stopped-run"),
          manualContinuationOfRunId: undefined,
          userMessageId: originalMessageId,
          status: "interrupted",
          ordinal: 1,
        },
        ...projection.runs,
      ],
      messages: [
        { ...message, id: originalMessageId, text: "Original request" },
        ...projection.messages,
      ],
    };
  }
  if (input.sideChat?.repeatedResume) {
    const retry = RunId.make("stopped-resume");
    projection = {
      ...projection,
      runs: projection.runs
        .map((r) => (r.id === runId ? { ...r, manualContinuationOfRunId: retry } : r))
        .concat({
          ...run,
          id: retry,
          manualContinuationOfRunId: RunId.make("stopped-run"),
          status: "interrupted",
        }),
    };
  }
  if (input.sideChat?.acceptedResume) {
    const acceptedId = RunAttemptId.make("accepted-original");
    projection = {
      ...projection,
      attempts: [
        ...projection.attempts,
        {
          ...projection.attempts[0]!,
          id: acceptedId,
          runId: RunId.make("stopped-run"),
          providerThreadId: oldProviderThreadId,
          status: "interrupted",
        },
        ...(input.sideChat.restartedResume
          ? [
              {
                ...projection.attempts[0]!,
                id: RunAttemptId.make("unaccepted-replacement"),
                runId: RunId.make("stopped-run"),
                attemptOrdinal: 2,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
              },
            ]
          : []),
      ],
      providerTurns: [
        ...projection.providerTurns,
        {
          id: ProviderTurnId.make("accepted-original-turn"),
          runAttemptId: acceptedId,
          providerThreadId: oldProviderThreadId,
          nodeId: rootNodeId,
          ordinal: 1,
          nativeTurnRef: null,
          status: "interrupted",
          startedAt: now,
          completedAt: now,
        },
      ],
    };
  }
  if ("historyReadFailureAfterFallback" in input || "resumeFailure" in input) {
    const nativeThreadRef = {
      driver: providerThread.driver,
      nativeId: "native-resume-thread",
      strength: "strong" as const,
    };
    projection = {
      ...projection,
      providerThreads: projection.providerThreads.map((candidate) =>
        candidate.id === providerThreadId ? { ...candidate, nativeThreadRef } : candidate,
      ),
    };
  }
  const previousTurnId = ProviderTurnId.make("previous-provider-turn");
  if (input.previousTurn !== undefined) {
    const previousRunId = RunId.make("previous-failed-run");
    const previousAttemptId = RunAttemptId.make("previous-failed-attempt");
    const steeredAttemptId = RunAttemptId.make("previous-steered-attempt");
    const previousProviderThreadId = input.previousTurn.differentThread
      ? oldProviderThreadId
      : providerThreadId;
    projection = {
      ...projection,
      attempts: [
        {
          id: previousAttemptId,
          runId: previousRunId,
          attemptOrdinal: 1,
          rootNodeId: NodeId.make("previous-root"),
          providerInstanceId: newInstanceId,
          providerThreadId: previousProviderThreadId,
          providerTurnId: null,
          reason: "initial",
          status: input.previousTurn.supersededTurn === true ? "superseded" : "interrupted",
          startedAt: now,
          completedAt: now,
        },
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: steeredAttemptId,
                runId: previousRunId,
                attemptOrdinal: 2,
                rootNodeId: NodeId.make("previous-steered-root"),
                providerInstanceId: newInstanceId,
                providerThreadId: previousProviderThreadId,
                providerTurnId: null,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
                startedAt: null,
                completedAt: now,
              },
            ]
          : []),
        ...projection.attempts,
      ],
      runs: [
        {
          ...run,
          id: previousRunId,
          ordinal: 1,
          status: input.previousTurn.runStatus,
          rootNodeId:
            input.previousTurn.supersededTurn === true
              ? NodeId.make("previous-steered-root")
              : NodeId.make("previous-root"),
          activeAttemptId:
            input.previousTurn.supersededTurn === true ? steeredAttemptId : previousAttemptId,
          providerThreadId: previousProviderThreadId,
          completedAt: now,
        },
        run,
      ],
      providerThreads: [
        {
          ...providerThread,
          nativeThreadRef: {
            driver: providerThread.driver,
            nativeId: "existing-native-conversation",
            strength: "strong",
          },
        },
      ],
      providerTurns: [
        // The steered attempt reached the provider once; only the earlier attempt's
        // turn is still running when the run was interrupted.
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: ProviderTurnId.make("previous-steered-turn"),
                providerThreadId: previousProviderThreadId,
                nodeId: NodeId.make("previous-steered-root"),
                runAttemptId: steeredAttemptId,
                ordinal: 0,
                nativeTurnRef: null,
                status: "interrupted" as const,
                startedAt: now,
                completedAt: now,
              },
            ]
          : []),
        {
          id: previousTurnId,
          providerThreadId: previousProviderThreadId,
          nodeId: NodeId.make("previous-root"),
          runAttemptId: previousAttemptId,
          ordinal: 1,
          nativeTurnRef: null,
          status: input.previousTurn.turnStatus,
          startedAt: now,
          completedAt: input.previousTurn.turnStatus === "running" ? null : now,
        },
      ],
    };
  }
  let providerBusy =
    (input.previousTurn?.runStatus === "failed" ||
      input.previousTurn?.runStatus === "interrupted") &&
    input.previousTurn.turnStatus === "running" &&
    !input.previousTurn.differentThread &&
    input.previousTurn.liveSession !== false;
  const interruptTurn = vi.fn((request: ProviderAdapter.ProviderAdapterInterruptInput) =>
    Effect.gen(function* () {
      expect(request.providerTurnId).toBe(previousTurnId);
      expect(request.providerThread.id).toBe(providerThreadId);
      if (input.previousTurn?.interruptFailure) {
        return yield* new ProviderAdapter.ProviderAdapterInterruptError({
          driver: providerThread.driver,
          providerThreadId,
          providerTurnId: request.providerTurnId,
          cause: "provider interrupt failed",
        });
      }
      providerBusy = false;
      if (input.previousTurn?.interruptCurrentRun) interruptRun();
    }),
  );
  const events: Array<OrchestrationV2DomainEvent> = [];
  const interruptRun = () => {
    projection = {
      ...projection,
      runs: projection.runs.map((candidate) =>
        candidate.id === runId
          ? { ...candidate, status: "interrupted", completedAt: now }
          : candidate,
      ),
    };
  };
  const ensureThread = vi.fn(() =>
    Effect.sync(() => {
      if (input.interruptRunBeforeOpenFailure === true) interruptRun();
    }).pipe(
      Effect.andThen(
        Effect.fail(
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: input.ensureThreadFailure,
          }),
        ),
      ),
    ),
  );
  const fallbackEnsureThread = vi.fn(() => Effect.succeed(providerThread));
  const providerSession = {
    id: providerSessionId,
    driver: providerThread.driver,
    providerInstanceId: newInstanceId,
    status: "ready",
    cwd: "/tmp/native-account-command",
    model: null,
    capabilities: {
      ...CodexProviderCapabilities,
      threads: {
        ...CodexProviderCapabilities.threads,
        canForkWhileSourceRunning:
          input.canForkWhileSourceRunning ??
          CodexProviderCapabilities.threads.canForkWhileSourceRunning,
      },
      turns: {
        ...CodexProviderCapabilities.turns,
        exposesNativeTurnId:
          input.exposesNativeTurnId ?? CodexProviderCapabilities.turns.exposesNativeTurnId,
        ...(input.nativeGoals === undefined ? {} : { supportsNativeGoals: input.nativeGoals }),
      },
    },
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };
  const resumeFallbackSession = {
    driver: providerThread.driver,
    providerSession,
    resumeThread: () =>
      Effect.fail(
        input.resumeFailure ??
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: "native thread is gone",
          }),
      ),
    ensureThread: fallbackEnsureThread,
  };
  const startTurn = vi.fn((_turn: ProviderAdapter.ProviderAdapterTurnInput) => Effect.void);
  const sideChatThread = {
    ...providerThread,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-native",
      strength: "strong" as const,
    },
  };
  const forkThread = vi.fn<ProviderAdapter.ProviderAdapterSessionRuntime["forkThread"]>(() =>
    Effect.succeed(sideChatThread),
  );
  const sideChatSession = {
    driver: providerThread.driver,
    providerSession,
    ensureThread: () => Effect.succeed(sideChatThread),
    resumeThread: () => Effect.succeed(sideChatThread),
    forkThread,
    startTurn,
    resumeTurn: input.nativeResumeUnsupported
      ? undefined
      : (input: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
          startTurn(ProviderAdapter.resumeTurnInput(input)),
  };
  const open = vi.fn(() =>
    input.sideChat !== undefined || input.invalidTeamRoster || input.deliveryDiscovery
      ? Effect.succeed(sideChatSession as never)
      : input.interruptOpen === true
        ? Effect.interrupt
        : "historyReadFailureAfterFallback" in input || "resumeFailure" in input
          ? Effect.succeed(resumeFallbackSession as never)
          : "ensureThreadFailure" in input
            ? Effect.succeed({ driver: providerThread.driver, ensureThread } as never)
            : "openFailure" in input
              ? Effect.sync(() => {
                  if (input.interruptRunBeforeOpenFailure === true) interruptRun();
                }).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new ProviderSessionManager.ProviderSessionOpenError({
                        instanceId: newInstanceId,
                        providerSessionId,
                        cause: input.openFailure,
                      }),
                    ),
                  ),
                )
              : input.failReadsAfterRunning === true || input.previousTurn !== undefined
                ? Effect.succeed({
                    driver: providerThread.driver,
                    providerSession,
                    ensureThread: () => Effect.succeed(providerThread),
                    resumeThread: () => Effect.succeed(projection.providerThreads[0]),
                  } as never)
                : Effect.die("A local command must not open a native session."),
  );
  const startRootRun = vi.fn<
    (
      input: RunExecutionService.RunExecutionServiceV2StartRootRunInput,
    ) => Effect.Effect<void, RunExecutionService.RunExecutionServiceV2Error>
  >((runInput) =>
    input.sideChat !== undefined || input.invalidTeamRoster || input.deliveryDiscovery
      ? (runInput.resume
          ? runInput.session.resumeTurn!({
              ...runInput,
              messageId: runInput.message.messageId,
            } as never)
          : runInput.session.startTurn(runInput as never)
        ).pipe(Effect.orDie)
      : input.failReadsAfterRunning === true || input.previousTurn !== undefined
        ? Effect.suspend(() =>
            providerBusy ? Effect.die("The previous provider turn is still running.") : Effect.void,
          )
        : Effect.die("A local command must not start a native turn."),
  );
  const failReadIfRunning = Effect.suspend(() =>
    input.failReadsAfterRunning === true &&
    projection.runs.find((candidate) => candidate.id === runId)?.status === "running"
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({ threadId, cause: "database unavailable" }),
        )
      : Effect.void,
  );
  const tryHandlePromptCommand = vi.fn(() =>
    input.logoutFailure === undefined
      ? Effect.succeed(true)
      : Effect.fail(
          new ProviderSetupError({
            instanceId: oldInstanceId,
            operation: "logout",
            detail: input.logoutFailure,
          }),
        ),
  );
  const writeIfRunCurrent = vi.fn<EventSink.EventSinkV2["Service"]["writeIfRunCurrent"]>(
    ({ events: incoming, activeAttemptId, expectedStatus }) =>
      "writeFailure" in input
        ? Effect.fail(
            new EventSink.EventSinkWriteError({
              eventCount: incoming.length,
              cause: input.writeFailure,
            }),
          )
        : Effect.sync(() => {
            const current = projection.runs.find((candidate) => candidate.id === runId);
            const committed =
              current !== undefined &&
              current.activeAttemptId === activeAttemptId &&
              current.status === expectedStatus;
            if (committed) {
              for (const event of incoming) {
                expect(isDomainEvent(event)).toBe(true);
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
            }
            return { committed, storedEvents: [] };
          }),
  );
  const resolveRuntimePolicy = vi.fn(
    ({ thread }: Parameters<RuntimePolicy.RuntimePolicyV2Shape["resolve"]>[0]) =>
      Effect.succeed({
        cwd: thread.worktreePath ?? "/tmp/native-account-command",
        runtimeMode: thread.runtimeMode,
      } as never),
  );
  const updateWorktreeSubmodules = vi.fn<
    GitWorkflow.GitWorkflowService["Service"]["updateWorktreeSubmodules"]
  >(() => Effect.void);
  const createWorktree = vi.fn<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>(() =>
    Effect.succeed({} as never),
  );
  const getThreadRecords = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>((id) =>
    Effect.succeed(id === parentThreadId ? parentRecords : projection),
  );
  const prepareProviderHandoff = vi.fn<
    ContextHandoffService.ContextHandoffServiceV2["Service"]["prepareProviderHandoff"]
  >((handoff) =>
    input.sideChat?.nativeForkFrom === undefined
      ? Effect.die("history read must fail first")
      : Effect.succeed({
          ...handoff,
          id: ContextHandoffId.make("side-chat-fork-context"),
          createdByProviderInstanceId: handoff.toProviderInstanceId,
          status: "ready",
          summaryMessageId: null,
          summaryText: "PARENT_HISTORY",
          updatedAt: handoff.createdAt,
        }),
  );
  const getTurnStartContext = vi.fn(() =>
    Effect.succeed({
      ...projection,
      routableSubagents: (projection.subagents ?? [])
        .filter(
          (subagent) => subagent.origin === "provider_native" && subagent.status === "completed",
        )
        .map(({ childThreadId, providerThreadId }) => ({
          childThreadId,
          providerThreadId,
        })),
      omittedCompletedRuns: false,
      hasConversation: projection.messages.some(
        (m) =>
          m.role === "user" &&
          (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
      ),
    }),
  );
  const getInheritedBackgroundTurnItems = vi.fn<
    ProjectionStore.ProjectionStoreV2Shape["getInheritedBackgroundTurnItems"]
  >((params) =>
    input.recoveryReadFailure !== undefined
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({
            threadId,
            cause: input.recoveryReadFailure,
          }),
        )
      : Effect.as(
          failReadIfRunning,
          RunExecutionService.selectInheritedBackgroundTurnItems({
            threadId: params.threadId,
            currentProviderThreadId: params.currentProviderThreadId,
            currentRunOrdinal: params.currentRunOrdinal,
            runs: projection.runs,
            turnItems: projection.turnItems,
          }),
        ),
  );
  const getThread = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThread"]>(() =>
    Effect.as(failReadIfRunning, projection.thread),
  );
  const getRun = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getRun"]>((_threadId, id) =>
    Effect.as(
      failReadIfRunning,
      projection.runs.find((candidate) => candidate.id === id),
    ),
  );
  const releaseUnlessBusy = vi.fn(() => Effect.succeed(input.refreshedTeam !== "busy"));
  const prepareTeam = vi.fn(() => Effect.succeed(true));
  const discover = vi.fn<DeliveryService.DeliveryService["Service"]["discover"]>(
    (request, caller) =>
      Effect.sync(() => {
        if (input.cancelDuringDiscovery) interruptRun();
        return {
          ...emptyDiscovery(request, caller, "fixture-config", "2026-11-16T00:00:00Z", "fixture"),
          diagnostics: ["unreachable" as const],
        };
      }),
  );
  const recreatedBeforeDispatch = { pending: input.recreatedBeforeDispatch === true };
  const markSetupPending = vi.fn(() => Effect.void);
  const setupDone = vi.fn<ThreadWorktreeRestore["Service"]["setupDone"]>(() => Effect.void);
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        input.deliveryDiscovery
          ? Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
            })
          : Layer.empty,
        Layer.mock(DeliveryService.DeliveryService)({
          discover,
          prepareThread: prepareTeam,
          threadState: () =>
            Effect.succeed({
              binding:
                input.refreshedTeam === undefined ? null : ({ configuration: "team@2" } as never),
              pending: null,
            }),
        }),
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
          prepareProviderHandoff,
        }),
        Layer.mock(EventSink.EventSinkV2)({
          writeIfRunCurrent,
          write: ({ events: incoming }) =>
            Effect.sync(() => {
              for (const event of incoming) {
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
              return [];
            }),
        }),
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: input.runSetup ?? (() => Effect.succeed({ status: "no-script" })),
        }),
        Layer.mock(ThreadWorktreeRestore)({
          markSetupPending,
          setupDone,
          runSetupOnce: (_worktreePath, setup) => setup,
          pendingSetup: () =>
            Effect.sync(() => {
              if (!recreatedBeforeDispatch.pending || input.worktreePath === undefined) return;
              recreatedBeforeDispatch.pending = false;
              return {
                project: {
                  workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
                } as never,
                worktreePath: input.worktreePath,
              };
            }),
        }),
        layerWorktreeLocation(input.worktreesDir),
        layerNoTaskFolders,
        BackgroundCompactionService.layer,
        input.fileSystem === undefined
          ? FileSystem.layerNoop({ exists: () => Effect.succeed(true) })
          : Layer.succeed(FileSystem.FileSystem, input.fileSystem),
        input.gitWorkflow === undefined
          ? Layer.mock(GitWorkflow.GitWorkflowService)({
              pruneWorktrees: () => Effect.void,
              repositoryRoot: (cwd) => Effect.succeed(cwd),
              listLocalBranchNames: () => Effect.succeed(["feature/restore"]),
              createWorktree,
              updateWorktreeSubmodules,
            })
          : Layer.succeed(GitWorkflow.GitWorkflowService, input.gitWorkflow),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
              trackedFolders: [],
            } as never),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
              trackedFolders: [],
            } as never),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getForkSourceRunIds: () => Effect.succeed(parentRecords.runs.map((run) => run.id)),
          getProviderWakeUpIds: () => Effect.succeed(new Set<MessageId>()),
          getThreadRecords,
          getTurnStartContext,
          getTurnItem: () => Effect.succeed(null),
          getInheritedBackgroundTurnItems,
          getThread,
          getRun,
          getTurnStartHistory: () =>
            input.sideChat !== undefined ||
            input.invalidTeamRoster ||
            input.previousTurn !== undefined
              ? Effect.succeed([])
              : Effect.fail(
                  new ProjectionStore.ProjectionStoreReadError({
                    threadId,
                    cause: input.historyReadFailureAfterFallback,
                  }),
                ),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open,
          releaseUnlessBusy,
          isLive: () =>
            Effect.succeed(input.refreshedTeam !== undefined && input.refreshedTeam !== "idle"),
          otherWorkingThreads: () =>
            Effect.succeed(
              input.refreshedTeam === "shared" ? [ThreadId.make("another-working-thread")] : [],
            ),
          get: () =>
            Effect.succeed(
              input.previousTurn?.liveSession === false
                ? Option.none()
                : Option.some({
                    driver: providerThread.driver,
                    providerSessionId,
                    interruptTurn,
                  } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
            ),
        }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({ tryHandlePromptCommand }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({
          startRootRun,
          forkBaseline: () => Effect.succeed(Effect.void),
        }),
        Layer.succeed(NativeTeamChat.NativeTeamChat, {
          prepareTurn: (request) =>
            input.invalidTeamRoster
              ? NativeTeamChat.make.pipe(
                  Effect.flatMap((service) => service.prepareTurn(request)),
                  Effect.provide(
                    Layer.mergeAll(
                      Layer.mock(DeliveryService.DeliveryService)({
                        threadState: () =>
                          Effect.succeed({
                            binding: null,
                            pending: null,
                            lineup: { participants: [] },
                          }),
                      }),
                      Layer.mock(ProjectionStore.ProjectionStoreV2)({ getThreadRecords }),
                      Layer.mock(EventSink.EventSinkV2)({ writeIfRunCurrent }),
                      Layer.mock(ProjectStore.ProjectStoreV2)({}),
                      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
                      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
                      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
                      Layer.mock(ServerConfig.ServerConfig)({
                        attachmentsDir: "/tmp/attachments",
                      } as ServerConfig.ServerConfig["Service"]),
                      IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
                    ),
                  ),
                )
              : input.teamPreparationFailure === undefined
                ? Effect.succeed({ ready: true, context: "" })
                : Effect.fail(
                    new NativeTeamChat.NativeTeamChatError({
                      runId,
                      reason: input.teamPreparationReason ?? "roster",
                      detail: input.teamPreparationFailure,
                    }),
                  ),
        }),
        Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
          runStarted: () => Effect.void,
          turnCompleted: () => Effect.void,
          runSettled: (report) => Effect.sync(() => void settledRuns.push(report.status)),
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: resolveRuntimePolicy,
        }),
      ),
    ),
  );
  return {
    layer,
    interruptRun,
    settledRuns,
    releaseUnlessBusy,
    prepareTeam,
    discover,
    getThreadRecords,
    getTurnStartContext,
    getInheritedBackgroundTurnItems,
    getThread,
    getRun,
    setProjection: (next: OrchestrationV2ThreadProjection) => {
      projection = next;
    },
    resolveRuntimePolicy,
    createWorktree,
    updateWorktreeSubmodules,
    markSetupPending,
    setupDone,
    open,
    fallbackEnsureThread,
    writeIfRunCurrent,
    startRootRun,
    startTurn,
    forkThread,
    prepareProviderHandoff,
    interruptTurn,
    tryHandlePromptCommand,
    events,
    oldInstanceId,
    newInstanceId,
    attemptId,
    projection: () => projection,
    start: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({ threadId, runId });
    }).pipe(Effect.provide(layer)),
    startWithRetry: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
        threadId,
        runId,
        willRetry: true,
      });
    }).pipe(Effect.provide(layer)),
  };
}

function layerStartEffectWorker(
  harness: ReturnType<typeof makeLocalCommandHarness>,
  control: Partial<ProviderTurnControlService.ProviderTurnControlServiceV2["Service"]> = {},
  maxAttempts = 2,
) {
  const executor = EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        Layer.mock(SendFailureNotice.SendFailureNotice)({ notify: () => Effect.void }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
        Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)(control),
        Layer.mock(RunFinalizationService.RunFinalizationService)({}),
        Layer.mock(CheckpointRollbackService.CheckpointRollbackServiceV2)({}),
        Layer.mock(RuntimeRequestService.RuntimeRequestServiceV2)({}),
        Layer.mock(ThreadTitleRegenerationService.ThreadTitleRegenerationService)({}),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
        ServerSettings.layerTest(),
      ),
    ),
  );
  return EffectWorker.layerWithOptions({ maxAttempts }).pipe(
    Layer.provideMerge(
      Layer.merge(executor, EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    ),
  );
}

const enqueueStart = (
  projection: OrchestrationV2ThreadProjection,
  request?: EffectOutbox.OrchestrationEffectRequestV2,
) =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const run = projection.runs.at(-1)!;
    yield* outbox.enqueue([
      {
        id: "effect:failed-start",
        commandId: CommandId.make("command:failed-start"),
        threadId: run.threadId,
        request: request ?? { type: "provider-turn.start", runId: run.id },
      },
    ]);
    return { storedEffect: outbox.get("effect:failed-start").pipe(Effect.map(Option.getOrThrow)) };
  });

effectIt.effect.each(["ordinary", "reused", "resumed", "delegated", "cancelled"] as const)(
  "adds current delivery diagnostics to the provider's %s turn without requiring a team",
  (kind) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: kind === "resumed" ? "" : "Explain the parser",
        deliveryDiscovery: true,
        cancelDuringDiscovery: kind === "cancelled",
        previousNativeSession: kind !== "ordinary",
        manualContinuation: kind === "resumed",
      });
      if (kind === "delegated") {
        const projection = harness.projection();
        harness.setProjection({
          ...projection,
          thread: {
            ...projection.thread,
            lineage: {
              parentThreadId: ThreadId.make("parent"),
              rootThreadId: ThreadId.make("parent"),
              relationshipToParent: "subagent",
            },
          },
        });
      }
      yield* harness.start;
      if (kind === "cancelled") {
        expect(harness.startTurn).not.toHaveBeenCalled();
        return;
      }
      expect(harness.startTurn).toHaveBeenCalled();
      expect(harness.startTurn.mock.calls[0]?.[0].message.text).toContain(
        "t3_delivery_observation",
      );
      expect(harness.startTurn.mock.calls[0]?.[0].message.text).toContain(
        '"diagnostics":["unreachable"]',
      );
      expect(harness.discover).toHaveBeenCalledWith(
        { folder: "/tmp/native-account-command" },
        expect.objectContaining({
          environmentId: "local",
          threadId: harness.projection().thread.id,
          driver: "codex",
        }),
      );
      expect(harness.prepareTeam).not.toHaveBeenCalled();
    }),
);

effectIt.effect.each(["idle", "busy", "background", "shared"] as const)(
  "reloads an updated team setup only when its provider is %s",
  (state) =>
    Effect.gen(function* () {
      using _loaded = vi.spyOn(DeliveryThreadSession, "readDeliveryThreadSession").mockReturnValue({
        configuration: "team@1",
      } as DeliveryThreadSession.DeliveryThreadSession);
      const harness = makeLocalCommandHarness({
        text: "Continue the work",
        previousNativeSession: true,
        openFailure: "Stop after requesting the refreshed native session",
        refreshedTeam: state,
      });
      const before = harness.projection();
      harness.setProjection({
        ...before,
        providerThreads: before.providerThreads.map((thread) => ({
          ...thread,
          driver: ProviderDriverKind.make("claudeAgent"),
          nativeThreadRef: {
            driver: thread.driver,
            nativeId: "preserved-native-history",
            strength: "strong" as const,
          },
          ...(state === "background"
            ? { pendingBackgroundTasks: [{ taskId: "active-command", kind: "command" as const }] }
            : {}),
        })),
      });
      yield* harness.start;
      if (state === "background" || state === "shared") {
        expect(harness.releaseUnlessBusy).not.toHaveBeenCalled();
      } else {
        expect(harness.releaseUnlessBusy).toHaveBeenCalledWith(
          expect.objectContaining({ ownProviderThreadIds: [], throughRunOrdinal: 2 }),
        );
      }
      if (state !== "idle") {
        expect(harness.open).not.toHaveBeenCalled();
      } else {
        expect(harness.open).toHaveBeenCalledWith(
          expect.objectContaining({
            threadId: harness.projection().thread.id,
            initialNativeThreadId: "preserved-native-history",
          }),
        );
      }
    }),
);

effectIt.effect.each([
  ["codex", "missing"],
  ["codex", "stale"],
  ["opencode", "missing"],
  ["opencode", "stale"],
] as const)(
  "prepares a %s team's %s setup while reusing a shared provider session",
  ([driver, state]) =>
    Effect.gen(function* () {
      using _loaded = vi
        .spyOn(DeliveryThreadSession, "readDeliveryThreadSession")
        .mockReturnValue(
          state === "missing"
            ? undefined
            : ({ configuration: "team@1" } as DeliveryThreadSession.DeliveryThreadSession),
        );
      const harness = makeLocalCommandHarness({
        text: "Continue with the team",
        refreshedTeam: "shared",
        openFailure: "Stop after requesting the shared native session",
      });
      const before = harness.projection();
      harness.setProjection({
        ...before,
        providerThreads: before.providerThreads.map((thread) => ({
          ...thread,
          driver: ProviderDriverKind.make(driver),
        })),
      });
      yield* harness.start;
      expect(harness.prepareTeam).toHaveBeenCalledWith(harness.projection().thread.id, {
        driver,
        cwd: "/tmp/native-account-command",
      });
      expect(harness.releaseUnlessBusy).not.toHaveBeenCalled();
      expect(harness.open).toHaveBeenCalled();
    }),
);

effectIt.effect("starts the lead exactly once with a real roster fallback", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", invalidTeamRoster: true });
    yield* harness.startWithRetry;
    yield* harness.startWithRetry;
    expect(harness.startRootRun).toHaveBeenCalledOnce();
    expect(harness.startTurn).toHaveBeenCalledOnce();
    expect(harness.startTurn.mock.calls[0]?.[0].message.text).toContain(
      "team discussion could not run",
    );
    expect(harness.startTurn.mock.calls[0]?.[0].message.text).toContain("unique seats");
    expect(
      harness.projection().turnItems.filter((item) => item.type === "system_notice"),
    ).toHaveLength(1);
  }),
);

effectIt.effect.each([1, 2, 3, 4])(
  "does not notify when starting succeeds after %s retries",
  (retries) => {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      senderThreadId: ThreadId.make("sending-orchestrator"),
      missingProviderSession: true,
      previousTurn: { runStatus: "completed", turnStatus: "completed" },
    });
    return Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { storedEffect } = yield* enqueueStart(harness.projection());
      for (let retry = 0; retry < retries; retry++) {
        yield* worker.drain();
        expect(harness.projection().runs.at(-1)?.status).toBe("starting");
        yield* TestClock.adjust("30 seconds");
      }
      const projection = harness.projection();
      harness.setProjection({
        ...projection,
        providerThreads: projection.providerThreads.map((thread) => ({
          ...thread,
          providerSessionId: ProviderSessionId.make("new-provider-session"),
        })),
      });
      yield* worker.drain();
      expect(yield* storedEffect).toMatchObject({ status: "succeeded", attemptCount: retries + 1 });
      expect(harness.projection().runs.at(-1)?.status).toBe("running");
      expect(
        harness.writeIfRunCurrent.mock.calls.flatMap(([input]) => input.effects ?? []),
      ).toEqual([]);
    }).pipe(Effect.provide(layerStartEffectWorker(harness, {}, 5)));
  },
);

effectIt.effect.each(["user", "self", "delegated", "started", "child"] as const)(
  "does not enqueue a failure notice for %s",
  (kind) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        teamPreparationFailure: "Roster unavailable",
      });
      const projection = harness.projection();
      const senderThreadId =
        kind === "self" ? projection.thread.id : ThreadId.make("sending-orchestrator");
      harness.setProjection({
        ...projection,
        thread:
          kind === "child"
            ? {
                ...projection.thread,
                lineage: {
                  ...projection.thread.lineage,
                  parentThreadId: senderThreadId,
                  relationshipToParent: "subagent",
                },
              }
            : projection.thread,
        messages: projection.messages.map((message) => ({
          ...message,
          ...(kind === "user" ? {} : { senderThreadId }),
        })),
        runs: projection.runs.map((run) => ({
          ...run,
          ...(kind === "delegated" ? { delegatedTaskId: NodeId.make("delegated-task") } : {}),
          ...(kind === "started" ? { startedAt: projection.updatedAt } : {}),
        })),
      });
      yield* harness.start;
      expect(
        harness.writeIfRunCurrent.mock.calls.flatMap(([input]) => input.effects ?? []),
      ).toEqual([]);
    }),
);

effectIt.effect.each(["roster", "state", "dispatch"] as const)(
  "settles %s team preparation with the appropriate queue failure class",
  (reason) =>
    Effect.gen(function* () {
      const message = "The conversation and its participants use different team revisions.";
      const harness = makeLocalCommandHarness({
        text: "Continue",
        senderThreadId: ThreadId.make("sending-orchestrator"),
        teamPreparationFailure: message,
        teamPreparationReason: reason,
      });

      if (reason === "dispatch") {
        yield* Effect.flip(harness.startWithRetry);
        expect(harness.projection().runs.at(-1)?.status).toBe("starting");
        expect(harness.settledRuns).toEqual([]);
        yield* harness.start;
      } else {
        yield* harness.startWithRetry;
      }
      const projection = harness.projection();
      expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
      expect(projection.attempts[0]).toMatchObject({ status: "failed", startedAt: null });
      expect(projection.nodes[0]).toMatchObject({ status: "failed", startedAt: null });
      expect(projection.turnItems).toMatchObject([
        {
          type: "error",
          status: "failed",
          failure: {
            message,
            class: reason === "dispatch" ? "provider_error" : "validation_error",
          },
        },
      ]);
      expect(harness.writeIfRunCurrent).toHaveBeenLastCalledWith(
        expect.objectContaining({
          effects: [
            {
              id: `effect:send-failure-notice:${projection.runs.at(-1)!.id}`,
              commandId: expect.any(String),
              threadId: projection.thread.id,
              request: { type: "send-failure-notice", runId: projection.runs.at(-1)!.id },
            },
          ],
        }),
      );
      expect(harness.settledRuns).toEqual(["failed"]);
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
    }),
);

effectIt.effect.each(["not_loaded"] as const)(
  "signs out the existing native provider before opening the newly selected provider with status %s",
  (providerThreadStatus) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "/logout",
        senderThreadId: ThreadId.make("sending-orchestrator"),
        previousNativeSession: true,
      });
      const initial = harness.projection();
      harness.setProjection({
        ...initial,
        providerThreads: initial.providerThreads.map((thread) =>
          thread.id === "new-provider-thread"
            ? { ...thread, status: providerThreadStatus }
            : thread,
        ),
      });

      yield* harness.start;
      yield* harness.start;

      expect(harness.tryHandlePromptCommand).toHaveBeenCalledExactlyOnceWith({
        instanceId: harness.oldInstanceId,
        text: "/logout",
        hasAttachments: false,
        sentByPerson: true,
      });
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      const projection = harness.projection();
      expect(projection.runs.at(-1)?.status).toBe("completed");
      expect(projection.attempts[0]?.status).toBe("completed");
      expect(projection.nodes[0]?.status).toBe("completed");
      expect(projection.turnItems).toMatchObject([
        {
          type: "command_execution",
          title: "Provider signed out",
          output: "Provider signed out",
          status: "completed",
        },
      ]);
      expect(projection.providerTurns).toEqual([]);
      expect(projection.checkpoints).toEqual([]);
      expect(
        harness.writeIfRunCurrent.mock.calls.flatMap(([input]) => input.effects ?? []),
      ).toEqual([]);
      expect(
        projection.providerThreads.find((thread) => thread.id === "new-provider-thread")?.status,
      ).toBe(providerThreadStatus);
    }),
);

for (const previousMessages of [[], ["/compact", " /COMPACT "]]) {
  effectIt.effect(
    `rejects compaction without conversation context after ${previousMessages.length} prior compactions`,
    () =>
      Effect.gen(function* () {
        const harness = makeLocalCommandHarness({
          text: "/compact",
          senderThreadId: ThreadId.make("sending-orchestrator"),
          previousMessages,
        });

        yield* harness.start;

        expect(harness.open).not.toHaveBeenCalled();
        expect(harness.tryHandlePromptCommand).not.toHaveBeenCalled();
        expect(harness.startRootRun).not.toHaveBeenCalled();
        expect(harness.projection().runs.at(-1)?.status).toBe("failed");
        expect(
          harness.writeIfRunCurrent.mock.calls.flatMap(([input]) => input.effects ?? []),
        ).toEqual([]);
        expect(harness.projection().turnItems).toMatchObject([
          {
            type: "error",
            failure: {
              class: "validation_error",
              message: "Start a conversation before compacting this thread.",
            },
          },
        ]);
      }),
  );
}
