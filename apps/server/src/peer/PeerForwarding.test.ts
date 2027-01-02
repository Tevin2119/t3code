import { DeliveryError } from "@t3tools/contracts/delivery";
import { LINKED_HANDOFF_BUNDLE_MAX_BYTES } from "@t3tools/contracts/linkedDelivery";
import { LINKED_HANDOFF_MCP_MAX_BYTES } from "@t3tools/contracts/linkedDelivery";
import { LinkedHandoffPeerResponses } from "@t3tools/contracts/linkedDelivery";
import { linkedHandoffPeerResult } from "@t3tools/contracts/linkedDelivery";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { LINKED_ACTION_APPLIED } from "@t3tools/contracts/linkedDelivery";
import { type LinkedDeliveryAction } from "@t3tools/contracts/linkedDelivery";
import { mcpClientScopes } from "@t3tools/contracts/auth";
import { OrchestratorMcpClientRequestId } from "@t3tools/contracts/orchestratorMcp";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { type PeerLink } from "@t3tools/contracts/peerLink";
import * as TestClock from "effect/testing/TestClock";
import * as Tool from "effect/ai/Tool";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import * as BoardAgentTools from "../delivery/BoardAgentTools.ts";
import * as ServeUpdates from "../delivery/ServeUpdates.ts";
import * as BoardThreadTasks from "../delivery/BoardThreadTasks.ts";
import * as DeliveryService from "../delivery/DeliveryService.ts";
import { emptyDiscovery } from "../delivery/deliveryDiscovery.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { managedPolicyDeniedMessage } from "@t3tools/contracts/managedPolicy";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpThreadListItem } from "@t3tools/contracts/orchestratorMcp";
import { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { SourceControlCloneRepositoryInput } from "@t3tools/contracts/sourceControl";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as Schema from "effect/Schema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { makeUserSteer, turnItemUpdatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  idleThreadProjection,
  launchedMessage,
  liveThreadShell,
} from "../mcp/McpToolAccess.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ProjectionTimelinePageOptions } from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

it.effect.each(["full-access", "expired", "approval-required", "unknown"] as const)(
  "limits preflight for linked runs with %s provenance",
  (access) => {
    const environmentId = EnvironmentId.make("local");
    const now = DateTime.makeUnsafe(0);
    const sessionId = AuthSessionId.make("incoming-peer");
    const input = {
      folder: "/workspace/repo",
      board: "work",
      team: "development",
      preflight: true,
    };
    const ready = {
      ...emptyDiscovery(input, { environmentId }, "linked", "now", null),
      preflight: "ready" as const,
    };
    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId,
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
      requestNamespace: "fixture",
      client: undefined,
      linkedEnvironments: true,
      thread: {
        threadId: ThreadId.make("linked-run"),
        providerSessionId: "fixture",
        providerInstanceId: ProviderInstanceId.make("codex"),
        linkOrigin: {
          sessionId,
          label: "Mac",
          access: access === "approval-required" ? access : "full-access",
        },
        ...(access === "unknown" ? { deliveryOriginUnknown: true } : {}),
      },
    };
    let checks = 0;
    return Effect.gen(function* () {
      const forwarding = yield* PeerForwarding.PeerForwarding;
      const result = yield* forwarding.readDelivery(scope, input);
      expect(result.preflight).toBe(access === "full-access" ? "ready" : "blocked");
      expect(result.diagnostics).toEqual(access === "full-access" ? [] : ["unauthorized"]);
      for (const extra of [
        { team: undefined },
        { task: "task" },
        { cards: true },
        { route: "release" },
      ]) {
        expect((yield* forwarding.readDelivery(scope, { ...input, ...extra })).diagnostics).toEqual(
          ["unauthorized"],
        );
      }
      const remote = EnvironmentId.make("another-peer");
      expect((yield* forwarding.readDelivery(scope, input, remote)).diagnostics).toEqual([
        "unauthorized",
      ]);
      expect(checks).toBe(access === "full-access" ? 1 : 0);
    }).pipe(
      Effect.provide([
        PeerForwarding.layer.pipe(
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getDescriptor: Effect.succeed(descriptorOf("local", "Local")),
              getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
            }),
          ),
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(PeerLinks.PeerLinks)({}),
              Layer.mock(PeerMcpClient.PeerMcpClient)({}),
              Layer.mock(ThreadManagement.ThreadManagementService)({}),
              Layer.mock(SessionStore.SessionStore)({
                cookieName: "fixture",
                legacyCookieName: undefined,
                listActive: () =>
                  Effect.succeed(
                    access === "expired"
                      ? []
                      : [
                          {
                            sessionId,
                            subject: "mcp-client",
                            method: "bearer-access-token",
                            client: { deviceType: "bot" },
                            scopes: mcpClientScopes("full-access"),
                            issuedAt: now,
                            expiresAt: DateTime.add(now, { hours: 1 }),
                            lastConnectedAt: null,
                            connected: false,
                            current: false,
                          },
                        ],
                  ),
              }),
            ),
          ),
        ),
        Layer.mock(DeliveryService.DeliveryService)({
          readLinked: (request, folder) =>
            Effect.gen(function* () {
              const actual = yield* McpInvocationContext.McpInvocationContext;
              checks++;
              expect(request).toEqual({
                operation: "discover",
                fresh: true,
                preflight: true,
                board: "work",
                team: "development",
              });
              expect(folder).toBe(input.folder);
              expect(actual.thread).toBe(scope.thread);
              expect(actual.client).toMatchObject({ sessionId, linked: true });
              return ready;
            }) as never,
        }),
      ]),
    );
  },
);

