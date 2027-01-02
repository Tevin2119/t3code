import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { DeliveryError } from "@t3tools/contracts/delivery";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as BoardTasks from "./BoardThreadTasks.ts";
import * as Delivery from "./DeliveryService.ts";
import { APP_FIX, SANDBOX_A, SANDBOX_B, compareWithPorts } from "./deploymentPort.fixture.ts";

const scope = {
  environmentId: EnvironmentId.make("environment-test"),
  thread: {
    threadId: ThreadId.make("thread:test"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: "session-test",
  },
  client: undefined,
  issuedAt: 0,
  requestNamespace: "filing-test",
  capabilities: new Set(["orchestration"] as const),
} satisfies McpInvocationScope;
const origin = "thread:environment-test/thread:test";
const key = "test-approval-key";
const path = "/api/boards/work/tasks";
const task = {
  id: "task-17",
  number: 17,
  board: "work",
  origin,
  team: "development",
  state: "draft",
};
const draft = {
  board: "work",
  title: " Draft task ",
  body: "Body with **formatting**\n",
  context: " Quoted context ",
};
type Card = Extract<OrchestrationV2ServerCommand, { readonly type: "board_task_request.record" }>;
type Act = Delivery.DeliveryService["Service"]["boardThreadAct"];

const refusal = (status: number, detail: string, code?: string) =>
  new DeliveryError({
    reason: "refused",
    status,
    detail,
    body: { error: detail, ...(code === undefined ? {} : { code }) },
  });

const harness = Effect.fn("BoardThreadTasks.testHarness")(function* (
  file: Act = () => Effect.die("Unexpected filing"),
  probe: DeliveryError = refusal(400, "Missing request ID", "invalid-field"),
  failFiledRecord = false,
  compare: unknown = null,
  runtimeMode = "full-access",
) {
  const cards = yield* Queue.unbounded<Card>();
  const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
  const calls: Array<Parameters<Act>[0]> = [];
  const reads: Array<string> = [];
  const now = DateTime.makeUnsafe("2026-11-24T00:00:00Z");
  const run = {
    id: RunId.make("run:test"),
    threadId: scope.thread.threadId,
    ordinal: 1,
    status: "running",
    rootNodeId: NodeId.make("node:test"),
    providerInstanceId: scope.thread.providerInstanceId,
    modelSelection: { instanceId: scope.thread.providerInstanceId, model: "test" },
    providerThreadId: null,
    userMessageId: MessageId.make("message:test"),
    activeAttemptId: null,
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  } satisfies OrchestrationV2Run;
  const activeRun = yield* Ref.make<OrchestrationV2Run>(run);
  const layer = BoardTasks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Delivery.DeliveryService)({
          boardApprovalKey: Effect.succeed(key),
          boardThreadConfiguration: Effect.sync(() => {
            reads.push("configuration");
            return "engine-test";
          }),
          read: ({ path }) =>
            Effect.sync(() => {
              reads.push(path);
              const body = typeof compare === "function" ? compare(path) : compare;
              return { readAt: "2026-11-27T12:00:00Z", body };
            }),
          boardThreadAct: (input) =>
            Effect.suspend((): ReturnType<Act> => {
              calls.push(input);
              const body = input.body;
              return typeof body === "object" && body !== null && !("requestId" in body)
                ? Effect.fail(probe)
                : file(input);
            }),
        }),
        Layer.mock(Threads.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            (threadId === scope.thread.threadId
              ? Ref.get(activeRun).pipe(
                  Effect.map((run) => ({
                    thread: {
                      id: threadId,
                      deletedAt: null,
                      runtimeMode,
                      interactionMode: "default",
                    },
                    runs: [run],
                  })),
                )
              : Effect.fail(
                  new Orchestrator.OrchestratorDispatchError({
                    commandId: CommandId.make("thread-read"),
                    commandType: "thread.read",
                    cause: "No such thread",
                  }),
                )) as never,
          dispatch: (command) =>
            command.type !== "board_task_request.record"
              ? Effect.die("Unexpected dispatch")
              : failFiledRecord && command.resolution.status === "filed"
                ? Effect.fail(
                    new Orchestrator.OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: "Record unavailable",
                    }),
                  )
                : Queue.offer(cards, command).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          streamStoredEventsFrom: () => Stream.fromQueue(events),
        }),
        SecureRandom.layerWebCrypto,
      ),
    ),
  );
  return {
    cards,
    calls,
    reads,
    layer,
    activeRun,
    endRun: Queue.offer(events, {
      sequence: 1,
      commandId: null,
      event: {
        id: EventId.make("event:run-ended"),
        type: "run.updated",
        threadId: run.threadId,
        occurredAt: now,
        payload: { ...run, status: "completed", completedAt: now },
      },
    }),
  };
});

