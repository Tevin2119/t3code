import { makeBoardQa } from "./boardQa.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import * as Redacted from "effect/Redacted";
import { BoardTaskThreads } from "./BoardTaskThreads.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  canonicalJsonDigest,
  RunId,
  type DeliveryQaReceipt,
  type DeliverySeatHandoff,
  EnvironmentId,
  NodeId,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpTerminalDelegatedTaskStatus,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import { CLIENT_SETTINGS_FILE_NAME } from "@t3tools/shared/clientSettingsFile";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../serverSettings.ts";
import { scratchEngine, scratchEngineHttp } from "./boardThreadEngine.testkit.ts";
import { boardTaskOf, boardTaskThreadMarker } from "./boardThreadMarker.ts";
import * as DeliveryService from "./DeliveryService.ts";
import * as SeatHandoffs from "./SeatHandoffs.ts";

const ENVIRONMENT = EnvironmentId.make("local-test-environment");
const PARENT = ThreadId.make("thread:board-parent");
const QA = ThreadId.make("thread:qa");
const BUILDER = ThreadId.make("thread:builder");
const TASK_PATH = "/api/tasks/task-17";
const RUN = "run-24";
const ATTESTATION_PATH = `/api/runs/${RUN}/seat-attestations`;
const HANDOFF_PATH = `/api/runs/${RUN}/handoffs`;
const RECEIPT_PATH = `${TASK_PATH}/qa-receipts`;
const ACCEPTANCE = "The preview renders the report.";
const KEY = "scratch-key";
const INPUT = { acceptanceIndex: 0, verdict: "pass", evidence: ["report.png"] } as const;