it.effect.each([
  "owner",
  "peer",
  "linked-work",
  "unpaired",
  "links-off",
  "linked",
  "offline",
  "unauthorized",
  "environment-mismatch",
  "old",
  "read-only",
  "pre-discover",
  "response-too-large",
  "timeout",
] as const)("linked delivery separates caller scope and reports %s", (mode) => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");
  const callerId = ThreadId.make("ordinary");
  const scope: McpInvocationContext.McpInvocationScope = {
    environmentId: local,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
    requestNamespace: "fixture",
    client:
      mode === "peer"
        ? { sessionId: "fixture", label: "Other", access: "full-access", linked: true }
        : undefined,
    linkedEnvironments: mode !== "links-off",
    thread:
      mode === "peer"
        ? undefined
        : {
            threadId: callerId,
            providerSessionId: "fixture",
            providerInstanceId: ProviderInstanceId.make("pi"),
          },
  };
  const calls: string[] = [];
  let timeoutStarted: Deferred.Deferred<void> | undefined;
  const timed = Effect.fn("test.linkedReadTimeout")(function* <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) {
    if (mode !== "timeout") return yield* effect;
    timeoutStarted = yield* Deferred.make<void>();
    const pending = yield* effect.pipe(Effect.forkChild);
    yield* Deferred.await(timeoutStarted);
    yield* TestClock.adjust("60 seconds");
    return yield* Fiber.join(pending);
  });
  const boards = [
    {
      id: "work",
      title: "Shared",
      icon: null,
      description: "",
      counts: { tasks: 0, waitingOnYou: 0, questions: 0 },
    },
  ];
  const ownerSnapshot = {
    ...emptyDiscovery(
      { folder: ".", preflight: true },
      { environmentId: remote },
      "linked",
      "now",
      null,
    ),
    boards: [{ id: "work", branch: "master" }],
    diagnostics: ["missing-team" as const],
  };
  return Effect.gen(function* () {
    const forwarding = yield* PeerForwarding.PeerForwarding;
    const input = { folder: "/workspace/repo", board: "work" };
    if (mode === "owner" || mode === "peer") {
      const result = yield* forwarding.readDelivery(scope, input);
      expect(result.diagnostics).toEqual([mode === "owner" ? "disabled" : "unauthorized"]);
      expect(calls).toEqual([]);
      return;
    }
    const target = { peerEnvironmentId: remote };
    const result = yield* timed(
      forwarding.readLinkedAsAgent(scope, target, { operation: "boards" }),
    );
    expect(result.diagnostic).toBe(
      mode === "links-off" || mode === "unpaired"
        ? "not-linked"
        : mode === "linked-work"
          ? "unauthorized"
          : mode === "old"
            ? "unsupported"
            : mode === "linked" || mode === "read-only" || mode === "pre-discover"
              ? null
              : mode === "timeout"
                ? "offline"
                : mode,
    );
    expect(JSON.stringify(result)).not.toContain("private-fixture");
    if (mode === "read-only") {
      const actions = [
        { operation: "comment", taskId: "task", text: "hello" },
        { operation: "answer", taskId: "task", replyTo: 1, answer: { option: "first" } },
        { operation: "control", taskId: "task", action: "pause" },
        { operation: "steer", taskId: "task", text: "continue" },
        { operation: "take", taskId: "task", origin: "conversation" },
        { operation: "renew", taskId: "task", holder: "lease" },
        { operation: "release", taskId: "task", holder: "lease" },
      ] satisfies ReadonlyArray<LinkedDeliveryAction>;
      for (const action of actions) {
        expect((yield* forwarding.linkedDelivery(target, action)).diagnostic).toBe("read-only");
      }
      expect(calls).toEqual(["delivery_linked_read"]);
    }
    if (mode === "linked") {
      expect(
        yield* forwarding.readDelivery(
          scope,
          {
            ...input,
            fresh: true,
            preflight: true,
            team: "development",
            task: "task",
            route: "release",
            cards: true,
          },
          remote,
        ),
      ).toEqual(ownerSnapshot);
      const legacy = yield* forwarding.readDelivery(scope, input, remote);
      expect(legacy).toEqual(ownerSnapshot);
      expect(calls).toHaveLength(3);
      yield* forwarding.readDelivery(scope, input, remote);
      expect(calls).toHaveLength(3);
      expect((yield* forwarding.listLinkedBoards({})).links).toMatchObject([
        { environmentId: remote, label: "Remote", data: { boards } },
      ]);
      expect(calls).toHaveLength(3);
      yield* forwarding.linkedDelivery({ ...target, fresh: true }, { operation: "boards" });
      expect(calls).toHaveLength(4);
      yield* TestClock.adjust("5 seconds");
      yield* forwarding.linkedDelivery(target, { operation: "boards" });
      expect(calls).toHaveLength(5);
      const enhanced = {
        ...input,
        fresh: true,
        preflight: true,
        team: "development",
        task: "task",
        route: "release",
        cards: true,
      };
      expect(yield* forwarding.readDelivery(scope, enhanced, remote)).toEqual(ownerSnapshot);
      const before = calls.length;
      yield* forwarding.readDelivery(scope, enhanced, remote);
      expect(calls).toHaveLength(before + 1);
      const beforePreflight = calls.length;
      yield* forwarding.readDelivery(scope, { ...enhanced, fresh: false }, remote);
      yield* forwarding.readDelivery(scope, { ...enhanced, fresh: false }, remote);
      expect(calls).toHaveLength(beforePreflight + 2);
    }
    const observed = yield* timed(forwarding.readDelivery(scope, input, remote));
    const expected =
      mode === "linked" || mode === "read-only"
        ? ["missing-team"]
        : mode === "pre-discover"
          ? []
          : mode === "old"
            ? ["unsupported-server"]
            : mode === "unpaired" || mode === "links-off"
              ? ["remote-unpaired"]
              : mode === "linked-work"
                ? ["unauthorized"]
                : mode === "offline" || mode === "timeout"
                  ? ["unreachable"]
                  : [mode];
    expect(observed.diagnostics).toEqual(expected);
    if (mode === "old" || mode === "pre-discover") {
      expect(
        (yield* forwarding.readDelivery(scope, { ...input, preflight: true }, remote)).diagnostics,
      ).toEqual(["unsupported-server"]);
      if (mode === "pre-discover") expect(observed.boards).toEqual([{ id: "work", branch: null }]);
    }
  }).pipe(
    Effect.provide([
      PeerForwarding.layer.pipe(
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getDescriptor: Effect.succeed(descriptorOf("local", "Local")),
            getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.mock(PeerLinks.PeerLinks)({
              disabled: undefined,
              get: () =>
                Effect.gen(function* () {
                  if (mode === "unpaired") return Option.none();
                  const now = yield* DateTime.now;
                  return Option.some({
                    environmentId: remote,
                    label: "Remote",
                    urls: ["http://test.invalid"],
                    access: mode === "read-only" ? "read-only" : "full-access",
                    linkedAt: DateTime.makeUnsafe(0),
                    expiresAt: DateTime.add(now, { hours: 1 }),
                    lastReachedAt: null,
                    lastError: null,
                  } satisfies PeerLink);
                }),
              listStored: Effect.succeed([
                {
                  environmentId: remote,
                  label: "Remote",
                  access: "full-access",
                  urls: ["http://test.invalid"],
                  linkedAt: DateTime.makeUnsafe(0),
                  expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00Z"),
                  lastReachedAt: null,
                  lastError: null,
                },
              ]),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (request) => {
                calls.push(request.tool);
                if (mode === "timeout")
                  return Deferred.succeed(timeoutStarted!, undefined).pipe(
                    Effect.andThen(Effect.never),
                  );
                const args = request.arguments as {
                  request: { operation: string; preflight?: boolean; fresh?: boolean };
                };
                if (args.request.operation === "discover") {
                  expect(args.request).not.toHaveProperty("folder");
                  if (args.request.preflight && mode === "linked")
                    expect(args.request).toEqual({
                      operation: "discover",
                      fresh: args.request.fresh !== false,
                      preflight: true,
                      board: "work",
                      team: "development",
                      task: "task",
                      route: "release",
                      cards: true,
                    });
                } else expect(request.arguments).toEqual({ request: { operation: "boards" } });
                if (
                  mode === "old" ||
                  (mode === "pre-discover" && args.request.operation === "discover") ||
                  mode === "unauthorized" ||
                  mode === "offline" ||
                  mode === "response-too-large"
                ) {
                  return Effect.fail(
                    new OrchestratorMcpFailure({
                      code:
                        mode === "old" || mode === "pre-discover"
                          ? "invalid_request"
                          : mode === "unauthorized"
                            ? "capability_denied"
                            : mode === "response-too-large"
                              ? "response_too_large"
                              : "orchestration_error",
                      message: "Bearer private-fixture",
                    }),
                  );
                }
                return Effect.succeed({
                  environmentId: mode === "environment-mismatch" ? local : remote,
                  diagnostic: null,
                  data: args.request.operation === "discover" ? ownerSnapshot : { boards },
                } as never);
              },
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed({
                  ...liveThreadShell(callerId),
                  ...(mode === "linked-work"
                    ? {
                        linkOrigin: {
                          sessionId: "other",
                          label: "Other",
                          access: "full-access" as const,
                        },
                      }
                    : {}),
                }),
            }),
          ),
        ),
      ),
      DeliveryService.layerTest,
    ]),
  );
});

it.effect(
  "reports a linked action the owner applied as done when its answer is in a newer shape",
  () => {
    const remote = EnvironmentId.make("remote");
    const answers: Array<unknown> = [
      { environmentId: remote, diagnostic: null, data: { task: { id: "task", kind: "future" } } },
      { environmentId: remote, diagnostic: "not-found", data: null },
    ];
    return Effect.gen(function* () {
      const forwarding = yield* PeerForwarding.PeerForwarding;
      const target = { peerEnvironmentId: remote };
      const comment = { operation: "comment", taskId: "task", text: "hello" } as const;
      expect(yield* forwarding.linkedDelivery(target, comment)).toEqual({
        environmentId: remote,
        diagnostic: null,
        data: null,
        message: LINKED_ACTION_APPLIED,
      });
      // A refusal is still the owner's own, and nothing was applied.
      expect(yield* forwarding.linkedDelivery(target, comment)).toEqual({
        environmentId: remote,
        diagnostic: "not-found",
        data: null,
      });
    }).pipe(
      Effect.provide([
        PeerForwarding.layer.pipe(
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getDescriptor: Effect.succeed(descriptorOf("local", "Local")),
              getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
            }),
          ),
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(PeerLinks.PeerLinks)({
                disabled: undefined,
                get: () =>
                  Effect.gen(function* () {
                    const now = yield* DateTime.now;
                    return Option.some({
                      environmentId: remote,
                      label: "Remote",
                      urls: ["http://test.invalid"],
                      access: "full-access",
                      linkedAt: DateTime.makeUnsafe(0),
                      expiresAt: DateTime.add(now, { hours: 1 }),
                      lastReachedAt: null,
                      lastError: null,
                    } satisfies PeerLink);
                  }),
              }),
              Layer.mock(PeerMcpClient.PeerMcpClient)({
                call: (request) => {
                  expect(request.tool).toBe("delivery_linked_act");
                  // The client decodes the owner's answer with the schema it was asked for.
                  return Effect.succeed(answers.shift() as never);
                },
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({}),
            ),
          ),
        ),
        DeliveryService.layerTest,
      ]),
    );
  },
);