it.effect("refuses every reserved board before calling the engine", () =>
  Effect.gen(function* () {
    const { calls, layer } = yield* harness();
    yield* Effect.gen(function* () {
      const service = yield* BoardTasks.BoardThreadTasks;
      for (const board of ["unsorted", "all", "pilot", "qualification"]) {
        const error = yield* Effect.flip(service.request(scope, { ...draft, board }));
        assert.strictEqual(error.code, "invalid_request");
      }
      assert.deepStrictEqual(calls, []);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  {
    cause: "an older engine",
    envelope: undefined,
    code: "unsupported",
    message: "This engine does not take thread filings yet",
  },
  {
    cause: "a missing board",
    envelope: "not-found",
    code: "invalid_request",
    message: "no such board",
  },
])("rejects $cause before showing a confirmation card", ({ envelope, code, message }) =>
  Effect.gen(function* () {
    const { calls, cards, layer } = yield* harness(undefined, refusal(404, "not found", envelope));
    yield* Effect.gen(function* () {
      const service = yield* BoardTasks.BoardThreadTasks;
      const error = yield* Effect.flip(service.request(scope, draft));
      assert.strictEqual(error.code, code);
      assert.strictEqual(error.message, message);
      assert.deepStrictEqual(yield* Queue.size(cards), 0);
      assert.deepStrictEqual(
        calls.map(({ path, body }) => ({ path, body })),
        [{ path, body: { origin, key } }],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  "decline",
  "abort",
  "timeout",
  "terminal run update",
  "changed root before File",
] as const)("closes a pending filing on %s without writing to the engine", (action) =>
  Effect.gen(function* () {
    const { calls, cards, layer, activeRun, endRun } = yield* harness();
    yield* Effect.gen(function* () {
      const service = yield* BoardTasks.BoardThreadTasks;
      const call = yield* service.request(scope, draft).pipe(Effect.forkChild);
      const { threadId, turnItemId } = yield* Queue.take(cards);
      if (action === "decline") {
        yield* service.answer({ threadId, turnItemId, answer: "decline" });
      } else if (action === "abort") {
        yield* Fiber.interrupt(call);
      } else if (action === "timeout") {
        yield* TestClock.adjust("10 minutes");
      } else if (action === "terminal run update") {
        yield* endRun;
      } else {
        yield* Ref.update(activeRun, (run) => ({ ...run, rootNodeId: NodeId.make("node:next") }));
        yield* service.answer({ threadId, turnItemId, answer: "file" });
      }
      const { resolution } = yield* Queue.take(cards);
      assert.strictEqual(resolution.status, action === "decline" ? "declined" : "cancelled");
      if (action !== "abort") assert.deepStrictEqual(yield* Fiber.join(call), resolution);
      assert.deepStrictEqual(
        calls.map(({ path, body }) => ({ path, body })),
        [{ path, body: { origin, key } }],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "files exactly the approved draft with the scoped origin and replays a lost receipt",
  () =>
    Effect.gen(function* () {
      let writes = 0;
      const { calls, cards, layer } = yield* harness(() =>
        Effect.suspend(() => {
          writes++;
          return writes === 1
            ? Effect.fail(new DeliveryError({ reason: "unreachable", detail: "Lost receipt" }))
            : Effect.succeed({ readAt: "now", body: { created: false, task } });
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* BoardTasks.BoardThreadTasks;
        const spoofed = { ...draft, origin: "thread:foreign/someone-else" };
        const call = yield* service.request(scope, spoofed).pipe(Effect.forkChild);
        const card = yield* Queue.take(cards);
        assert.strictEqual(card.resolution.status, "pending");
        assert.deepStrictEqual(card.draft, draft);
        assert.strictEqual(writes, 0);
        const { threadId, turnItemId } = card;
        const wrongThread = yield* Effect.flip(
          service.answer({
            threadId: ThreadId.make("thread:fork"),
            turnItemId,
            answer: "file",
          }),
        );
        assert.strictEqual(wrongThread.code, "invalid_request");
        yield* service.answer({ threadId, turnItemId, answer: "file" });
        assert.deepStrictEqual(yield* Fiber.join(call), {
          status: "filed",
          filing: { created: false, task },
        });
        const digest = yield* Effect.promise(() =>
          crypto.subtle.digest("SHA-256", new TextEncoder().encode(turnItemId)),
        );
        const expected = {
          method: "POST" as const,
          path,
          configuration: "engine-test",
          body: {
            requestId: Hex.encode(new Uint8Array(digest)),
            title: card.draft.title,
            body: card.draft.body,
            context: card.draft.context,
            origin,
            key,
          },
        };
        assert.deepStrictEqual(calls.slice(1), [expected, expected]);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each([
  { status: 409, code: "conflict", message: "This request already filed different fields." },
  { status: 410, code: "gone", message: "The filed task was discarded." },
  { status: 404, code: "not-found", message: "No such custom board." },
  { status: 403, code: "refused", message: "The approval key is wrong or missing." },
])("records the refusal message for HTTP $status ($code)", ({ status, code, message }) =>
  Effect.gen(function* () {
    const { cards, calls, layer } = yield* harness(() =>
      Effect.fail(refusal(status, message, code)),
    );
    yield* Effect.gen(function* () {
      const service = yield* BoardTasks.BoardThreadTasks;
      const call = yield* service.request(scope, draft).pipe(Effect.forkChild);
      const { threadId, turnItemId } = yield* Queue.take(cards);
      yield* service.answer({ threadId, turnItemId, answer: "file" });
      const { resolution } = yield* Queue.take(cards);
      assert.deepStrictEqual(resolution, { status: "failed", message });
      assert.deepStrictEqual(yield* Fiber.join(call), resolution);
      assert.strictEqual(calls.length, 2);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("returns the filed outcome when recording the card fails", () =>
  Effect.gen(function* () {
    const receipt = { created: true, task };
    const { cards, calls, layer } = yield* harness(
      () => Effect.succeed({ readAt: "now", body: receipt }),
      undefined,
      true,
    );
    yield* Effect.gen(function* () {
      const service = yield* BoardTasks.BoardThreadTasks;
      const call = yield* service.request(scope, draft).pipe(Effect.forkChild);
      const { threadId, turnItemId } = yield* Queue.take(cards);
      yield* service.answer({ threadId, turnItemId, answer: "file" });
      assert.deepStrictEqual(yield* Fiber.join(call), { status: "filed", filing: receipt });
      assert.strictEqual(calls.length, 2);
    }).pipe(Effect.provide(layer));
  }),
);

const portInput = {
  board: "work",
  from: "payoutlab-qa",
  to: "payoutlab-app",
  requestedBy: "Tevin",
  commits: [SANDBOX_B, SANDBOX_A],
};
const portOrigin = "deployment:environment-test/payoutlab-qa..payoutlab-app";
const portFiled: Act = () =>
  Effect.succeed({
    readAt: "2026-11-27T12:00:01Z",
    body: { created: true, task: { ...task, origin: portOrigin }, port: {} },
  });
const bodyOf = (call: Parameters<Act>[0]) => call.body as Record<string, unknown>;

it.effect("files a port for the page with the stamped origin and the engine's own subjects", () =>
  Effect.gen(function* () {
    const { calls, reads, layer } = yield* harness(portFiled, undefined, false, compareWithPorts);
    yield* Effect.gen(function* () {
      const service = yield* BoardTasks.BoardThreadTasks;
      const environmentId = EnvironmentId.make("environment-test");
      const filing = yield* service.filePort(environmentId, portInput);
      // The engine configuration is fixed before the reading the filing rests on, as for a thread.
      assert.deepStrictEqual(reads, [
        "configuration",
        "/api/deployments/compare?from=payoutlab-qa&to=payoutlab-app",
      ]);
      assert.strictEqual(filing.task.origin, portOrigin);
      yield* service.filePort(environmentId, { ...portInput, commits: [SANDBOX_A, SANDBOX_B] });
      assert.strictEqual(calls.length, 2);
      const [first, second] = calls.map(bodyOf);
      assert.strictEqual(calls[0]!.path, path);
      assert.strictEqual(calls[0]!.configuration, "engine-test");
      // The keyed actor is this environment; the person's name is attribution in the text only.
      assert.deepInclude(first, {
        origin: portOrigin,
        key,
        by: "environment-test",
        title: "Port to app: 2 sandbox commits",
      });
      assert.deepStrictEqual(first!.commits, [SANDBOX_A, SANDBOX_B]);
      assert.include(String(first!.body), "- Requested by: Tevin");
      assert.include(
        String(first!.body),
        `- ${SANDBOX_B} "#129 ${compareWithPorts.ahead.prs[0]!.title}"`,
      );
      // The same port in any order is one request, so filing it twice replays the first.
      assert.match(String(first!.requestId), /^port-[a-f0-9]{64}$/);
      assert.strictEqual(second!.requestId, first!.requestId);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("refuses a commit the release line does not offer to port, before writing", () =>
  Effect.gen(function* () {
    const { calls, layer } = yield* harness(portFiled, undefined, false, compareWithPorts);
    yield* Effect.gen(function* () {
      const service = yield* BoardTasks.BoardThreadTasks;
      const environmentId = EnvironmentId.make("environment-test");
      for (const input of [
        { ...portInput, commits: [APP_FIX] },
        { ...portInput, board: "unsorted" },
        { ...portInput, from: "payoutlab-staging" },
      ]) {
        const error = yield* Effect.flip(service.filePort(environmentId, input));
        assert.strictEqual(error.code, "invalid_request");
      }
      assert.deepStrictEqual(calls, []);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("files anew under a new request ID once the earlier port's task was discarded", () =>
  Effect.gen(function* () {
    let attempts = 0;
    const discardedOnce: Act = (input) =>
      attempts++ === 0 ? Effect.fail(refusal(410, "discarded", "gone")) : portFiled(input);
    const { calls, layer } = yield* harness(discardedOnce, undefined, false, compareWithPorts);
    yield* Effect.gen(function* () {
      const service = yield* BoardTasks.BoardThreadTasks;
      yield* service.filePort(EnvironmentId.make("environment-test"), portInput);
      const [first, retry] = calls.map((call) => String(bodyOf(call).requestId));
      assert.strictEqual(calls.length, 2);
      assert.notStrictEqual(retry, first);
      assert.match(retry!, /^port-[a-f0-9]{55}-[0-9a-f-]{36}$/);
    }).pipe(Effect.provide(layer));
  }),
);

const filing = {
  threadId: scope.thread.threadId,
  board: "work",
  title: "From a thread",
  body: "B",
};
const threadFiled: Act = () =>
  Effect.succeed({ readAt: "2026-11-28T00:00:00Z", body: { created: true, task } });
const environmentId = scope.environmentId;

it.effect(
  "files a person's draft through the same intake as the tool, stamped with the thread",
  () =>
    Effect.gen(function* () {
      const { calls, cards, layer } = yield* harness(threadFiled);
      yield* Effect.gen(function* () {
        const service = yield* BoardTasks.BoardThreadTasks;
        const tool = yield* service.request(scope, filing).pipe(Effect.forkChild);
        const { threadId, turnItemId } = yield* Queue.take(cards);
        yield* service.answer({ threadId, turnItemId, answer: "file" });
        yield* Fiber.join(tool);
        const filed = yield* service.fileThread(environmentId, filing);
        assert.deepStrictEqual(filed, { created: true, task });
        // The probe, the tool's filing, then the person's: one route, configuration and origin.
        const [toolCall, personCall] = calls.slice(1);
        const { requestId: toolRequest, ...toolBody } = bodyOf(toolCall!);
        const { requestId: personRequest, ...personBody } = bodyOf(personCall!);
        assert.deepStrictEqual(
          { ...personCall, body: personBody },
          { ...toolCall, body: toolBody },
        );
        assert.deepInclude(personBody, { origin, key, title: "From a thread", body: "B" });
        assert.notStrictEqual(personRequest, toolRequest);
        assert.match(String(personRequest), /^thread-[a-f0-9]{64}$/);
        // Filing the thread on the board again is the same request, so the engine replays it.
        yield* service.fileThread(environmentId, { ...filing, title: "Edited" });
        assert.strictEqual(bodyOf(calls[3]!).requestId, personRequest);
      }).pipe(Effect.provide(layer));
    }),
);

/**
 * The engine's thread intake as thread-tasks.mjs keeps it: one receipt per request ID, replayed
 * only with the fields it was filed with, refused 409 with others, and 410 once discarded.
 */
function fakeIntake() {
  const receipts = new Map<string, { fields: string; task: string }>();
  const tasks = new Map<string, { id: string; number: number; title: string; body: string }>();
  let next = 20;
  const act: Act = (input) =>
    Effect.suspend(() => {
      const { requestId, title, body } = input.body as Record<string, string>;
      const fields = JSON.stringify([title, body]);
      const kept = receipts.get(requestId!);
      const shown = (id: string, created: boolean) => {
        const { number } = tasks.get(id)!;
        return Effect.succeed({
          readAt: "2026-11-28T00:00:00Z",
          body: {
            created,
            task: { id, number, board: "work", team: "development", state: "draft", origin },
          },
        });
      };
      if (kept === undefined) {
        const number = next++;
        const id = `task-${number}`;
        tasks.set(id, { id, number, title: title!, body: body! });
        receipts.set(requestId!, { fields, task: id });
        return shown(id, true);
      }
      if (!tasks.has(kept.task)) return Effect.fail(refusal(410, "discarded", "gone"));
      if (kept.fields !== fields) return Effect.fail(refusal(409, "other fields", "conflict"));
      return shown(kept.task, false);
    });
  const read = (path: string) => {
    if (path.startsWith("/api/tasks?origin="))
      return [...tasks.values()].map(({ id, number }) => ({ id, number, set: "work", origin }));
    const task = tasks.get(decodeURIComponent(path.slice("/api/tasks/".length)));
    return task === undefined ? null : { ...task, lane: "draft" };
  };
  return { act, read, tasks };
}

it.effect("answers an edited refiling with the task its own receipt filed, never another", () =>
  Effect.gen(function* () {
    const engine = fakeIntake();
    const { calls, layer } = yield* harness(engine.act, undefined, false, engine.read);
    yield* Effect.gen(function* () {
      const service = yield* BoardTasks.BoardThreadTasks;
      // Another task from this thread, filed by the agent's tool, is listed before this one.
      engine.tasks.set("task-9", { id: "task-9", number: 9, title: "Tool's", body: "Other" });
      const first = yield* service.fileThread(environmentId, filing);
      assert.isTrue(first.created);
      const edited = yield* service.fileThread(environmentId, { ...filing, title: "Edited" });
      assert.deepStrictEqual(edited, { created: false, task: first.task });
      assert.strictEqual(engine.tasks.size, 2);
      // The edit was refused; the tool's task was asked under this request ID and refused too.
      const tried = calls.slice(1).map((call) => bodyOf(call).title);
      assert.includeMembers(tried, ["Edited", "From a thread"]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "files anew under the next request ID once the draft was discarded, then replays it",
  () =>
    Effect.gen(function* () {
      const engine = fakeIntake();
      const { calls, layer } = yield* harness(engine.act, undefined, false, engine.read);
      yield* Effect.gen(function* () {
        const service = yield* BoardTasks.BoardThreadTasks;
        const first = yield* service.fileThread(environmentId, filing);
        engine.tasks.delete(first.task.id);
        const again = yield* service.fileThread(environmentId, filing);
        assert.isTrue(again.created);
        assert.notStrictEqual(again.task.id, first.task.id);
        const replay = yield* service.fileThread(environmentId, filing);
        assert.deepStrictEqual(replay, { created: false, task: again.task });
        const ids = calls.map((call) => String(bodyOf(call).requestId));
        assert.match(ids[0]!, /^thread-[a-f0-9]{64}$/);
        assert.deepStrictEqual(ids.slice(1), [
          ids[0],
          `${ids[0]!.slice(0, 60)}-1`,
          ids[0],
          `${ids[0]!.slice(0, 60)}-1`,
        ]);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("refuses an edited refiling whose draft was itself edited since, filing nothing", () =>
  Effect.gen(function* () {
    const engine = fakeIntake();
    const { layer } = yield* harness(engine.act, undefined, false, engine.read);
    yield* Effect.gen(function* () {
      const service = yield* BoardTasks.BoardThreadTasks;
      const first = yield* service.fileThread(environmentId, filing);
      engine.tasks.set(first.task.id, {
        ...engine.tasks.get(first.task.id)!,
        body: "Changed on the board",
      });
      const error = yield* Effect.flip(
        service.fileThread(environmentId, { ...filing, title: "Edited" }),
      );
      assert.strictEqual(error.code, "invalid_request");
      assert.strictEqual(engine.tasks.size, 1);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("refuses a reserved board, a board task's own thread, or an unknown thread", () =>
  Effect.gen(function* () {
    const { calls, layer } = yield* harness(threadFiled);
    yield* Effect.gen(function* () {
      const service = yield* BoardTasks.BoardThreadTasks;
      for (const input of [
        { ...filing, board: "unsorted" },
        { ...filing, threadId: ThreadId.make("board-task:work:task-1") },
        { ...filing, threadId: ThreadId.make("thread:missing") },
      ]) {
        const error = yield* Effect.flip(service.fileThread(environmentId, input));
        assert.strictEqual(error.code, "invalid_request");
      }
      assert.deepStrictEqual(calls, []);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "sends trusted starts with the verified origin and stable receipt, without a File card",
  () =>
    Effect.gen(function* () {
      const { calls, cards, layer } = yield* harness(() =>
        Effect.succeed({
          body: { created: true, task: { ...task, state: "intake" } },
          readAt: "2026-11-27T12:00:00Z",
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* BoardTasks.BoardThreadTasks;
        for (let i = 0; i < 2; i++) {
          const result = yield* service.request(scope, { ...draft, start: true });
          assert.strictEqual(result.status, "filed");
        }
        assert.strictEqual(calls.length, 2);
        assert.strictEqual(calls[0]?.path, "/api/boards/work/trusted-tasks");
        assert.deepStrictEqual(calls[0]?.body, calls[1]?.body);
        assert.deepInclude(calls[0]!.body, { origin });
        assert.strictEqual(yield* Queue.size(cards), 0);
        const limited = yield* Effect.flip(
          service.request({ ...scope, runtimeModeCeiling: "auto" }, { ...draft, start: true }),
        );
        assert.strictEqual(limited.code, "invalid_request");
        const unknown = yield* Effect.flip(
          service.request(
            { ...scope, thread: { ...scope.thread, deliveryOriginUnknown: true } },
            { ...draft, start: true },
          ),
        );
        assert.strictEqual(unknown.code, "invalid_request");
        assert.strictEqual(calls.length, 2);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("refuses supervised starts before any engine write", () =>
  Effect.gen(function* () {
    const { calls, layer } = yield* harness(undefined, undefined, false, null, "approval-required");
    yield* Effect.gen(function* () {
      const service = yield* BoardTasks.BoardThreadTasks;
      const error = yield* Effect.flip(service.request(scope, { ...draft, start: true }));
      assert.strictEqual(error.code, "invalid_request");
      assert.strictEqual(calls.length, 0);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("never retries a denied start as an ordinary draft", () =>
  Effect.gen(function* () {
    const { calls, cards, layer } = yield* harness(() =>
      Effect.fail(refusal(403, "No grant", "not-trusted")),
    );
    yield* Effect.gen(function* () {
      const service = yield* BoardTasks.BoardThreadTasks;
      const error = yield* Effect.flip(service.request(scope, { ...draft, start: true }));
      assert.strictEqual(error.message, "No grant");
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(yield* Queue.size(cards), 0);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("only starts routed work with the requested delivery receipt", () =>
  Effect.gen(function* () {
    let returned: string | undefined;
    const { calls, cards, layer } = yield* harness(() =>
      Effect.succeed({
        body: { created: true, task: { ...task, state: "intake" }, route: returned },
        readAt: "2026-11-27T12:00:00Z",
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* BoardTasks.BoardThreadTasks;
      const routed = { ...draft, route: "qa" };
      yield* Effect.flip(service.request(scope, routed));
      assert.strictEqual(calls.length, 0);
      const start = () => service.request(scope, { ...routed, start: true });
      yield* Effect.flip(start());
      returned = "production";
      yield* Effect.flip(start());
      returned = "qa";
      const result = yield* start();
      assert.strictEqual(result.status, "filed");
      assert.strictEqual(calls[0]?.path, "/api/boards/work/trusted-delivery-tasks");
      assert.deepInclude(calls[0]!.body, { route: "qa", origin });
      assert.deepStrictEqual(calls[0]?.body, calls[2]?.body);
      assert.strictEqual(yield* Queue.size(cards), 0);
    }).pipe(Effect.provide(layer));
  }),
);