const scopeFor = (threadId: ThreadId): McpInvocationScope => ({
  environmentId: ENVIRONMENT,
  thread: {
    threadId,
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "test",
});

function harness(
  options: {
    readonly lead?: boolean | "missing-mode";
    readonly key?: boolean;
    readonly checklist?: string[];
    readonly linked?: boolean;
    readonly legacyIndexes?: boolean;
    readonly seatThread?: { readonly environmentId: string; readonly threadId: string } | null;
    readonly boardThread?: { readonly environmentId: string; readonly threadId: string };
    readonly handoffResponse?:
      | "attestation-lost"
      | "lost"
      | "committed-lost"
      | "conflict"
      | "independence";
    readonly settleResponse?: "committed-lost" | "no-receipt" | "stale-filing";
    readonly failPublicationOnce?: boolean;
    readonly receiptRefusal?: {
      readonly status: number;
      readonly code: string;
      readonly field?: string;
    };
  } = {},
) {
  const engine = scratchEngine(options.lead ? { leadExecution: true } : {});
  const task = boardTaskOf("board", "task-17")!;
  let acceptance = options.checklist ?? [ACCEPTANCE];
  let handoff: typeof DeliverySeatHandoff.Type | undefined;
  let handoffResponse = options.handoffResponse;
  let attestedThread: string = QA;
  const machine = options.linked ? EnvironmentId.make("peer-test") : ENVIRONMENT;
  let qaReceipts: ReadonlyArray<typeof DeliveryQaReceipt.Type> = [];
  let terminal: OrchestratorMcpTerminalDelegatedTaskStatus | null = null;
  const admissions = new Map<
    string,
    { childThreadId: ThreadId; taskId: NodeId; qaFiling?: { key: string; seat: string } }
  >();
  const launches: Array<{ namespace: string; input: OrchestratorMcpDelegateTaskInput }> = [];
  const cancels: Array<NodeId> = [];
  let settleLost = false;
  const statusReads: NodeId[] = [];
  const candidate = "a".repeat(40);
  const check = {
    candidate,
    role: "test" as const,
    assignment: "assignment-1",
    checklist: canonicalJsonDigest(acceptance),
    acceptanceCount: acceptance.length,
  };
  const delegatedFrom = {
    environmentId: ENVIRONMENT,
    threadId: PARENT,
    title: "Lead",
    boardCheck: check,
  };
  const linkOrigin = {
    sessionId: "session-1",
    access: "full-access" as const,
    label: "Coordinator",
  };
  const peerRun = RunId.make("peer-run");
  let failPublication = options.failPublicationOnce;
  let dirty = false;
  let stale = false;
  let durable = true;
  let stopOwed = false;
  let peerStatus: OrchestratorMcpTerminalDelegatedTaskStatus | "running" | undefined;
  const layer = SeatHandoffs.layer.pipe(
    Layer.provide(
      Layer.effect(
        PeerForwarding,
        Effect.gen(function* () {
          const inspect = yield* makeBoardQa;
          return {
            readThread: () =>
              Effect.gen(function* () {
                const child = ThreadId.make(attestedThread);
                if (cancels.length && terminal)
                  return {
                    thread: { threadId: child, delegatedFrom },
                    recentRuns: [
                      { runId: stale ? "other" : peerRun, status: peerStatus ?? terminal },
                    ],
                  };
                const boardQa = yield* inspect(child, check);
                return {
                  thread: { threadId: child, delegatedFrom },
                  boardQa: stale
                    ? { ...boardQa, runId: "other" }
                    : options.legacyIndexes
                      ? {
                          ...boardQa,
                          receipts: [...boardQa.receipts, { ...INPUT, acceptanceIndex: 99 }],
                        }
                      : boardQa,
                };
              }),
          } as unknown as PeerForwarding["Service"];
        }),
      ),
    ),
    Layer.provide(
      Layer.succeed(GitVcsDriver, {
        execute: () => Effect.succeed({ exitCode: 0, stdout: dirty ? " M file.ts" : "" }),
        resolveCommit: () => Effect.succeed({ commitSha: candidate }),
      } as unknown as GitVcsDriver["Service"]),
    ),
    Layer.provide(
      Layer.succeed(BoardTaskThreads, {
        holdTask: () => Effect.succeed(true),
        leaseHolder: (_task: string, thread: ThreadId) =>
          thread === PARENT ? Redacted.make("holder-1") : undefined,
      } as unknown as BoardTaskThreads["Service"]),
    ),
    Layer.provideMerge(DeliveryService.layer(deriveProviderInstanceConfigMap)),
    Layer.provideMerge(ServerSecretStore.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
    Layer.provide(
      scratchEngineHttp({
        ...engine,
        handle(method, path, body) {
          if (method === "GET" && path === TASK_PATH) {
            engine.requests.push({ method, path, body });
            return {
              status: 200,
              body: {
                ...(options.lead
                  ? {
                      held: false,
                      card: {
                        run: {
                          id: RUN,
                          candidate: "a".repeat(40),
                          ...(options.lead === "missing-mode"
                            ? {}
                            : { execution: { mode: "lead" } }),
                        },
                      },
                    }
                  : {}),
                title: "Verify report preview",
                body: "A report should appear in the preview pane.",
                boardThread: options.boardThread ?? {
                  environmentId: ENVIRONMENT,
                  threadId: PARENT,
                },
                acceptance,
                handoffs: handoff ? [handoff] : [],
                qaReceipts,
                council: {
                  run: RUN,
                  candidate: "a".repeat(40),
                  base: "b".repeat(40),
                  seats: [
                    { seat: "unavailable", harness: "dsh", requestedModel: "unavailable-model" },
                    {
                      seat: "validation",
                      threadId: options.seatThread ? "old-thread-field" : attestedThread,
                      seatThread: options.seatThread,
                      actualModel: "qa-model",
                      harness: "dsh",
                      requestedModel: "original-model",
                      currentModel: { model: "picked-model", harness: "codex", source: "picked" },
                    },
                    { seat: "builder", threadId: BUILDER, actualModel: "build-model" },
                    { seat: "backup", harness: "codex", requestedModel: "backup-model" },
                  ],
                },
                roster: [
                  { seat: "unavailable", inGate: true },
                  { seat: "validation", inGate: true },
                  { seat: "builder", inGate: false, stages: ["build"] },
                  { seat: "backup", inGate: true },
                ],
              },
            };
          }
          if (method === "POST" && path === ATTESTATION_PATH) {
            engine.requests.push({ method, path, body });
            if (handoffResponse === "attestation-lost") {
              handoffResponse = undefined;
              return { status: 503, body: { error: "Engine unavailable." } };
            }
            const input = body as {
              seat: string;
              threadId: string;
              model: string;
              harness?: string;
            };
            attestedThread = input.threadId;
            return {
              status: 200,
              body: {
                attestation: {
                  run: RUN,
                  seat: input.seat,
                  threadId: input.threadId,
                  environmentId: machine,
                  model: input.model,
                  harness: input.harness,
                },
              },
            };
          }
          if (method === "POST" && path === HANDOFF_PATH) {
            engine.requests.push({ method, path, body });
            if (handoffResponse === "lost") {
              handoffResponse = undefined;
              return { status: 503, body: { error: "Engine unavailable." } };
            }
            if (handoffResponse === "independence") {
              handoffResponse = undefined;
              return { status: 409, body: { code: "independence", error: "Engine refusal." } };
            }
            const id = (handoff?.id ?? 0) + 1;
            handoff = {
              id,
              filing: id,
              run: RUN,
              stage: "qa",
              seat: (body as { seat: string }).seat,
              seatThread: { environmentId: machine, threadId: attestedThread },
              state: "handed",
            };
            if (handoffResponse === "committed-lost") {
              handoffResponse = undefined;
              return { status: 503, body: { error: "Engine unavailable." } };
            }
            if (handoffResponse === "conflict") {
              handoffResponse = undefined;
              return {
                status: 409,
                body: { code: "conflict", error: "Already handed.", current: handoff },
              };
            }
            return { status: 200, body: { run: RUN, handoff } };
          }
          if (method === "POST" && handoff && path.startsWith(`${HANDOFF_PATH}/qa/`)) {
            engine.requests.push({ method, path, body });
            const delivered = path.endsWith("/delivered");
            if (options.settleResponse === "no-receipt" && delivered)
              return { status: 409, body: { code: "no-receipt", error: "Engine refusal." } };
            if (options.settleResponse === "stale-filing") {
              const id = handoff.id! + 2;
              handoff = { ...handoff, id, filing: id };
              return {
                status: 409,
                body: { code: "stale-filing", error: "Engine refusal.", current: handoff },
              };
            }
            handoff = {
              ...handoff,
              id: handoff.id! + 1,
              state: delivered ? "delivered" : "fallen-back",
              reason: delivered ? null : (body as { reason: string }).reason,
            };
            if (options.settleResponse === "committed-lost" && !settleLost) {
              settleLost = true;
              return { status: 503, body: { error: "Engine unavailable." } };
            }
            return { status: 200, body: { run: RUN, handoff } };
          }
          if (method === "POST" && path === RECEIPT_PATH) {
            engine.requests.push({ method, path, body });
            if (failPublication) {
              failPublication = false;
              return { status: 503, body: { error: "Unavailable" } };
            }
            if (options.receiptRefusal) {
              const { status, ...details } = options.receiptRefusal;
              acceptance = ["The preview works offline.", "The report can be exported."];
              return { status, body: { error: "Unrelated engine prose.", ...details } };
            }
            return {
              status: 200,
              body: {
                qaReceipt: {
                  ...(options.lead ? (body as object) : {}),
                  id: 21,
                  modelSource: "attested",
                  independenceChecked: true,
                },
              },
            };
          }
          return engine.handle(method, path, body);
        },
      }),
    ),
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(ENVIRONMENT),
      }),
    ),
    Layer.provide(
      Layer.succeed(ThreadManagementService.ThreadManagementService, {
        getThreadRecords: () =>
          Effect.succeed({
            thread: { worktreePath: "/fixture/qa" },
            runs: [
              {
                id: peerRun,
                completedAt: terminal ? "now" : null,
                status: terminal ?? "running",
                providerInstanceId: "codex",
                preparedWorktreePath: "/fixture/qa",
                workspacePreparation: { type: "worktree", baseRef: candidate },
              },
            ],
            subagents: [...admissions.values()].map(({ childThreadId, taskId, qaFiling }) => ({
              id: taskId,
              status: terminal ?? "running",
              result: terminal ? "done" : null,
              completedAt: terminal && durable ? "now" : null,
              threadId: PARENT,
              createdBy: "agent",
              origin: "app_owned",
              qaFiling,
              childThreadId: options.linked ? null : childThreadId,
              remoteChild: options.linked
                ? {
                    environmentId: machine,
                    threadId: childThreadId,
                    runId: peerRun,
                    boardCheck: check,
                    stoppedThere: terminal !== null && !stopOwed,
                  }
                : undefined,
            })),
          }),
        getThreadShell: (threadId: ThreadId) => {
          const child = [...admissions.values()].find(
            ({ childThreadId }) => childThreadId === threadId,
          );
          return Effect.succeed(
            threadId === PARENT
              ? { lineage: { engineIntake: boardTaskThreadMarker(task) } }
              : {
                  ...(options.linked ? { delegatedFrom, linkOrigin } : {}),
                  lineage: { parentThreadId: options.linked ? null : PARENT },
                  forkedFrom: child ? { type: "node", nodeId: child.taskId } : null,
                },
          );
        },
      } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
    ),
    Layer.provide(
      Layer.succeed(OrchestratorMcpService.OrchestratorMcpService, {
        capabilities: () =>
          Effect.succeed({
            providers: [
              { driverKind: "deepseek", providerInstanceId: "deepseek", canRunChildTask: false },
              { driverKind: "codex", providerInstanceId: "other-codex", canRunChildTask: true },
              { driverKind: "codex", providerInstanceId: "codex", canRunChildTask: true },
            ],
          }),
        delegateTask: (scope: McpInvocationScope, input: OrchestratorMcpDelegateTaskInput) => {
          launches.push({ namespace: scope.requestNamespace, input });
          const request = `${scope.requestNamespace}:${input.clientRequestId}`;
          const existing = admissions.get(request);
          const child = existing ?? {
            taskId: NodeId.make(`node:qa:${admissions.size}`),
            childThreadId: ThreadId.make(`thread:qa:${admissions.size}`),
          };
          if (scope.boardHandoff?.expectedTaskId)
            assert.equal(existing?.taskId, scope.boardHandoff.expectedTaskId);
          admissions.set(request, {
            ...child,
            ...(scope.boardHandoff?.filing ? { qaFiling: scope.boardHandoff.filing } : {}),
          });
          return Effect.succeed({
            ...child,
            ...(options.linked
              ? {
                  childThreadId: null,
                  remoteChild: { environmentId: machine, threadId: child.childThreadId },
                }
              : {}),
            providerInstanceId: input.target?.providerInstanceId,
            model: "launched-model",
          });
        },
        cancelTask: (_scope: McpInvocationScope, input: { readonly taskId: NodeId }) => {
          cancels.push(input.taskId);
          return Effect.succeed({ taskId: input.taskId, status: "cancel_requested" });
        },
        taskStatus: (_scope: McpInvocationScope, taskId: NodeId) => {
          statusReads.push(taskId);
          return Effect.succeed({
            taskId,
            childThreadId: [...admissions.values()].find((entry) => entry.taskId === taskId)
              ?.childThreadId,
            ...(options.linked
              ? {
                  childThreadId: null,
                  remoteChild: { environmentId: machine, threadId: attestedThread, runId: peerRun },
                }
              : {}),
            workState: terminal === null ? "working" : "result_available",
            hasPendingChildRuns: false,
            childRunId: peerRun,
            latestTerminalRunId: stale ? "other" : peerRun,
            latestTerminalStatus: terminal,
          });
        },
      } as unknown as OrchestratorMcpService.OrchestratorMcpService["Service"]),
    ),
    Layer.provide(
      ServerSettings.layerTest({
        delivery: { enabled: true, engineUrl: "http://127.0.0.1:4320" },
      }),
    ),
    Layer.provideMerge(
      Layer.effect(
        ServerConfig.ServerConfig,
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          if (!options.linked) return config;
          yield* (yield* FileSystem.FileSystem).writeFileString(
            config.stateDir + "/" + CLIENT_SETTINGS_FILE_NAME,
            JSON.stringify({ settings: { loadBalancingEnabled: true } }),
          );
          return { ...config, mode: "desktop" as const };
        }),
      ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "seat-handoffs-" }))),
    ),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(
      Layer.succeed(
        HostProcess.Environment,
        options.key === false
          ? {}
          : {
              [DeliveryService.BOARD_THREAD_KEY_VARIABLE]: KEY,
            },
      ),
    ),
  );
  return {
    layer,
    requests: engine.requests,
    admissions,
    launches,
    statusReads,
    mutate: () => {
      dirty = true;
    },
    setPeerStatus: (value: typeof peerStatus) => {
      peerStatus = value;
    },
    setStopOwed: (value: boolean) => {
      stopOwed = value;
    },
    setDurable: (value: boolean) => {
      durable = value;
    },
    changeRun: (value: boolean) => {
      stale = value;
    },
    peerScope: () => ({
      ...scopeFor(ThreadId.make(attestedThread)),
      environmentId: machine,
      thread: { ...scopeFor(ThreadId.make(attestedThread)).thread!, linkOrigin },
    }),
    cancels,
    finish(
      status: OrchestratorMcpTerminalDelegatedTaskStatus | null,
      receipts: typeof qaReceipts = [],
    ) {
      terminal = status;
      qaReceipts = receipts;
    },
  };
}