const swapRemote = EnvironmentId.make("remote");
const swapBoards = [
  {
    id: "work",
    title: "Shared",
    icon: null,
    description: "",
    counts: { tasks: 0, waitingOnYou: 0, questions: 0 },
  },
];

/** Forwarding to a linked owner whose every answer takes 25 s, as through a release swap. */
const forwardingThroughSwap = (asked: Array<{ tool: string; idempotent?: boolean }>) =>
  PeerForwarding.layer.pipe(
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed(descriptorOf("local", "Local")),
        getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
      }),
    ),
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        Layer.mock(PeerLinks.PeerLinks)({
          disabled: undefined,
          get: () =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              return Option.some({
                environmentId: swapRemote,
                label: "Remote",
                urls: ["http://test.invalid"],
                access: "full-access",
                linkedAt: DateTime.makeUnsafe(0),
                expiresAt: DateTime.add(now, { hours: 1 }),
                lastReachedAt: null,
                lastError: null,
              } satisfies PeerLink);
            }),
        }),
        Layer.mock(PeerMcpClient.PeerMcpClient)({
          call: (request) =>
            Effect.sync(() =>
              asked.push({
                tool: request.tool,
                ...(request.idempotent === undefined ? {} : { idempotent: request.idempotent }),
              }),
            ).pipe(
              Effect.andThen(Effect.sleep("25 seconds")),
              Effect.as(
                (request.tool === "delivery_linked_read"
                  ? { environmentId: swapRemote, diagnostic: null, data: { boards: swapBoards } }
                  : { environmentId: swapRemote, error: null, data: { handoffs: [] } }) as never,
              ),
            ),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({}),
      ),
    ),
    Layer.provideMerge(
      Layer.effect(
        DeliveryService.DeliveryService,
        Effect.map(DeliveryService.DeliveryService, (service) => ({
          ...service,
          ownerHandoffRequest: () => Effect.succeed([]),
        })),
      ).pipe(Layer.provide(DeliveryService.layerTest)),
    ),
  );

it.effect("waits out a linked owner's release swap that lasts longer than 15 seconds", () => {
  const asked: Array<{ tool: string; idempotent?: boolean }> = [];
  return Effect.gen(function* () {
    const forwarding = yield* PeerForwarding.PeerForwarding;
    const read = yield* forwarding
      .linkedDelivery({ peerEnvironmentId: swapRemote, fresh: true }, { operation: "boards" })
      .pipe(Effect.forkScoped);
    // The client's own retries carry the read through the swap there.
    yield* TestClock.adjust("30 seconds");
    expect(yield* Fiber.join(read)).toEqual({
      environmentId: swapRemote,
      diagnostic: null,
      data: { boards: swapBoards },
    });
    // A read is the kind of call the client may send again.
    expect(asked).toEqual([{ tool: "delivery_linked_read", idempotent: true }]);
  }).pipe(Effect.provide(forwardingThroughSwap(asked)));
});

it.effect("waits out a release swap behind a hand-off list read", () => {
  const asked: Array<{ tool: string; idempotent?: boolean }> = [];
  return Effect.gen(function* () {
    const forwarding = yield* PeerForwarding.PeerForwarding;
    const list = yield* forwarding
      .listLinkedHandoffs({ peerEnvironmentId: swapRemote })
      .pipe(Effect.forkScoped);
    yield* TestClock.adjust("30 seconds");
    expect(yield* Fiber.join(list)).toEqual({ handoffs: [], unavailablePeers: [] });
    expect(asked).toEqual([{ tool: "delivery_linked_handoff_read", idempotent: true }]);
  }).pipe(Effect.provide(forwardingThroughSwap(asked)));
});

const decodeRetryRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ method: Schema.String })),
);
const retryWrite = Tool.make("retry_write", {
  parameters: Schema.Struct({
    environmentId: EnvironmentId,
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  }),
  success: Schema.Struct({ ok: Schema.Boolean }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
}).annotate(Tool.Idempotent, true);
const retryCapabilities = Tool.make("orchestrator_capabilities", {
  parameters: retryWrite.parametersSchema,
  success: retryWrite.successSchema,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});
const retryRead = Tool.make("retry_read", {
  parameters: retryWrite.parametersSchema,
  success: retryWrite.successSchema,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

it.effect.each([
  { name: "unkeyed idempotent write is sent once on 502", status: 502, keyed: false, read: false },
  { name: "keyed idempotent write retries on 502", status: 502, keyed: true, read: false },
  {
    name: "unkeyed write is resent on 404 with the renewed session",
    status: 404,
    keyed: false,
    read: false,
  },
  { name: "read is resent on 404 with the renewed session", status: 404, keyed: false, read: true },
  {
    name: "thread read is resent on 404 with the renewed session",
    status: 404,
    keyed: false,
    read: "thread" as const,
  },
  { name: "thread read retries on 502", status: 502, keyed: false, read: "thread" as const },
  {
    name: "unannotated capabilities read is resent on 404 with the renewed session",
    status: 404,
    keyed: false,
    read: "capabilities" as const,
  },
  {
    name: "unannotated capabilities read retries on 502",
    status: 502,
    keyed: false,
    read: "capabilities" as const,
  },
])("$name", ({ status, keyed, read }) =>
  Effect.gen(function* () {
    const local = EnvironmentId.make("retry-local");
    const remote = descriptorOf("retry-remote", "Remote");
    const callerId = ThreadId.make("retry-caller");
    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId: local,
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
      requestNamespace: "retry-fixture",
      client: undefined,
      linkedEnvironments: true,
      thread: {
        threadId: callerId,
        providerSessionId: "fixture",
        providerInstanceId: ProviderInstanceId.make("pi"),
      },
    };
    const link: PeerLink = {
      environmentId: remote.environmentId,
      label: remote.label,
      urls: ["https://peer.example"],
      access: "full-access",
      linkedAt: DateTime.makeUnsafe(0),
      expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00Z"),
      lastReachedAt: null,
      lastError: null,
    };
    const success =
      read === "thread"
        ? {
            thread: {
              threadId: callerId,
              projectId: ProjectId.make("project:retry"),
              title: "Remote thread",
              createdBy: "user",
              creationSource: "web",
              status: "idle",
              latestRunId: null,
              activeRunId: null,
              providerInstanceId: ProviderInstanceId.make("pi"),
              model: "fixture",
              runtimeMode: "full-access",
              interactionMode: "default",
              linkedPullRequest: null,
              titleRegeneration: null,
              branch: null,
              worktreePath: null,
              parentThreadId: null,
              relationshipToParent: null,
              runCount: 0,
              itemCount: 0,
              pendingRequestCount: 0,
              archived: false,
              settled: false,
              settledAt: null,
              snoozed: false,
              snoozedUntil: null,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
            recentRuns: [],
            items: [],
            nextPosition: null,
            hasMore: false,
          }
        : { ok: true };
    const requests: Array<{
      method: string;
      session: string | undefined;
      responseSession: string | undefined;
    }> = [];
    const outcomes: Array<string | null> = [];
    const arrived = yield* Queue.unbounded<void>();
    let calls = 0;
    let initializations = 0;
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        expect(request.body._tag).toBe("Uint8Array");
        if (request.body._tag !== "Uint8Array") throw new Error("Expected JSON body");
        const { method } = decodeRetryRequest(new TextDecoder().decode(request.body.body));
        const responseSession =
          method === "initialize" ? (initializations++ === 0 ? "old" : "renewed") : undefined;
        requests.push({ method, session: request.headers["mcp-session-id"], responseSession });
        const toolCall = method === "tools/call";
        if (toolCall) {
          calls++;
          yield* Queue.offer(arrived, undefined);
        }
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            toolCall
              ? JSON.stringify({
                  result: { content: [{ type: "text", text: JSON.stringify(success) }] },
                })
              : "",
            {
              status: toolCall
                ? calls === 1 || (status === 502 && !keyed && !read)
                  ? status
                  : 200
                : method === "initialize"
                  ? 200
                  : 202,
              headers: responseSession === undefined ? {} : { "mcp-session-id": responseSession },
            },
          ),
        );
      }),
    );
    const links = Layer.mock(PeerLinks.PeerLinks)({
      disabled: undefined,
      get: () => Effect.succeedSome(link),
      resolve: () =>
        Effect.succeed({
          link,
          url: link.urls[0]!,
          token: "fixture",
          capabilities: remote.capabilities,
        }),
      recordOutcome: (_, outcome) =>
        Effect.sync(() => {
          outcomes.push(outcome.error);
        }),
      recordExpiry: () => Effect.void,
    });
    const context = yield* Layer.build(
      PeerForwarding.layer.pipe(
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getDescriptor: Effect.succeed(descriptorOf("local", "Local")),
            getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            links,
            PeerMcpClient.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  links,
                  Layer.succeed(HttpClient.HttpClient, http),
                  Layer.mock(ServerEnvironment.ServerEnvironment)({
                    getDescriptor: Effect.succeed(descriptorOf("retry-local", "Local")),
                  }),
                ),
              ),
            ),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(liveThreadShell(callerId)),
            }),
          ),
        ),
      ),
    );
    const forwarding = Context.get(context, PeerForwarding.PeerForwarding);
    const unsafe = !read && !keyed && status !== 404;
    const pending = yield* forwarding
      .call(
        scope,
        read === "thread"
          ? OrchestratorToolkit.tools.t3_thread_read
          : read === "capabilities"
            ? retryCapabilities
            : read
              ? retryRead
              : retryWrite,
        remote.environmentId,
        {
          environmentId: remote.environmentId,
          ...(keyed ? { clientRequestId: "request-1" } : {}),
          ...(read === "thread" ? { threadId: callerId } : {}),
        },
      )
      .pipe(Effect.result, Effect.forkScoped);
    yield* Queue.take(arrived);
    yield* TestClock.adjust("45 seconds");
    const result = yield* Fiber.join(pending);
    expect(calls).toBe(unsafe ? 1 : 2);
    if (unsafe) {
      expect(Result.isFailure(result)).toBe(true);
      if (!Result.isFailure(result)) throw new Error("Expected a failed call");
      expect(result.failure.code).toBe("orchestration_error");
    } else {
      expect(result).toEqual(Result.succeed(success));
    }
    if (status === 404) {
      expect(initializations).toBe(2);
      expect(requests).toEqual([
        { method: "initialize", session: undefined, responseSession: "old" },
        { method: "notifications/initialized", session: "old", responseSession: undefined },
        { method: "tools/call", session: "old", responseSession: undefined },
        { method: "initialize", session: undefined, responseSession: "renewed" },
        { method: "notifications/initialized", session: "renewed", responseSession: undefined },
        { method: "tools/call", session: "renewed", responseSession: undefined },
      ]);
    }
  }),
);

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const boxThread = ThreadId.make("thread:box-auto");
const boxRun = RunId.make("run:box-auto");
const endlessRun = RunId.make("run:box-endless");
const steeredThread = ThreadId.make("thread:laptop-steered");

/** What B's thread service was asked to do. */
interface Seen {
  readonly sends: ReadonlyArray<ThreadManagement.ThreadManagementSendInput>;
  readonly waits: ReadonlyArray<ThreadManagement.ThreadManagementWaitInput>;
  readonly reads: ReadonlyArray<ProjectionTimelinePageOptions>;
  readonly launches: ReadonlyArray<ThreadLaunch.ThreadLaunchInput>;
  readonly projects: ReadonlyArray<ProjectService.ProjectCreateInput>;
  readonly clones: ReadonlyArray<SourceControlCloneRepositoryInput>;
  /** Commands dispatched and delegated-task stops, as `<type> <threadId>`. */
  readonly stops: ReadonlyArray<string>;
}
const nothingSeen: Seen = {
  sends: [],
  waits: [],
  reads: [],
  launches: [],
  projects: [],
  clones: [],
  stops: [],
};

const makeRun = (threadId: ThreadId, status: OrchestrationV2Run["status"]): OrchestrationV2Run => ({
  id: boxRun,
  threadId,
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make(`msg:${threadId}:1`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: DateTime.makeUnsafe(0),
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
});

/** Real OrchestrationV2 + SQLite core for either the box or the laptop. */
const layerOrchestrationCore = (name: string) => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  return ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

/**
 * B's threads on real ThreadManagement + SQLite: one `auto` thread in `boxProject` that the
 * laptop's link started, and the box user's own. Every send, wait, read, and stop is recorded.
 */
const wrapBoxThreads = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>, taskThread: boolean) =>
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const real = yield* ThreadManagement.ThreadManagementService;
      const attachLinkOrigin = <T extends { readonly id: ThreadId }>(thread: T): Effect.Effect<T> =>
        thread.id !== boxThread
          ? Effect.succeed(thread)
          : Ref.get(linkSession).pipe(
              Effect.map(
                (sessionId) =>
                  ({
                    ...thread,
                    linkOrigin: { sessionId, label: "T3 Code · Laptop" },
                    // A board task's own thread, as the owner's engine started it.
                    ...(taskThread && "lineage" in thread
                      ? {
                          lineage: {
                            ...(thread.lineage as object),
                            engineIntake: "board-task:work:task-demo",
                          },
                        }
                      : {}),
                  }) as T,
              ),
            );
      return ThreadManagement.ThreadManagementService.of({
        ...real,
        getThreadShell: (threadId) =>
          real
            .getThreadShell(threadId)
            .pipe(
              Effect.flatMap((shell) =>
                shell === null ? Effect.succeed(null) : attachLinkOrigin(shell),
              ),
            ),
        getProjectThreadRecords: (input, kinds, options) =>
          real
            .getProjectThreadRecords(input, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        getThreadRecords: (threadId, kinds, options) =>
          real
            .getThreadRecords(threadId, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        listProjectThreads: (input) =>
          real
            .listProjectThreads(input)
            .pipe(Effect.flatMap((threads) => Effect.forEach(threads, attachLinkOrigin))),
        readShellSnapshot: () =>
          real
            .readShellSnapshot()
            .pipe(
              Effect.map(
                Effect.flatMap((snapshot) =>
                  Effect.forEach(snapshot.threads, attachLinkOrigin).pipe(
                    Effect.map((threads) => ({ ...snapshot, threads })),
                  ),
                ),
              ),
            ),
        getTimelinePage: (threadId, options) =>
          Ref.update(seen, (current) => ({ ...current, reads: [...current.reads, options] })).pipe(
            Effect.andThen(real.getTimelinePage(threadId, options)),
          ),
        sendToThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, sends: [...current.sends, input] })).pipe(
            Effect.as({
              dispatch: { sequence: 1, storedEvents: [] },
              message: {
                id: input.messageId,
                threadId: input.threadId,
                runId: boxRun,
                nodeId: null,
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                role: "user" as const,
                text: input.text,
                attachments: [],
                turnId: null,
                streaming: false,
                createdAt: DateTime.makeUnsafe(0),
                updatedAt: DateTime.makeUnsafe(0),
              },
              run: makeRun(input.threadId, "running"),
              turnItem: null,
              delivery: "started" as const,
            }),
          ),
        dispatch: (command) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [
              ...current.stops,
              `${command.type} ${"threadId" in command ? command.threadId : ""}`,
            ],
          })).pipe(
            Effect.andThen(
              command.type === "thread.stop"
                ? Effect.succeed({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: command.commandId,
                        event: {
                          id: EventId.make(`event:interrupt:${command.commandId}`),
                          type: "turn-item.updated" as const,
                          threadId: command.threadId,
                          runId: boxRun,
                          occurredAt: DateTime.makeUnsafe(0),
                          payload: {
                            id: TurnItemId.make(`item:interrupt:${command.commandId}`),
                            threadId: command.threadId,
                            runId: boxRun,
                            nodeId: null,
                            providerThreadId: null,
                            providerTurnId: ProviderTurnId.make("provider-turn:box-auto"),
                            nativeItemRef: null,
                            parentItemId: null,
                            ordinal: 1,
                            type: "run_interrupt_request" as const,
                            message: "Interrupt requested",
                            status: "completed" as const,
                            title: null,
                            startedAt: DateTime.makeUnsafe(0),
                            completedAt: DateTime.makeUnsafe(0),
                            updatedAt: DateTime.makeUnsafe(0),
                          },
                        },
                      },
                    ],
                  })
                : real.dispatch(command),
            ),
          ),
        stopDelegatedTasks: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [...current.stops, `delegated-tasks.stop ${input.threadId}`],
          })),
        waitForThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, waits: [...current.waits, input] })).pipe(
            // A run that never ends, named by the tests that need one.
            Effect.andThen(
              input.runId === endlessRun && input.timeoutMs > 1 ? Effect.never : Effect.void,
            ),
            Effect.as({
              threadId: input.threadId,
              run: makeRun(input.threadId, input.runId === endlessRun ? "running" : "completed"),
              timedOut: input.runId === endlessRun,
            }),
          ),
      });
    }),
  );