it.effect("attests a seat with the launched model, harness and server identity", () => {
  const { layer, requests } = harness();
  return Effect.gen(function* () {
    const handoffs = yield* SeatHandoffs.SeatHandoffs;
    yield* handoffs.attestSeat(RUN, "validation", QA, "qa-model", "codex");
    assert.deepEqual(requests, [
      {
        method: "POST",
        path: ATTESTATION_PATH,
        body: {
          seat: "validation",
          environmentId: ENVIRONMENT,
          threadId: QA,
          model: "qa-model",
          harness: "codex",
          setBy: ENVIRONMENT,
          key: KEY,
        },
      },
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  { label: "infers an omitted seat thread", seatThread: undefined },
  {
    label: "uses the engine's seat thread in preference to the legacy thread id",
    seatThread: { environmentId: ENVIRONMENT, threadId: QA },
  },
])("files a receipt and $label", ({ seatThread }) => {
  const { layer, requests } = harness(seatThread ? { seatThread } : {});
  return Effect.gen(function* () {
    const handoffs = yield* SeatHandoffs.SeatHandoffs;
    const input = {
      ...INPUT,
      run: "other-run",
      seat: "other-seat",
      seatThread: { environmentId: "other-env", threadId: "other-thread" },
      acceptance: { index: 9, hash: "forged" },
    };
    const { qaReceipt } = yield* handoffs.fileQaReceipt(scopeFor(QA), input);
    assert.deepEqual(requests.at(-1), {
      method: "POST",
      path: RECEIPT_PATH,
      body: {
        run: RUN,
        seat: "validation",
        seatThread: { environmentId: ENVIRONMENT, threadId: QA },
        acceptance: { index: 0, hash: "87b61f888e1f0da4" },
        verdict: "pass",
        evidence: ["report.png"],
        filedBy: ENVIRONMENT,
        key: KEY,
      },
    });
    assert.deepEqual(qaReceipt, { id: 21, modelSource: "attested", independenceChecked: true });
  }).pipe(Effect.provide(layer));
});

it.effect("rejects a child caller and a lead whose task is held by another thread", () => {
  const { layer, requests, launches } = harness({
    boardThread: { environmentId: ENVIRONMENT, threadId: "different-lead" },
  });
  return Effect.gen(function* () {
    const service = yield* SeatHandoffs.SeatHandoffs;
    for (const caller of [QA, PARENT]) {
      const failure = yield* Effect.flip(service.handQa(scopeFor(caller), {}));
      assert.equal(failure.code, "invalid_request");
      assert.match(failure.message, /lead thread/);
    }
    assert.isEmpty(launches);
    assert.deepEqual(
      requests.map(({ method }) => method),
      ["GET"],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("hands QA to the first launchable gate seat and attests the model T3 launched", () => {
  const { layer, launches, requests } = harness();
  return Effect.gen(function* () {
    const service = yield* SeatHandoffs.SeatHandoffs;
    const result = yield* service.handQa(scopeFor(PARENT), {});
    assert.equal(result.state, "working");
    assert.match(result.next ?? "", /end your turn.*do not poll/);
    assert.equal(result.handoff.seat, "validation");
    assert.equal(result.handoff.filing, 1);
    assert.lengthOf(launches, 1);
    const launch = launches[0]!.input;
    assert.equal(launch.isolation, "worktree");
    assert.equal(launch.mode, "async");
    assert.deepEqual(launch.target, {
      providerInstanceId: ProviderInstanceId.make("codex"),
      model: "picked-model",
      options: [],
    });
    for (const text of [
      "Verify report preview",
      "A report should appear in the preview pane.",
      `0. ${ACCEPTANCE}`,
      "a".repeat(40),
      "b".repeat(40),
      "exactly one delivery_qa_receipt",
      "Do not edit code.",
    ])
      assert.include(launch.task, text);
    assert.deepEqual(
      requests.filter(({ method }) => method === "POST"),
      [
        {
          method: "POST",
          path: ATTESTATION_PATH,
          body: {
            seat: "validation",
            environmentId: ENVIRONMENT,
            threadId: "thread:qa:0",
            model: "launched-model",
            harness: "codex",
            setBy: ENVIRONMENT,
            key: KEY,
          },
        },
        {
          method: "POST",
          path: HANDOFF_PATH,
          body: { stage: "qa", seat: "validation", setBy: ENVIRONMENT, key: KEY },
        },
      ],
    );
  }).pipe(Effect.provide(layer));
});

it.effect(
  "recovers the same filing across sessions and launches a new child after settlement",
  () => {
    const { layer, launches, admissions, statusReads, finish } = harness({
      handoffResponse: "lost",
    });
    const lead = scopeFor(PARENT);
    return Effect.gen(function* () {
      const service = yield* SeatHandoffs.SeatHandoffs;
      yield* Effect.flip(service.handQa(lead, {}));
      const newSession = { ...lead, requestNamespace: "another-session" };
      const recovered = yield* service.handQa(newSession, {});
      assert.equal(recovered.state, "working");
      assert.equal(admissions.size, 1);
      assert.deepEqual(
        launches.map(({ namespace }) => namespace),
        [`delivery-handoff:${RUN}:qa:0`, `delivery-handoff:${RUN}:qa:0`],
      );
      assert.deepEqual(yield* service.handQa(newSession, {}), recovered);
      assert.deepEqual(statusReads, ["node:qa:0"]);
      assert.lengthOf(launches, 2);

      finish("interrupted");
      assert.equal((yield* service.handQa(newSession, {})).handoff.reason, "seat-failed");
      // A settled hand-off is returned on retry; only `again` files QA anew.
      assert.equal((yield* service.handQa(newSession, {})).handoff.reason, "seat-failed");
      assert.equal(admissions.size, 1);
      const refiled = yield* service.handQa(newSession, { again: true });
      assert.equal(refiled.handoff.seatThread?.threadId, "thread:qa:1");
      assert.equal(admissions.size, 2);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("keeps a seat whose hand-off the engine took when the answer is lost", () => {
  const { layer, cancels, launches } = harness({ handoffResponse: "committed-lost" });
  return Effect.gen(function* () {
    const service = yield* SeatHandoffs.SeatHandoffs;
    const result = yield* service.handQa(scopeFor(PARENT), {});
    assert.equal(result.state, "working");
    assert.deepEqual(cancels, []);
    assert.lengthOf(launches, 1);
  }).pipe(Effect.provide(layer));
});

it.effect("returns a settled hand-off whose answer was lost instead of filing QA again", () => {
  const { layer, finish, launches } = harness({ settleResponse: "committed-lost" });
  return Effect.gen(function* () {
    const service = yield* SeatHandoffs.SeatHandoffs;
    const lead = scopeFor(PARENT);
    yield* service.handQa(lead, {});
    finish("failed", []);
    yield* Effect.flip(service.handQa(lead, {}));
    const retried = yield* service.handQa(lead, {});
    assert.equal(retried.state, "fallen-back");
    assert.equal(retried.handoff.reason, "seat-failed");
    assert.lengthOf(launches, 1);
  }).pipe(Effect.provide(layer));
});

it.effect("recovers the current record carried by an engine conflict", () => {
  const { layer, statusReads, launches } = harness({ handoffResponse: "conflict" });
  return Effect.gen(function* () {
    const service = yield* SeatHandoffs.SeatHandoffs;
    const result = yield* service.handQa(scopeFor(PARENT), { seat: "backup" });
    assert.equal(result.state, "working");
    assert.equal(result.handoff.seat, "backup");
    assert.deepEqual(statusReads, ["node:qa:0"]);
    assert.equal(launches[0]?.input.target?.model, "backup-model");
  }).pipe(Effect.provide(layer));
});

it.effect("maps the engine's independence refusal and names the other gate seats", () => {
  const { layer, cancels } = harness({ handoffResponse: "independence" });
  return Effect.gen(function* () {
    const service = yield* SeatHandoffs.SeatHandoffs;
    const failure = yield* Effect.flip(service.handQa(scopeFor(PARENT), {}));
    assert.equal(failure.code, "invalid_request");
    // The refused seat is stopped before it can file receipts.
    assert.deepEqual(cancels, ["node:qa:0"]);
    assert.equal(
      failure.message,
      "That QA seat shares the builder's model family; pick another seat (seat: backup)",
    );
    assert.equal(
      (yield* service.handQa(scopeFor(PARENT), { seat: "backup" })).handoff.seat,
      "backup",
    );
  }).pipe(Effect.provide(layer));
});

const currentReceipt = {
  run: RUN,
  seat: "validation",
  acceptance: { index: 0 },
  verdict: "fail",
} as const;
const secondReceipt = { ...currentReceipt, acceptance: { index: 1 }, verdict: "blocked" } as const;
it.effect.each([
  { terminal: "completed", receipts: [currentReceipt, secondReceipt], reason: null },
  {
    terminal: "completed",
    receipts: [currentReceipt, secondReceipt],
    reason: "no-receipts",
    settleResponse: "no-receipt",
  },
  {
    terminal: "completed",
    receipts: [
      currentReceipt,
      { ...secondReceipt, run: "old-run" },
      { ...secondReceipt, seat: "backup" },
    ],
    reason: "no-receipts",
  },
  { terminal: "failed", receipts: [currentReceipt], reason: "seat-failed" },
  { terminal: "cancelled", receipts: [], reason: "seat-failed" },
] as const)("settles a $terminal QA child with reason $reason", (scenario) => {
  const { terminal, receipts, reason } = scenario;
  const settleResponse = "settleResponse" in scenario ? scenario.settleResponse : undefined;
  const { layer, finish, requests } = harness({
    checklist: [ACCEPTANCE, "The report can be exported."],
    ...(settleResponse ? { settleResponse } : {}),
  });
  return Effect.gen(function* () {
    const service = yield* SeatHandoffs.SeatHandoffs;
    const lead = scopeFor(PARENT);
    yield* service.handQa(lead, {});
    finish(terminal, receipts);
    const result = yield* service.handQa(lead, {});
    assert.equal(result.state, reason ? "fallen-back" : "delivered");
    assert.equal(result.handoff.reason, reason);
    const settleRequests = requests.filter(({ path }) => path.startsWith(`${HANDOFF_PATH}/qa/`));
    assert.lengthOf(settleRequests, settleResponse ? 2 : 1);
    if (settleResponse)
      assert.deepEqual(settleRequests[0], {
        method: "POST",
        path: `${HANDOFF_PATH}/qa/delivered`,
        body: { filing: 1, setBy: ENVIRONMENT, key: KEY },
      });
    assert.deepEqual(settleRequests.at(-1), {
      method: "POST",
      path: `${HANDOFF_PATH}/qa/${reason ? "fallback" : "delivered"}`,
      body: { filing: 1, ...(reason ? { reason } : {}), setBy: ENVIRONMENT, key: KEY },
    });
  }).pipe(Effect.provide(layer));
});

it.effect("reads the current QA hand-off after a stale filing refusal", () => {
  const { layer, finish, requests } = harness({ settleResponse: "stale-filing" });
  return Effect.gen(function* () {
    const service = yield* SeatHandoffs.SeatHandoffs;
    const lead = scopeFor(PARENT);
    yield* service.handQa(lead, {});
    finish("completed", [currentReceipt]);
    const result = yield* service.handQa(lead, {});
    assert.equal(result.state, "working");
    assert.equal(result.handoff.filing, 3);
    assert.deepEqual(requests.slice(-2), [
      {
        method: "POST",
        path: `${HANDOFF_PATH}/qa/delivered`,
        body: { filing: 1, setBy: ENVIRONMENT, key: KEY },
      },
      { method: "GET", path: TASK_PATH, body: undefined },
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect("refuses callers without an attested QA seat on the current run", () => {
  const { layer, requests } = harness();
  return Effect.gen(function* () {
    const handoffs = yield* SeatHandoffs.SeatHandoffs;
    for (const threadId of [PARENT, ThreadId.make("thread:unattested"), BUILDER]) {
      const failure = yield* Effect.flip(handoffs.fileQaReceipt(scopeFor(threadId), INPUT));
      assert.equal(failure.code, "invalid_request");
      assert.match(failure.message, /attested/);
    }
    assert.isFalse(requests.some((request) => request.method === "POST"));
  }).pipe(Effect.provide(layer));
});

it.effect("maps an independence refusal by code and tells the QA seat to stop", () => {
  const { layer, requests } = harness({
    receiptRefusal: { status: 409, code: "independence" },
  });
  return Effect.gen(function* () {
    const handoffs = yield* SeatHandoffs.SeatHandoffs;
    const failure = yield* Effect.flip(handoffs.fileQaReceipt(scopeFor(QA), INPUT));
    assert.match(failure.message, /builder's model.*Do not retry.*different model/);
    assert.lengthOf(
      requests.filter((request) => request.method === "POST"),
      1,
    );
  }).pipe(Effect.provide(layer));
});

it.effect("reads and returns the updated numbered checklist after hash drift", () => {
  const { layer, requests } = harness({
    receiptRefusal: { status: 400, code: "invalid-field", field: "acceptance.hash" },
  });
  return Effect.gen(function* () {
    const handoffs = yield* SeatHandoffs.SeatHandoffs;
    const failure = yield* Effect.flip(handoffs.fileQaReceipt(scopeFor(QA), INPUT));
    assert.include(
      failure.message,
      "1. The preview works offline.\n2. The report can be exported.",
    );
    assert.deepEqual(
      requests.map(({ method, path }) => [method, path]),
      [
        ["GET", TASK_PATH],
        ["POST", RECEIPT_PATH],
        ["GET", TASK_PATH],
      ],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("refuses both operations without a host key before contacting the engine", () => {
  const { layer, requests } = harness({ key: false });
  return Effect.gen(function* () {
    const handoffs = yield* SeatHandoffs.SeatHandoffs;
    const receipt = yield* Effect.flip(handoffs.fileQaReceipt(scopeFor(QA), INPUT));
    const attestation = yield* Effect.flip(handoffs.attestSeat(RUN, "validation", QA, "qa-model"));
    assert.match(receipt.message, /no board approval key/);
    assert.match(attestation.message, /no board approval key/);
    assert.isEmpty(requests);
  }).pipe(Effect.provide(layer));
});

it.effect("keeps seat attestations and receipts out of the generic delivery relay", () => {
  const { layer, requests } = harness();
  return Effect.gen(function* () {
    const delivery = yield* DeliveryService.DeliveryService;
    for (const path of [
      ATTESTATION_PATH,
      RECEIPT_PATH,
      HANDOFF_PATH,
      `${HANDOFF_PATH}/qa/delivered`,
      `${HANDOFF_PATH}/qa/fallback`,
    ]) {
      const error = yield* Effect.flip(delivery.act({ path, body: { key: KEY } }));
      assert.equal(error.reason, "refused");
    }
    assert.isEmpty(requests);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "keeps the lead lease private across QA attestation, handoff, filing and settlement",
  () => {
    const { layer, requests, launches, finish } = harness({ lead: true });
    return Effect.gen(function* () {
      const service = yield* SeatHandoffs.SeatHandoffs;
      const start = yield* service.handQa(scopeFor(PARENT), {});
      const receipt = yield* service.fileQaReceipt(scopeFor(ThreadId.make("thread:qa:0")), INPUT);
      finish("completed", [currentReceipt]);
      const end = yield* service.handQa(scopeFor(PARENT), {});
      const writes = requests.filter((r) => r.method === "POST");
      assert.deepEqual(
        writes.map((r) => r.path),
        [ATTESTATION_PATH, HANDOFF_PATH, RECEIPT_PATH, HANDOFF_PATH + "/qa/delivered"],
      );
      for (const write of writes)
        assert.include(write.body, { holder: "holder-1", candidate: "a".repeat(40) });
      assert.notInclude(JSON.stringify([launches, start, receipt, end]), "holder-1");
    }).pipe(Effect.provide(layer));
  },
);

it.effect("refuses QA dispatch and receipt filing if a capable engine omits the run mode", () => {
  const { layer, requests, launches } = harness({ lead: "missing-mode" });
  return Effect.gen(function* () {
    const service = yield* SeatHandoffs.SeatHandoffs;
    yield* Effect.flip(service.handQa(scopeFor(PARENT), {}));
    yield* Effect.flip(service.fileQaReceipt(scopeFor(QA), INPUT));
    assert.isEmpty(launches);
    assert.isEmpty(requests.filter((request) => request.method === "POST"));
  }).pipe(Effect.provide(layer));
});

it.effect(
  "routes a lead QA handoff by candidate and matches the peer without trusting its report",
  () => {
    const { layer, launches, requests, finish } = harness({ lead: true, linked: true });
    return Effect.gen(function* () {
      const service = yield* SeatHandoffs.SeatHandoffs;
      const start = yield* service.handQa(scopeFor(PARENT), {});
      assert.equal(start.handoff.seatThread?.environmentId, "peer-test");
      assert.equal(launches[0]?.namespace, "delivery-handoff:" + RUN + ":qa:0");
      assert.include(launches[0]!.input, {
        role: "test",
        boardCandidate: "a".repeat(40),
        isolation: "worktree",
      });
      assert.notProperty(launches[0]!.input, "clientRequestId");
      assert.include(requests.find((r) => r.path === ATTESTATION_PATH)!.body, {
        environmentId: "peer-test",
        setBy: ENVIRONMENT,
      });
      finish("completed", []);
      const result = yield* service.handQa(scopeFor(PARENT), {});
      assert.equal(result.state, "fallen-back");
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "files a delegated peer's staged evidence through its coordinator only for the original run",
  () => {
    const { layer, requests, finish, peerScope, changeRun } = harness({ lead: true, linked: true });
    return Effect.gen(function* () {
      const service = yield* SeatHandoffs.SeatHandoffs;
      yield* service.handQa(scopeFor(PARENT), {});
      const caller = peerScope();
      yield* Effect.flip(
        service.fileQaReceipt(
          {
            ...caller,
            thread: {
              ...caller.thread,
              linkOrigin: { ...caller.thread.linkOrigin, sessionId: "wrong" },
            },
          },
          INPUT,
        ),
      );
      const staged = yield* service.fileQaReceipt(caller, INPUT);
      assert.isTrue(staged.staged);
      assert.isEmpty(requests.filter((r) => r.path === RECEIPT_PATH));
      finish("completed");
      changeRun(true);
      yield* Effect.flip(service.handQa(scopeFor(PARENT), {}));
      assert.isEmpty(requests.filter((r) => r.path === RECEIPT_PATH));
      changeRun(false);
      const result = yield* service.handQa(scopeFor(PARENT), {});
      assert.equal(result.state, "delivered");
      const writes = requests.filter((r) => r.path === RECEIPT_PATH);
      assert.lengthOf(writes, 1);
      assert.include(writes[0]!.body, { filedBy: ENVIRONMENT, holder: "holder-1" });
      assert.deepEqual((writes[0]!.body as { seatThread: unknown }).seatThread, {
        environmentId: "peer-test",
        threadId: "thread:qa:0",
      });
      assert.isFalse(requests.some((r) => r.path.endsWith("/fallback")));
    }).pipe(Effect.provide(layer));
  },
);
it.effect("rejects checkout changes between a QA filing and the end of the run", () => {
  const { layer, requests, finish, mutate } = harness({ lead: true });
  return Effect.gen(function* () {
    const service = yield* SeatHandoffs.SeatHandoffs;
    yield* service.handQa(scopeFor(PARENT), {});
    yield* service.fileQaReceipt(scopeFor(ThreadId.make("thread:qa:0")), INPUT);
    mutate();
    finish("completed");
    yield* Effect.flip(service.handQa(scopeFor(PARENT), {}));
    assert.isEmpty(
      requests.filter((r) => r.path === RECEIPT_PATH || r.path.endsWith("/delivered")),
    );
  }).pipe(Effect.provide(layer));
});

it.effect.each(["attestation-lost", "lost"] as const)(
  "recovers the original filing after %s without assigning a second QA seat",
  (failure) => {
    const { layer, admissions, requests } = harness({
      lead: true,
      linked: true,
      handoffResponse: failure,
    });
    return Effect.gen(function* () {
      const service = yield* SeatHandoffs.SeatHandoffs;
      yield* Effect.flip(service.handQa(scopeFor(PARENT), { seat: "backup" }));
      const later = { ...scopeFor(PARENT), requestNamespace: "later-session" };
      yield* Effect.flip(service.handQa(later, { seat: "validation" }));
      const recovered = yield* service.handQa(later, {});
      assert.equal(recovered.handoff.seat, "backup");
      assert.equal(recovered.handoff.seatThread?.threadId, "thread:qa:0");
      assert.equal(admissions.size, 1);
      assert.lengthOf(
        requests.filter((row) => row.path === ATTESTATION_PATH),
        2,
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([false, true])(
  "replaces only a confirmed refused seat under the original filing (linked %s)",
  (linked) => {
    const { layer, admissions, cancels, finish, changeRun } = harness({
      lead: true,
      linked,
      handoffResponse: "independence",
    });
    return Effect.gen(function* () {
      const service = yield* SeatHandoffs.SeatHandoffs;
      const hand = (seat: string) => service.handQa(scopeFor(PARENT), { seat });
      yield* Effect.flip(hand("validation"));
      assert.deepEqual(cancels, ["node:qa:0"]);
      yield* Effect.flip(hand("backup"));
      assert.equal(admissions.size, 1);
      finish("cancelled");
      if (linked) {
        changeRun(true);
        yield* Effect.flip(hand("backup"));
        changeRun(false);
      }
      yield* Effect.flip(hand("validation"));
      const result = yield* hand("backup");
      assert.equal(result.handoff.seat, "backup");
      assert.equal(result.handoff.seatThread?.threadId, "thread:qa:1");
      const rows = [...admissions.values()];
      assert.lengthOf(rows, 2);
      assert.isDefined(rows[0]?.qaFiling?.key);
      assert.equal(rows[0]?.qaFiling?.key, rows[1]?.qaFiling?.key);
    }).pipe(Effect.provide(layer));
  },
);
it.effect(
  "rejects invalid evidence before staging and retries publication without changing a valid receipt",
  () => {
    const { layer, finish, requests } = harness({ lead: true, failPublicationOnce: true });
    return Effect.gen(function* () {
      const service = yield* SeatHandoffs.SeatHandoffs;
      const hand = () => service.handQa(scopeFor(PARENT), {});
      yield* hand();
      const file = (ref: string) =>
        service.fileQaReceipt(scopeFor(ThreadId.make("thread:qa:0")), {
          ...INPUT,
          evidence: [ref],
        });
      for (const ref of ["", "bad ref", "bad\nref", "bad\u200bref", "a".repeat(1025)])
        yield* Effect.flip(file(ref));
      const valid = "a".repeat(1024);
      yield* file(valid);
      yield* Effect.flip(file("changed"));
      yield* file(valid);
      finish("completed");
      yield* Effect.flip(hand());
      assert.equal((yield* hand()).state, "delivered");
      const writes = requests.filter((row) => row.path === RECEIPT_PATH);
      assert.lengthOf(writes, 2);
      assert.deepEqual(writes[0]?.body, writes[1]?.body);
    }).pipe(Effect.provide(layer));
  },
);
it.effect.each([true, false])(
  "preserves invalid legacy evidence and publishes only a valid correction (corrected %s)",
  (corrected) => {
    const { layer, finish, requests } = harness({ lead: true });
    return Effect.gen(function* () {
      const service = yield* SeatHandoffs.SeatHandoffs;
      yield* service.handQa(scopeFor(PARENT), {});
      const child = ThreadId.make("thread:qa:0");
      const fs = yield* FileSystem.FileSystem;
      const folder =
        (yield* ServerConfig.ServerConfig).stateDir +
        "/board-qa/" +
        canonicalJsonDigest([
          child,
          "peer-run",
          RUN,
          "a".repeat(40),
          canonicalJsonDigest([ACCEPTANCE]),
        ]);
      yield* fs.makeDirectory(folder, { recursive: true });
      const original = JSON.stringify({ ...INPUT, evidence: ["bad ref"] });
      yield* fs.writeFileString(folder + "/0", original);
      if (!corrected) {
        finish("completed");
        assert.equal((yield* service.handQa(scopeFor(PARENT), {})).handoff.reason, "no-receipts");
        assert.isFalse(requests.some((row) => row.path === RECEIPT_PATH));
        return;
      }
      yield* service.fileQaReceipt(scopeFor(child), INPUT);
      yield* Effect.flip(
        service.fileQaReceipt(scopeFor(child), { ...INPUT, evidence: ["different"] }),
      );
      assert.equal(yield* fs.readFileString(folder + "/0"), original);
      finish("completed");
      assert.equal((yield* service.handQa(scopeFor(PARENT), {})).state, "delivered");
      assert.deepEqual(
        (requests.find((row) => row.path === RECEIPT_PATH)!.body as { evidence: readonly string[] })
          .evidence,
        INPUT.evidence,
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([
  { linked: true, status: "completed" },
  { linked: true, status: "failed" },
  { linked: false, status: "completed" },
  { linked: false, status: "failed" },
] as const)(
  "requires durable matching $status evidence when refusal races completion (linked $linked)",
  ({ linked, status }) => {
    const { layer, finish, admissions, setDurable, setStopOwed, changeRun } = harness({
      lead: true,
      linked,
      handoffResponse: "independence",
    });
    return Effect.gen(function* () {
      const service = yield* SeatHandoffs.SeatHandoffs;
      const hand = (seat: string) => service.handQa(scopeFor(PARENT), { seat });
      finish(status);
      yield* Effect.flip(hand("validation"));
      setDurable(false);
      yield* Effect.flip(hand("backup"));
      setDurable(true);
      if (linked) {
        setStopOwed(true);
        yield* Effect.flip(hand("backup"));
        setStopOwed(false);
      }
      changeRun(true);
      yield* Effect.flip(hand("backup"));
      assert.equal(admissions.size, 1);
      changeRun(false);
      assert.equal((yield* hand("backup")).handoff.seat, "backup");
      assert.equal(admissions.size, 2);
    }).pipe(Effect.provide(layer));
  },
);
it.effect(
  "rejects peer indexes before staging and settles valid evidence once despite old out-of-range files and replies",
  () => {
    const { layer, finish, requests, peerScope } = harness({
      lead: true,
      linked: true,
      legacyIndexes: true,
    });
    return Effect.gen(function* () {
      const service = yield* SeatHandoffs.SeatHandoffs;
      const hand = () => service.handQa(scopeFor(PARENT), {});
      yield* hand();
      const caller = peerScope();
      const fs = yield* FileSystem.FileSystem;
      const folder =
        (yield* ServerConfig.ServerConfig).stateDir +
        "/board-qa/" +
        canonicalJsonDigest([
          caller.thread.threadId,
          "peer-run",
          "assignment-1",
          "a".repeat(40),
          canonicalJsonDigest([ACCEPTANCE]),
        ]);
      for (const acceptanceIndex of [1, 999])
        yield* Effect.flip(service.fileQaReceipt(caller, { ...INPUT, acceptanceIndex }));
      assert.isFalse(yield* fs.exists(folder + "/1"));
      const old = JSON.stringify({ ...INPUT, acceptanceIndex: 1 });
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* fs.writeFileString(folder + "/1", old);
      yield* service.fileQaReceipt(caller, INPUT);
      yield* service.fileQaReceipt(caller, INPUT);
      yield* Effect.flip(service.fileQaReceipt(caller, { ...INPUT, evidence: ["changed"] }));
      finish("completed");
      assert.equal((yield* hand()).state, "delivered");
      yield* hand();
      assert.equal(yield* fs.readFileString(folder + "/1"), old);
      assert.lengthOf(
        requests.filter((row) => row.path === RECEIPT_PATH),
        1,
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each(["completed", "failed"] as const)(
  "retries a disconnected cancellation once when the peer reports %s",
  (outcome) => {
    const { layer, finish, launches, cancels, changeRun, setPeerStatus, setStopOwed } = harness({
      lead: true,
      linked: true,
      handoffResponse: "independence",
    });
    return Effect.gen(function* () {
      const service = yield* SeatHandoffs.SeatHandoffs;
      const hand = (seat: string) => service.handQa(scopeFor(PARENT), { seat });
      yield* Effect.flip(hand("validation"));
      finish("cancelled");
      setPeerStatus(outcome);
      setStopOwed(true);
      yield* Effect.flip(hand("backup"));
      setStopOwed(false);
      setPeerStatus("running");
      yield* Effect.flip(hand("backup"));
      setPeerStatus(outcome);
      changeRun(true);
      yield* Effect.flip(hand("backup"));
      assert.lengthOf(launches, 1);
      changeRun(false);
      const replacement = yield* hand("backup");
      assert.equal(replacement.handoff.seatThread?.threadId, "thread:qa:1");
      finish(null);
      const retry = yield* hand("backup");
      assert.equal(retry.state, "working");
      assert.equal(retry.handoff.id, replacement.handoff.id);
      assert.lengthOf(launches, 2);
      assert.deepEqual(cancels, ["node:qa:0"]);
    }).pipe(Effect.provide(layer));
  },
);