/** B launches whatever it is asked to, and records it. */
const wrapBoxLaunches = (seen: Ref.Ref<Seen>) =>
  Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            launches: [...current.launches, input],
          })).pipe(
            Effect.as({
              threadId: input.threadId!,
              projection: {
                ...idleThreadProjection({
                  ...liveThreadShell(input.threadId!, {
                    runtimeMode: input.runtimeMode,
                    interactionMode: input.interactionMode,
                  }),
                  projectId: input.projectId,
                  title: input.title,
                  modelSelection: input.modelSelection ?? {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-5.4",
                  },
                }),
                messages:
                  input.initialMessage === undefined
                    ? []
                    : [launchedMessage(input.threadId!, boxRun, input.initialMessage)],
                runs:
                  input.initialMessage === undefined
                    ? []
                    : [
                        {
                          ...makeRun(input.threadId!, "running"),
                          userMessageId: input.initialMessage.messageId!,
                        },
                      ],
              },
              resumed: false,
            }),
          ),
      }),
    ),
  );

/** B clones and registers whatever it is asked to, and records it. */
const wrapBoxProjects = (seen: Ref.Ref<Seen>) =>
  Layer.merge(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) =>
        ProjectService.ProjectService.of({
          ...real,
          create: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              projects: [...current.projects, input],
            })).pipe(
              Effect.as({
                id: input.projectId,
                title: input.title,
                workspaceRoot: input.workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-18T00:00:00.000Z",
                updatedAt: "2026-10-18T00:00:00.000Z",
                deletedAt: null,
              }),
            ),
        }),
      ),
    ),
    Layer.effect(
      SourceControlRepositoryService.SourceControlRepositoryService,
      Effect.map(SourceControlRepositoryService.SourceControlRepositoryService, (real) =>
        SourceControlRepositoryService.SourceControlRepositoryService.of({
          ...real,
          cloneRepository: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              clones: [...current.clones, input],
            })).pipe(
              Effect.as({
                cwd: input.destinationPath,
                remoteUrl: "https://github.com/pingdotgg/t3code.git",
                repository: null,
              }),
            ),
        }),
      ),
    ),
  );

const seedBoxState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:box"),
      aggregateKind: "project",
      aggregateId: boxProject,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: boxProject,
        title: "t3code",
        workspaceRoot: "/box/t3code",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const boxShell = {
      ...liveThreadShell(boxThread, { runtimeMode: "auto" }),
      projectId: boxProject,
    };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:box"),
        type: "thread.created",
        threadId: boxThread,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(boxShell).thread,
      },
      {
        id: EventId.make("seed:run:box"),
        type: "run.created",
        threadId: boxThread,
        runId: boxRun,
        occurredAt: DateTime.makeUnsafe(0),
        payload: makeRun(boxThread, "running"),
      },
    ];
    yield* eventSink.write({ events });
  }),
).pipe(Layer.provide(ProjectStore.layer));

const layerNamedProjectsRoot = Layer.effect(
  ManagedProjectFolders.ManagedProjectFolders,
  Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
    ManagedProjectFolders.ManagedProjectFolders.of({
      ...real,
      namedProjectsRoot: "/projects",
    }),
  ),
);

/**
 * The orchestrator and project toolkits on B's real `/mcp`, behind its real
 * OAuth. `linkSession` is filled in once A links, so B's fixture thread reads
 * as one that link started.
 */
const serveBox = (
  seen: Ref.Ref<Seen>,
  linkSession: Ref.Ref<string>,
  taskDelivery?: Layer.Layer<DeliveryService.DeliveryService>,
) =>
  Effect.gen(function* () {
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-peer-forwarding-box-",
    }).pipe(Layer.provide(NodeServices.layer));
    const layerBoxSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxCore = layerOrchestrationCore("peer-forwarding-box").pipe(
      Layer.provideMerge(layerBoxSecrets),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(box.environmentId),
      getDescriptor: Effect.succeed(box),
    });
    const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
      Layer.provideMerge(PeerLinks.layer),
      Layer.provide(FetchHttpClient.layer),
    );
    const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provideMerge(seedBoxState),
      Layer.provide(layerBoxPeerLinks),
      Layer.provide(layerBoxEnv),
      Layer.provide(FetchHttpClient.layer),
    );
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit.pipe(
        Layer.provide(Layer.mock(BoardThreadTasks.BoardThreadTasks)({})),
        Layer.provide(Layer.mock(BoardAgentTools.BoardAgentTools)({})),
        Layer.provide(Layer.mock(ServeUpdates.ServeUpdates)({})),
      ),
      McpHttpServer.layerLinkedDeliveryToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerThreadToolkit,
    ).pipe(
      Layer.provide(DocumentText.layer),
      Layer.provide(taskDelivery ?? DeliveryService.layerTest),
      Layer.provide(
        Layer.mock(ThreadSearch.ThreadSearch)({
          searchThreads: () =>
            Effect.succeed({
              matches: [
                {
                  threadId: boxThread,
                  projectId: boxProject,
                  title: "Task transcript",
                  source: "title",
                },
              ],
            }),
        }),
      ),
      Layer.provide(wrapBoxThreads(seen, linkSession, taskDelivery !== undefined)),
      Layer.provide(wrapBoxLaunches(seen)),
      Layer.provide(wrapBoxProjects(seen)),
      Layer.provide(layerNamedProjectsRoot),
      Layer.provide(layerBoxSupport),
      Layer.provide(layerBoxCore),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return yield* servePeer(box, tools);
  });

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "peer-forwarding-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "peer-forwarding-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const seedLaptopThreads = Layer.effectDiscard(
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const shells = [
      liveThreadShell(ThreadId.make("thread:laptop-full"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-other"), { runtimeMode: "full-access" }),
      liveThreadShell(steeredThread, { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-plan"), {
        runtimeMode: "full-access",
        interactionMode: "plan",
      }),
      {
        ...liveThreadShell(ThreadId.make("thread:laptop-from-desk"), {
          runtimeMode: "full-access",
        }),
        // Work another environment's link started on this laptop.
        linkOrigin: { sessionId: "session:desk", label: "T3 Code · Desk" },
      },
    ];
    yield* eventSink.write({
      events: shells.flatMap((shell, index): ReadonlyArray<OrchestrationV2DomainEvent> => {
        const runId = RunId.make(`run:laptop:${index}`);
        return [
          {
            id: EventId.make(`seed:laptop:thread:${index}`),
            type: "thread.created",
            threadId: shell.id,
            occurredAt: DateTime.makeUnsafe(0),
            payload: idleThreadProjection(shell).thread,
          },
          {
            id: EventId.make(`seed:laptop:run:${index}`),
            type: "run.created",
            threadId: shell.id,
            runId,
            occurredAt: DateTime.makeUnsafe(0),
            payload: { ...makeRun(shell.id, "running"), id: runId },
          },
          ...(shell.id === steeredThread
            ? [
                turnItemUpdatedEvent(
                  "laptop-steer",
                  makeUserSteer(shell.id, runId, DateTime.makeUnsafe(0)),
                ),
              ]
            : []),
        ];
      }),
    });
  }),
);

/**
 * Environment A: its own orchestrator toolkit with forwarding, and a thread
 * caller whose modes the test picks. Its local threads never matter here.
 */
const makeLaptop = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  const layerLaptopCore = layerOrchestrationCore("peer-forwarding-laptop").pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerHere = Layer.mergeAll(
    McpHttpServer.layerLinkedDeliveryToolkit,
    McpHttpServer.layerOrchestratorToolkit.pipe(
      Layer.provide(Layer.mock(BoardThreadTasks.BoardThreadTasks)({})),
      Layer.provide(Layer.mock(BoardAgentTools.BoardAgentTools)({})),
      Layer.provide(Layer.mock(ServeUpdates.ServeUpdates)({})),
    ),
    McpHttpServer.layerProjectRegistration,
    McpHttpServer.layerThreadToolkit,
  ).pipe(
    Layer.provide(DocumentText.layer),
    Layer.provide(DeliveryService.layerTest),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerNamedProjectsRoot),
    Layer.provideMerge(McpToolkitSupport.layerMcpToolkitSupport),
    Layer.provide(seedLaptopThreads),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(layerLaptopCore),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-forwarding-laptop-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );
  const here = yield* Layer.build(layerHere);
  const server = Context.get(here, McpServer.McpServer);
  const scopeOf = (
    caller: string,
    capabilities: ReadonlySet<McpInvocationContext.McpCapability> = new Set(["orchestration"]),
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: laptop.environmentId,
    requestNamespace: `provider-session:${caller}`,
    thread: {
      threadId: ThreadId.make(caller),
      providerSessionId: `provider-session:${caller}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities,
    issuedAt: 1,
  });
  const call = (
    caller: string,
    name: string,
    args: Record<string, unknown>,
    capabilities?: ReadonlySet<McpInvocationContext.McpCapability>,
  ) =>
    server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeOf(caller, capabilities),
        ),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
  const callAsClient = (
    name: string,
    args: Record<string, unknown>,
    access: AuthMcpClientAccess = "read-only",
  ) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...scopeOf("outside-client"),
        requestNamespace: "client:session-1",
        thread: undefined,
        client: { sessionId: "session-1", label: "claude.ai", access },
      }),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
  return {
    links: Context.get(linking, PeerLinks.PeerLinks),
    peers: Context.get(linking, PeerMcpClient.PeerMcpClient),
    forwarding: Context.get(here, PeerForwarding.PeerForwarding),
    call,
    callAsClient,
  };
});

const setupLinked = (access: AuthMcpClientAccess = "auto") =>
  Effect.gen(function* () {
    const seen = yield* Ref.make<Seen>(nothingSeen);
    const linkSession = yield* Ref.make("");
    const b = yield* serveBox(seen, linkSession);
    const a = yield* makeLaptop;
    yield* linkTo(a.links, b, access);
    yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
    return { a, b, seen };
  });

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

it.effect("the links list says the machine it runs on is left out, not unlinked", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a } = yield* setupLinked("full-access");

      const listed = yield* a.call("thread:laptop-full", "t3_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [{ environmentId: box.environmentId }],
        notListed: expect.stringMatching(/\b(this|current|own) (machine|environment)\b/i),
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("an agent here works on a linked environment's threads within its own modes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const listed = yield* a.call("thread:laptop-full", "t3_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [
          { environmentId: box.environmentId, label: "Box", status: "reachable", access: "auto" },
        ],
      });

      const threads = yield* a.call("thread:laptop-full", "t3_thread_list", {
        environmentId: box.environmentId,
        projectId: boxProject,
      });
      expect(threads.isError).toBe(false);
      expect(threads.structuredContent).toMatchObject({
        projectId: boxProject,
        threads: [
          {
            threadId: boxThread,
            runtimeMode: "auto",
            link: `t3-thread://v2/${box.environmentId}/${boxThread}`,
            settledAt: null,
            snoozedUntil: null,
          },
        ],
      });
      const projects = yield* a.call("thread:laptop-full", "t3_project_list", {
        environmentId: box.environmentId,
      });
      expect(projects.structuredContent).toEqual({
        projects: [{ id: boxProject, title: "t3code", workspaceRoot: "/box/t3code" }],
        nextCursor: null,
      });
      expect(JSON.stringify(threads.structuredContent)).not.toMatch(
        /"(latestRunId|settled|snoozed|pinned)"/,
      );

      // An older version there or here refuses a row without every field, so the link carries them.
      const overLink = <S extends Schema.Decoder<unknown>>(tool: string, success: S) =>
        a.peers.call({
          environmentId: box.environmentId,
          tool,
          arguments: tool === "t3_thread_list" ? { projectId: boxProject } : {},
          limits: { runtimeMode: "auto", interactionMode: "default" },
          success,
        });
      const full = yield* overLink(
        "t3_thread_list",
        Schema.Struct({ threads: Schema.Array(OrchestratorMcpThreadListItem) }),
      );
      expect(full.threads).toMatchObject([{ threadId: boxThread, snoozed: false, pinned: false }]);
      yield* overLink("t3_project_list", Schema.Struct({ projects: Schema.Array(Project) }));

      // A full-access agent here is held to the link's `auto` there, which
      // the box's `auto` thread is within.
      const sent = yield* a.call("thread:laptop-full", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Carry on there.",
        clientRequestId: "send-1",
      });
      expect(sent.isError).toBe(false);
      expect(sent.structuredContent).toMatchObject({ threadId: boxThread, delivery: "started" });
      // The box records which thread here sent it.
      expect((yield* Ref.get(seen)).sends[0]?.linkedSender).toEqual({
        environmentId: laptop.environmentId,
        threadId: "thread:laptop-full",
        title: "thread:laptop-full",
        receiverLabel: "Box",
      });

      // A plan-mode agent here may not steer that thread there: the box
      // refuses it, because the call carries the agent's own modes.
      const planned = yield* a.call("thread:laptop-plan", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Change course.",
      });
      expect(failureOf(planned)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);

      // stop=true stops the thread there as its Stop button does: the whole
      // thread and the tasks it delegated, not just the running turn.
      const stopped = yield* a.call("thread:laptop-full", "t3_thread_interrupt", {
        environmentId: box.environmentId,
        threadId: boxThread,
        stop: true,
        clientRequestId: "stop-1",
      });
      expect(stopped.structuredContent).toMatchObject({
        threadId: boxThread,
        runId: boxRun,
        status: "interrupt_requested",
      });
      expect((yield* Ref.get(seen)).stops).toEqual([
        `thread.stop ${boxThread}`,
        `delegated-tasks.stop ${boxThread}`,
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a policy turning links off stops existing ones from reading threads or probing peers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Ref.make<Seen>(nothingSeen);
        const linkSession = yield* Ref.make("");
        const b = yield* serveBox(seen, linkSession);
        const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
        yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), b);
        yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

        const readThread = Effect.gen(function* () {
          const forwarding = yield* PeerForwarding.PeerForwarding;
          return yield* forwarding.readThread(
            {
              environmentId: laptop.environmentId,
              requestNamespace: "client:test",
              thread: undefined,
              client: { sessionId: "test", label: "Test", access: "full-access" },
              capabilities: new Set(["orchestration"]),
              issuedAt: 1,
            },
            box.environmentId,
            { threadId: boxThread },
          );
        }).pipe(
          Effect.provide(
            PeerForwarding.layer.pipe(
              Layer.provide(
                Layer.mock(ServerEnvironment.ServerEnvironment)({
                  getDescriptor: Effect.succeed(descriptorOf("local", "Local")),
                  getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
                }),
              ),
              Layer.provide(
                layerOrchestrationCore("peer-forwarding-policy").pipe(
                  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                ),
              ),
            ),
          ),
        );
        yield* readThread.pipe(Effect.provideContext(linking));

        const policy = {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { linkedEnvironments: false },
        };
        const locked = yield* Layer.build(
          layerLinkingEnvironment(
            laptop,
            Layer.succeed(
              ServerSecretStore.ServerSecretStore,
              Context.get(linking, ServerSecretStore.ServerSecretStore),
            ),
            Layer.succeed(SqlClient.SqlClient, Context.get(linking, SqlClient.SqlClient)),
            ServerSettings.layerTest({}, policy),
          ),
        );
        yield* Ref.set(b.probes, 0);
        yield* Ref.set(b.bearers, []);
        const read = yield* readThread.pipe(Effect.provideContext(locked), Effect.result);
        const links = yield* Context.get(locked, PeerLinks.PeerLinks).list;
        const message = managedPolicyDeniedMessage(policy.organization, "linked environments");
        expect.soft(read).toMatchObject({ _tag: "Failure", failure: { message } });
        expect
          .soft(links)
          .toMatchObject([
            { environmentId: box.environmentId, status: "unreachable", lastError: message },
          ]);
        expect.soft(yield* Ref.get(b.probes)).toBe(0);
        expect(yield* Ref.get(b.bearers)).toHaveLength(0);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a forwarded wait short and its retries scoped to the caller", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const overCap = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 600_000,
      });
      expect(failureOf(overCap)).toMatchObject({ code: "invalid_request" });
      expect(failureOf(overCap)?.message).toContain("45000");
      expect((yield* Ref.get(seen)).waits).toEqual([]);

      const waited = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 45_000,
      });
      expect(waited.structuredContent).toEqual({
        threadId: boxThread,
        runId: boxRun,
        status: "completed",
        timedOut: false,
      });
      expect((yield* Ref.get(seen)).waits.map(({ timeoutMs }) => timeoutMs)).toEqual([45_000]);

      // The box cannot see that the user steered the caller here, so the wait there is cut short.
      const steered = yield* a.call("thread:laptop-steered", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        runId: endlessRun,
        timeoutMs: 45_000,
      });
      expect(steered.structuredContent).toMatchObject({ status: "running", timedOut: true });
      expect((yield* Ref.get(seen)).waits.at(-1)?.timeoutMs).toBe(1);

      const send = (caller: string, clientRequestId: string) =>
        a.call(caller, "t3_thread_send", {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "Once.",
          clientRequestId,
        });
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-other", "same-key");
      const [first, retried, other] = (yield* Ref.get(seen)).sends.map((input) => input.commandId);
      // The box sees every caller here as the one link, so the key is scoped
      // to its caller before it leaves: a retry matches, another agent's same
      // key does not.
      expect(retried).toBe(first);
      expect(other).not.toBe(first);
      expect(first).not.toContain("same-key");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("launches in a linked environment with the caller's modes, retry-safe", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const launch = (caller: string, args: Record<string, unknown> = {}) =>
        a.call(caller, "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
          clientRequestId: "launch-1",
          ...args,
        });

      // Only this server's own services may name a parent or a workflow run there.
      const first = yield* launch("thread:laptop-plan", {
        delegatedFrom: {
          environmentId: laptop.environmentId,
          threadId: "thread:laptop-plan",
          title: "Laptop thread",
        },
        workflowRun: {
          environmentId: laptop.environmentId,
          runId: "run",
          workflow: "fix",
          step: "write",
        },
      });
      expect(first.isError).toBe(false);
      expect(first.structuredContent).toMatchObject({
        projectId: boxProject,
        modelSelection: codex,
      });
      const retried = yield* launch("thread:laptop-plan");
      const [launched, relaunched] = (yield* Ref.get(seen)).launches;
      // The thread there runs with the caller's own modes here, below the
      // link's full access, and a retry asks for the same thread.
      expect(launched).toMatchObject({ runtimeMode: "full-access", interactionMode: "plan" });
      expect(launched?.delegatedFrom).toBeUndefined();
      expect(launched?.workflowRun).toBeUndefined();
      expect(relaunched?.threadId).toBe(launched?.threadId);
      expect(retried.structuredContent).toEqual(first.structuredContent);
      expect(first.structuredContent).not.toHaveProperty("next");

      // An escalation past the caller's own modes is refused here.
      const escalated = yield* launch("thread:laptop-plan", { interactionMode: "default" });
      expect(failureOf(escalated)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      // A pending upload lives here, so it cannot go along.
      yield* Ref.set(b.bearers, []);
      const withUpload = yield* launch("thread:laptop-full", {
        clientRequestId: "launch-2",
        attachments: [
          { type: "image", id: "upload-1", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
        ],
      });
      expect(failureOf(withUpload)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* Ref.get(seen)).launches).toHaveLength(2);

      // An outside client here has no thread to wake, so it is told how to follow the run there.
      const outside = yield* a.callAsClient(
        "t3_thread_launch",
        {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
        },
        "full-access",
      );
      const { threadId, runId, next } = outside.structuredContent as Record<string, string>;
      expect(next).toContain(
        JSON.stringify({
          environmentId: box.environmentId,
          threadId,
          runId,
          untilDelegatedWorkSettled: true,
        }),
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("brings a repository to a linked environment, only through full access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const clone = { repository: "pingdotgg/t3code", destinationPath: "/home/box/t3code" };
      const register = { title: "t3code", workspaceRoot: "/home/box/t3code" };

      const cloned = yield* a.call("thread:laptop-full", "t3_project_clone", {
        environmentId: box.environmentId,
        ...clone,
      });
      expect(cloned.structuredContent).toMatchObject({ cwd: clone.destinationPath });
      const created = yield* a.call("thread:laptop-full", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(created.structuredContent).toMatchObject(register);
      expect((yield* Ref.get(seen)).clones).toEqual([clone]);
      expect((yield* Ref.get(seen)).projects).toMatchObject([register]);

      // A plan-mode agent here may not, and nothing leaves.
      yield* Ref.set(b.bearers, []);
      const planned = yield* a.call("thread:laptop-plan", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(failureOf(planned)).toMatchObject({ code: "capability_denied" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Nor may a full-access agent through a link with less: the box holds it.
      yield* linkTo(a.links, b, "auto");
      for (const [name, args] of [
        ["t3_project_clone", clone],
        ["t3_project_create", register],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, {
          environmentId: box.environmentId,
          ...args,
        });
        const failure = failureOf(refused);
        expect(failure, name).toMatchObject({ code: "capability_denied" });
        // The agent's thread is full access; what holds it is the link's access.
        expect(failure.message, name).toContain("linked environment");
        expect(failure.message, name).not.toContain("calling thread");
      }
      expect((yield* Ref.get(seen)).clones).toHaveLength(1);
      expect((yield* Ref.get(seen)).projects).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("runs any tool that takes a linked environment there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const there = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(there.structuredContent).toMatchObject({ threadId: boxThread, runtimeMode: "auto" });
      const archived = yield* a.call("thread:laptop-full", "t3_thread_organize", {
        environmentId: box.environmentId,
        threadId: boxThread,
        action: "archive",
      });
      expect(archived.isError).toBe(false);
      expect((yield* Ref.get(seen)).stops).toEqual([`thread.archive ${boxThread}`]);
      // A cursorless read from here gets the newest page there, as it does locally.
      const read = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(read.isError).toBe(false);
      const clientRead = yield* a.callAsClient("t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(clientRead.isError).toBe(false);
      expect((yield* Ref.get(seen)).reads).toEqual([
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
      ]);
      // The link carries the full result, which an older version needs; the agent here gets it short.
      const item = {
        environmentId: box.environmentId,
        threadId: boxThread,
        itemId: "turn-item:box",
      };
      const itemRead = yield* a.call("thread:laptop-full", "t3_thread_read", item);
      expect(itemRead.structuredContent).toMatchObject({
        thread: { threadId: boxThread, title: expect.any(String), link: expect.any(String) },
      });
      expect(JSON.stringify(itemRead.structuredContent)).not.toContain('"runtimeMode"');
      const clientItemRead = yield* a.callAsClient("t3_thread_read", item);
      expect(clientItemRead.structuredContent).toMatchObject({ thread: { runtimeMode: "auto" } });

      // This environment's own id keeps the call here.
      const own = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: laptop.environmentId,
      });
      expect(own.structuredContent).toMatchObject({
        threadId: "thread:laptop-full",
        runtimeMode: "full-access",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses what a linked environment cannot take before anything leaves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b } = yield* setupLinked("auto");
      yield* Ref.set(b.bearers, []);

      const unknown = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: EnvironmentId.make("environment-elsewhere"),
        threadId: boxThread,
      });
      expect(failureOf(unknown)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // The box sees only the link's credential, so one that may not control
      // threads here may not reach them there either.
      const previewOnly = new Set<McpInvocationContext.McpCapability>(["preview"]);
      for (const [name, args] of [
        ["t3_environment_links", {}],
        ["t3_project_list", { environmentId: box.environmentId }],
        ["t3_thread_list", { environmentId: box.environmentId, projectId: boxProject }],
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        ["t3_thread_wait", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "Carry on there." },
        ],
        [
          "t3_thread_organize",
          { environmentId: box.environmentId, threadId: boxThread, action: "archive" },
        ],
        [
          "t3_thread_launch",
          {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Start there",
            modelSelection: { instanceId: "codex", model: "gpt-5" },
            message: "Start there.",
          },
        ],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, args, previewOnly);
        expect(failureOf(refused), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Work a desk's link started here never uses this laptop's links: the
      // box would see the laptop, not the desk, so its fence could not hold.
      for (const [name, args] of [
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "From the desk." },
        ],
        [
          "t3_thread_launch",
          { environmentId: box.environmentId, projectId: boxProject, title: "x" },
        ],
      ] as const) {
        const relayed = yield* a.call("thread:laptop-from-desk", name, args);
        expect(failureOf(relayed), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("carries a neutral engine refusal through the peer MCP result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const message = "This task has not been submitted. Change the draft, or submit it.";
      const delivery = Layer.mock(DeliveryService.DeliveryService)({
        actLinked: () =>
          Effect.fail(
            new DeliveryError({
              reason: "refused",
              status: 409,
              detail: message,
              linkedRefusalMessage: message,
            }),
          ),
      });
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession, delivery);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");

      const refusal = yield* a.forwarding.linkedDelivery(
        { peerEnvironmentId: box.environmentId },
        { operation: "comment", taskId: "task", text: "Hello" },
      );
      expect(refusal).toEqual({
        environmentId: box.environmentId,
        data: null,
        diagnostic: "refused",
        message,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("only a linked MCP client can read a hand-off bundle near the size limit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const bundle = {
        version: 1,
        root: "task",
        tasks: [{ title: "Move me", id: "task" }],
        handoff: "move",
        linked: { board: "shared" },
        extra: "\\".repeat(LINKED_HANDOFF_BUNDLE_MAX_BYTES / 2 - 1024),
      };
      const encoded = JSON.stringify(bundle);
      const bytes = Buffer.byteLength(encoded);
      expect(bytes).toBeGreaterThan(16_000_000);
      const taskDelivery = Layer.effect(
        DeliveryService.DeliveryService,
        Effect.map(DeliveryService.DeliveryService, (service) => ({
          ...service,
          peerHandoff: () =>
            Effect.succeed({
              handoff: "move",
              state: "moving",
              digest: "0".repeat(64),
              bytes,
              to: { peer: "linked", board: "shared" },
              tasks: 1,
              bundle,
            } as const),
        })),
      ).pipe(Layer.provide(DeliveryService.layerTest));
      const b = yield* serveBox(seen, linkSession, taskDelivery);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
      const request = {
        operation: "prepare",
        taskId: "task",
        handoff: "move",
        boardId: "shared",
      };
      const result = yield* a.peers.call({
        environmentId: box.environmentId,
        tool: "delivery_linked_handoff",
        arguments: { request },
        limits: { runtimeMode: "auto", interactionMode: "default" },
        success: linkedHandoffPeerResult(LinkedHandoffPeerResponses.prepare),
        maxResponseBytes: LINKED_HANDOFF_MCP_MAX_BYTES,
      });
      expect(result.error).toBeNull();
      expect(JSON.stringify(result.data?.bundle)).toBe(encoded);

      const local = yield* a
        .call("thread:laptop-full", "delivery_linked_handoff", { request })
        .pipe(Effect.result);
      expect(local).not.toMatchObject({ _tag: "Success", success: { isError: false } });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("uses the owner engine's visibility for linked thread snapshots, lists and search", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const visibility = yield* Ref.make<"private" | "shared" | "offline">("private");
      const unavailable = new DeliveryError({
        reason: "unreachable",
        detail: "Fixture engine offline.",
      });
      const taskDelivery = Layer.effect(
        DeliveryService.DeliveryService,
        Effect.map(DeliveryService.DeliveryService, (service) => ({
          ...service,
          readLinked: (input) =>
            Effect.succeed(
              input.operation === "discover"
                ? {
                    ...emptyDiscovery(
                      { folder: "." },
                      { environmentId: box.environmentId },
                      "linked",
                      "now",
                      null,
                    ),
                    boards: [{ id: "work", branch: null }],
                  }
                : ({
                    boards: [
                      {
                        id: "work",
                        title: "Shared board",
                        icon: null,
                        description: "",
                        counts: { tasks: 1, questions: 0, waitingOnYou: 0 },
                      },
                    ],
                  } as never),
            ),
          ownerTiedThreads: () =>
            Ref.get(visibility).pipe(
              Effect.flatMap((value) =>
                value === "offline"
                  ? Effect.fail(unavailable)
                  : Effect.succeed(
                      DeliveryService.ownerThreadIndexFixture(
                        new Map([[boxThread, value === "shared"]]),
                      ),
                    ),
              ),
            ),
        })),
      ).pipe(Layer.provide(DeliveryService.layerTest));
      const b = yield* serveBox(seen, linkSession, taskDelivery);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
      const linkedBoards = yield* a.call("thread:laptop-full", "delivery_read", {
        folder: ".",
        environmentId: box.environmentId,
      });
      expect(linkedBoards.structuredContent).toMatchObject({
        environmentId: box.environmentId,
        boards: [{ id: "work", branch: null }],
      });
      for (const state of ["private", "shared", "offline"] as const) {
        yield* Ref.set(visibility, state);
        const target = { threadId: boxThread, environmentId: box.environmentId };
        const toolOutcomes = yield* Effect.forEach(
          [
            ["t3_thread_read", target],
            ["t3_thread_wait", target],
            ["t3_thread_send", { ...target, message: "Carry on." }],
            ["t3_thread_interrupt", { ...target, stop: true }],
          ] as const,
          ([tool, args]) => a.call("thread:laptop-full", tool, args),
        );
        // An engine the owner cannot read is a retryable answer, never a missing thread.
        const expected =
          state === "shared"
            ? undefined
            : state === "offline"
              ? "peer_visibility_unavailable"
              : "thread_not_found";
        expect(toolOutcomes.map((result) => failureOf(result)?.code)).toEqual(
          Array(4).fill(expected),
        );
        const list = yield* a.call("thread:laptop-full", "t3_thread_list", {
          environmentId: box.environmentId,
          projectId: boxProject,
        });
        const search = yield* a.call("thread:laptop-full", "t3_thread_search", {
          environmentId: box.environmentId,
          projectId: boxProject,
          query: "Task transcript",
        });
        if (state === "offline") {
          expect(failureOf(list)?.code).toBe("peer_visibility_unavailable");
          expect(failureOf(search)?.code).toBe("peer_visibility_unavailable");
          continue;
        }
        expect(list.structuredContent).toMatchObject({
          threads: state === "shared" ? [{ threadId: boxThread }] : [],
          total: state === "shared" ? 1 : 0,
        });
        expect(search.structuredContent).toMatchObject({
          matches: state === "shared" ? [{ threadId: boxThread }] : [],
        });
      }
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
