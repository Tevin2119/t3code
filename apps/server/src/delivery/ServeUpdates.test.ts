import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type CheckoutUpdateState,
  DeliveryEngineControlInput,
  DeliveryEngineLifecycleInput,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Fiber from "effect/Fiber";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CheckoutUpdate from "../checkoutUpdate/CheckoutUpdate.ts";
import * as ServerConfig from "../config.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BoardAgentTools from "./BoardAgentTools.ts";
import { agentEngine, agentEngineHttp, type AgentEngine } from "./boardAgentEngine.testkit.ts";
import * as DeliveryService from "./DeliveryService.ts";
import { ServeUpdates, callerOf, layer } from "./ServeUpdates.ts";

const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("env-here"),
  requestNamespace: "session",
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  thread: {
    threadId: ThreadId.make("thread-owner"),
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  },
  client: undefined,
};
const linked: McpInvocationScope = {
  ...scope,
  thread: undefined,
  client: { sessionId: "s", label: "Peer", access: "full-access", linked: true },
};

const isLifecycleInput = Schema.is(DeliveryEngineLifecycleInput);
const isEngineControlInput = Schema.is(DeliveryEngineControlInput);
const owner = callerOf(scope);
const RUNNING = "1".repeat(40);
const OFFERED = "2".repeat(40);
const checkoutState = (available: boolean): CheckoutUpdateState => ({
  running: { commit: RUNNING, subject: "the running commit" },
  available: available ? { commit: OFFERED, subject: "fix(web): faster board", behind: 2 } : null,
  phase: "idle",
  message: null,
  checkedAt: "2026-12-02T10:00:00.000Z",
  checkProblem: null,
  lastOutcome: null,
});

interface CheckoutRecord {
  checks: number;
  starts: number;
  expected?: string;
  /** The supervisor's answer to an approved update. */
  answer?: { accepted: boolean; reason: string | null };
  /** Whether a check finishes; one that never does leaves `checkedAt` as it was. */
  checkFinishes?: boolean;
  /** A problem the next check reports. */
  checkProblem?: string;
}

/** The supervisor's end: a check stamps a new `checkedAt`; an approved update is answered. */
const fakeCheckout = (initial: CheckoutUpdateState, record: CheckoutRecord) =>
  Layer.effect(
    CheckoutUpdate.CheckoutUpdate,
    Effect.gen(function* () {
      const state = yield* SubscriptionRef.make(initial);
      return CheckoutUpdate.CheckoutUpdate.of({
        states: SubscriptionRef.changes(state),
        check: SubscriptionRef.update(state, (current): CheckoutUpdateState => {
          record.checks += 1;
          if (record.checkFinishes === false) return { ...current, phase: "checking" };
          return {
            ...current,
            checkedAt: `2026-12-02T10:0${record.checks}:00.000Z`,
            checkProblem: record.checkProblem ?? null,
          };
        }),
        start: Effect.sync(() => void (record.starts += 1)),
        startExpected: (commit) =>
          Effect.sync(() => {
            record.expected = commit;
            const answer = record.answer ?? { accepted: true, reason: null };
            if (answer.accepted) record.starts += 1;
            return answer;
          }),
      });
    }),
  );

const versions = (updateAvailable: boolean, channel = "main") => ({
  channel,
  running: { branch: "main", commit: RUNNING, changed: false },
  installed: { branch: "main", commit: RUNNING, changed: false },
  available: { commit: OFFERED, at: "2026-12-02T09:00:00.000Z" },
  updateAvailable,
  restartRequired: false,
  deferred: false,
  managed: true,
  pinned: false,
  problem: null,
  update: null,
});

const run = <A, E>(
  engine: AgentEngine,
  effect: Effect.Effect<A, E, ServeUpdates | DeliveryService.DeliveryService>,
  checkout: { state: CheckoutUpdateState; record: CheckoutRecord } = {
    state: checkoutState(true),
    record: { checks: 0, starts: 0 },
  },
) =>
  effect.pipe(
    Effect.provide(
      layer.pipe(
        Layer.provideMerge(BoardAgentTools.layer),
        Layer.provideMerge(fakeCheckout(checkout.state, checkout.record)),
        Layer.provideMerge(Layer.fresh(DeliveryService.layer(deriveProviderInstanceConfigMap))),
        Layer.provideMerge(SecureRandom.layerWebCrypto),
        Layer.provideMerge(
          ServerSecretStore.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
        ),
        Layer.provideMerge(Layer.succeed(HostProcess.Environment, {})),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "serve-updates-" })),
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(
          ServerSettings.layerTest({
            delivery: { enabled: true, engineUrl: "http://127.0.0.1:4320" },
          }),
        ),
        Layer.provideMerge(agentEngineHttp(engine)),
      ),
    ),
    Effect.scoped,
  );

it.effect("a T3 update previews current and offered commits, then starts on its confirm", () => {
  const record: CheckoutRecord = { checks: 0, starts: 0 };
  return run(
    agentEngine(),
    Effect.gen(function* () {
      const serve = yield* ServeUpdates;
      const preview = yield* serve.serve(owner, { action: "t3-update" });
      assert.include(preview, { state: "preview", running: RUNNING, offered: OFFERED });
      assert.include(preview.note, "running turns continue afterwards");
      assert.equal(record.checks, 1);
      assert.equal(record.starts, 0);
      const token = preview.dryRunToken ?? undefined;
      assert.isDefined(token);

      const unnamed = yield* Effect.flip(
        serve.serve(owner, { action: "t3-update", confirm: true, dryRunToken: token }),
      );
      assert.include(unnamed.detail, "approving person's name");
      const machine = yield* Effect.flip(
        serve.serve(owner, { action: "t3-update", confirm: true, dryRunToken: token, by: "agent" }),
      );
      assert.include(machine.detail, "approving person's name");
      // Another action's confirm cannot spend this preview.
      const crossed = yield* Effect.flip(
        serve.serve(owner, {
          action: "engine-update",
          confirm: true,
          dryRunToken: token,
          by: "Sam",
        }),
      );
      assert.equal(crossed.reason, "invalid");
      assert.equal(record.starts, 0);

      const again = yield* serve.serve(owner, { action: "t3-update" });
      const accepted = yield* serve.serve(owner, {
        action: "t3-update",
        confirm: true,
        dryRunToken: again.dryRunToken ?? undefined,
        by: "Sam",
      });
      assert.include(accepted, { state: "accepted", running: RUNNING, offered: OFFERED });
      assert.include(accepted.note, "not finished");
      assert.include(accepted.note, "Running turns continue afterwards");
      assert.equal(record.starts, 1);
      const reused = yield* Effect.flip(
        serve.serve(owner, {
          action: "t3-update",
          confirm: true,
          dryRunToken: again.dryRunToken ?? undefined,
          by: "Sam",
        }),
      );
      assert.include(reused.detail, "unknown or expired");
      assert.equal(record.starts, 1);
    }),
    { state: checkoutState(true), record },
  );
});

it.effect("a T3 server on the newest commit offers nothing to confirm", () =>
  run(
    agentEngine(),
    Effect.gen(function* () {
      const result = yield* (yield* ServeUpdates).serve(owner, { action: "t3-update" });
      assert.include(result, { state: "current", running: RUNNING, offered: null });
      assert.isNull(result.dryRunToken);
    }),
    { state: checkoutState(false), record: { checks: 0, starts: 0 } },
  ),
);

it.effect("an engine update needs the saved key, previews, and installs the offered commit", () => {
  const engine = agentEngine();
  engine.health.versions = versions(true);
  return run(
    engine,
    Effect.gen(function* () {
      const serve = yield* ServeUpdates;
      const delivery = yield* DeliveryService.DeliveryService;
      const noKey = yield* Effect.flip(serve.serve(owner, { action: "engine-update" }));
      assert.deepInclude(noKey, {
        reason: "refused",
        detail: DeliveryService.NO_BOARD_APPROVAL_KEY,
      });

      yield* delivery.setBoardApprovalKey(engine.key);
      const preview = yield* serve.serve(owner, { action: "engine-update" });
      assert.include(preview, { state: "preview", running: RUNNING, offered: OFFERED });
      assert.isEmpty(engine.writes);

      const accepted = yield* serve.serve(owner, {
        action: "engine-update",
        confirm: true,
        dryRunToken: preview.dryRunToken ?? undefined,
        by: "Sam",
      });
      assert.include(accepted, { state: "accepted", offered: OFFERED });
      assert.deepEqual(engine.writes.at(-1), {
        path: "/api/engine/update",
        body: { key: engine.key, commit: OFFERED, channel: "main" },
      });
      assert.notInclude(JSON.stringify(accepted), engine.key);

      engine.health.versions = versions(false);
      const current = yield* serve.serve(owner, { action: "engine-update" });
      assert.include(current, { state: "current", offered: null });
    }),
  );
});

it.effect("a wrong saved key comes back as the fixed keyed refusal", () => {
  const engine = agentEngine();
  engine.addBoard("work");
  engine.health.versions = versions(true);
  return run(
    engine,
    Effect.gen(function* () {
      const serve = yield* ServeUpdates;
      const delivery = yield* DeliveryService.DeliveryService;
      yield* delivery.setBoardApprovalKey("an old passphrase");
      const update = yield* serve.serve(owner, { action: "engine-update" });
      const wrongUpdate = yield* Effect.flip(
        serve.serve(owner, {
          action: "engine-update",
          confirm: true,
          dryRunToken: update.dryRunToken ?? undefined,
          by: "Sam",
        }),
      );
      assert.deepInclude(wrongUpdate, {
        reason: "refused",
        detail: DeliveryService.keyedRefusal(403),
      });

      const mode = yield* serve.serve(owner, { action: "execution", board: "work", mode: "t3" });
      const wrongMode = yield* Effect.flip(
        serve.serve(owner, {
          action: "execution",
          board: "work",
          mode: "t3",
          confirm: true,
          dryRunToken: mode.dryRunToken ?? undefined,
          by: "Sam",
        }),
      );
      assert.deepInclude(wrongMode, {
        reason: "refused",
        detail: DeliveryService.keyedRefusal(403),
      });
      assert.notInclude(JSON.stringify([wrongUpdate, wrongMode]), "an old passphrase");
      assert.isFalse(engine.execution.has("work"));
    }),
  );
});

it.effect(
  "a board's execution mode reads, validates, previews and saves with the saved key",
  () => {
    const engine = agentEngine();
    engine.addBoard("work");
    return run(
      engine,
      Effect.gen(function* () {
        const serve = yield* ServeUpdates;
        const delivery = yield* DeliveryService.DeliveryService;
        yield* delivery.setBoardApprovalKey(engine.key);

        // Engines without the read route report no mode rather than a guessed one.
        const unreported = yield* serve.serve(owner, { action: "execution", board: "work" });
        assert.include(unreported, { state: "read", board: "work", mode: null });

        const unknown = yield* Effect.flip(
          serve.serve(owner, { action: "execution", board: "elsewhere", mode: "t3" }),
        );
        assert.include(unknown.detail, "No board elsewhere");
        const noBoard = yield* Effect.flip(serve.serve(owner, { action: "execution", mode: "t3" }));
        assert.include(noBoard.detail, "Name the board");
        const badMode = yield* Effect.flip(
          serve.serve(owner, {
            action: "execution",
            board: "work",
            mode: "auto" as unknown as "t3",
          }),
        );
        assert.include(badMode.detail, "engine, t3 or lead");
        assert.isFalse(isLifecycleInput({ action: "execution", board: "work", mode: "auto" }));

        const preview = yield* serve.serve(owner, {
          action: "execution",
          board: "work",
          mode: "t3",
        });
        assert.include(preview, { state: "preview", board: "work", mode: "t3" });
        assert.isEmpty(engine.writes);
        const otherMode = yield* Effect.flip(
          serve.serve(owner, {
            action: "execution",
            board: "work",
            mode: "engine",
            confirm: true,
            dryRunToken: preview.dryRunToken ?? undefined,
            by: "Sam",
          }),
        );
        assert.include(otherMode.detail, "another mode");

        const again = yield* serve.serve(owner, { action: "execution", board: "work", mode: "t3" });
        const saved = yield* serve.serve(owner, {
          action: "execution",
          board: "work",
          mode: "t3",
          confirm: true,
          dryRunToken: again.dryRunToken ?? undefined,
          by: "  Sam   Lee ",
        });
        assert.include(saved, { state: "done", board: "work", mode: "t3" });
        assert.deepEqual(engine.writes.at(-1), {
          path: "/api/boards/work/execution",
          body: { mode: "t3", by: "Sam Lee", key: engine.key },
        });

        engine.executionRead.enabled = true;
        const read = yield* serve.serve(owner, { action: "execution", board: "work" });
        assert.include(read, { state: "read", mode: "t3" });
        const same = yield* serve.serve(owner, { action: "execution", board: "work", mode: "t3" });
        assert.include(same, { state: "current", mode: "t3" });
        assert.isNull(same.dryRunToken);
      }),
    );
  },
);

const wsCaller = { namespace: "ws:session", linked: false };
const NOT_ADVERTISED = "does not advertise lead execution";
const NOT_READ = "could not be read";

it.effect(
  "lead is refused with a reason unless health advertises it, and nothing is written",
  () => {
    const engine = agentEngine();
    engine.addBoard("work");
    return run(
      engine,
      Effect.gen(function* () {
        const serve = yield* ServeUpdates;
        const delivery = yield* DeliveryService.DeliveryService;
        yield* delivery.setBoardApprovalKey(engine.key);
        const cases: ReadonlyArray<{ capabilities?: unknown; status?: number; why: string }> = [
          { why: NOT_ADVERTISED },
          { capabilities: null, why: NOT_ADVERTISED },
          { capabilities: { launcherLifecycle: true, mainCheck: true }, why: NOT_ADVERTISED },
          { capabilities: { launcherLifecycle: true, leadExecution: false }, why: NOT_ADVERTISED },
          { capabilities: { launcherLifecycle: true, leadExecution: "true" }, why: NOT_ADVERTISED },
          { capabilities: { launcherLifecycle: true, leadExecution: 1 }, why: NOT_ADVERTISED },
          { capabilities: { leadExecution: true }, status: 500, why: NOT_READ },
        ];
        for (const entry of cases) {
          engine.health.capabilities = entry.capabilities;
          engine.health.status = entry.status ?? 200;
          for (const caller of [owner, wsCaller]) {
            const refused = yield* Effect.flip(
              serve.serve(caller, { action: "execution", board: "work", mode: "lead" }),
            );
            assert.equal(refused.reason, "refused");
            assert.include(refused.detail, entry.why);
          }
        }
        // A board already saved as lead is not answered "Already set." once support is gone.
        engine.health.status = 200;
        engine.health.capabilities = { launcherLifecycle: true };
        engine.execution.set("work", {
          mode: "lead",
          by: "Sam",
          since: "2026-12-01T00:00:00.000Z",
        });
        engine.executionRead.enabled = true;
        const already = yield* Effect.flip(
          serve.serve(owner, { action: "execution", board: "work", mode: "lead" }),
        );
        assert.include(already.detail, NOT_ADVERTISED);
        assert.isEmpty(engine.executionWrites);
        assert.isEmpty(engine.writes);
      }),
    );
  },
);

it.effect("an engine that never answers its health read is treated as not supporting lead", () => {
  const engine = agentEngine();
  engine.addBoard("work");
  engine.health.hang = true;
  return run(
    engine,
    Effect.gen(function* () {
      const serve = yield* ServeUpdates;
      const delivery = yield* DeliveryService.DeliveryService;
      yield* delivery.setBoardApprovalKey(engine.key);
      const pending = yield* serve
        .serve(owner, { action: "execution", board: "work", mode: "lead" })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("5 seconds");
      const refused = yield* Fiber.join(pending);
      assert.equal(refused.reason, "refused");
      assert.include(refused.detail, NOT_READ);
      assert.isAbove(engine.health.reads, 0);
      assert.isEmpty(engine.executionWrites);
    }),
  );
});

it.effect(
  "on an engine advertising lead, a confirmed lead saves with one PUT and reads back as lead",
  () => {
    const engine = agentEngine();
    engine.addBoard("work");
    engine.addBoard("home");
    engine.health.capabilities = { launcherLifecycle: true, leadExecution: true };
    return run(
      engine,
      Effect.gen(function* () {
        const serve = yield* ServeUpdates;
        const delivery = yield* DeliveryService.DeliveryService;
        yield* delivery.setBoardApprovalKey(engine.key);
        for (const [caller, board] of [
          [owner, "work"],
          [wsCaller, "home"],
        ] as const) {
          const preview = yield* serve.serve(caller, { action: "execution", board, mode: "lead" });
          assert.include(preview, { state: "preview", board, mode: "lead" });
          assert.isEmpty(engine.executionWrites);
          const saved = yield* serve.serve(caller, {
            action: "execution",
            board,
            mode: "lead",
            confirm: true,
            dryRunToken: preview.dryRunToken ?? undefined,
            by: "Sam",
          });
          assert.include(saved, { state: "done", board, mode: "lead" });
          assert.deepEqual(engine.executionWrites.splice(0), [
            {
              method: "PUT",
              path: `/api/boards/${board}/execution`,
              body: { mode: "lead", by: "Sam", key: engine.key },
            },
          ]);
        }
        engine.executionRead.enabled = true;
        const read = yield* serve.serve(owner, { action: "execution", board: "work" });
        assert.include(read, { state: "read", mode: "lead" });
        assert.include(read.note, "a lead");
        assert.notInclude(read.note, "defaults to engine");

        // Withdrawn support never strands a lead board: engine and t3 switch without a health read.
        engine.health.capabilities = { launcherLifecycle: true, leadExecution: false };
        const reads = engine.health.reads;
        for (const mode of ["engine", "t3"] as const) {
          const preview = yield* serve.serve(owner, { action: "execution", board: "work", mode });
          const saved = yield* serve.serve(owner, {
            action: "execution",
            board: "work",
            mode,
            confirm: true,
            dryRunToken: preview.dryRunToken ?? undefined,
            by: "Sam",
          });
          assert.include(saved, { state: "done", mode });
        }
        yield* serve.serve(owner, { action: "execution", board: "work" });
        assert.equal(engine.health.reads, reads, "engine, t3 and a read ask nothing of health");
        assert.deepEqual(
          engine.executionWrites.map((write) => write.body.mode),
          ["engine", "t3"],
        );
      }),
    );
  },
);

it.effect(
  "lead withdrawn between preview and confirm refuses the confirm and writes nothing",
  () => {
    const engine = agentEngine();
    engine.addBoard("work");
    engine.health.capabilities = { launcherLifecycle: true, leadExecution: true };
    return run(
      engine,
      Effect.gen(function* () {
        const serve = yield* ServeUpdates;
        const delivery = yield* DeliveryService.DeliveryService;
        yield* delivery.setBoardApprovalKey(engine.key);
        const preview = yield* serve.serve(owner, {
          action: "execution",
          board: "work",
          mode: "lead",
        });
        assert.include(preview, { state: "preview", mode: "lead" });
        engine.health.capabilities = { launcherLifecycle: true };
        const refused = yield* Effect.flip(
          serve.serve(owner, {
            action: "execution",
            board: "work",
            mode: "lead",
            confirm: true,
            dryRunToken: preview.dryRunToken ?? undefined,
            by: "Sam",
          }),
        );
        assert.equal(refused.reason, "refused");
        assert.include(refused.detail, NOT_ADVERTISED);
        assert.isEmpty(engine.executionWrites);
        assert.isFalse(engine.execution.has("work"));
      }),
    );
  },
);

it.effect("a linked caller is refused every serving control and reaches nothing", () => {
  const engine = agentEngine();
  engine.addBoard("work");
  engine.health.versions = versions(true);
  const record: CheckoutRecord = { checks: 0, starts: 0 };
  return run(
    engine,
    Effect.gen(function* () {
      const serve = yield* ServeUpdates;
      const delivery = yield* DeliveryService.DeliveryService;
      yield* delivery.setBoardApprovalKey(engine.key);
      for (const input of [
        { action: "t3-update" },
        { action: "t3-update", confirm: true, dryRunToken: "dry-x", by: "Sam" },
        { action: "engine-update" },
        { action: "execution", board: "work" },
        { action: "execution", board: "work", mode: "t3" },
        { action: "execution", board: "work", mode: "lead" },
      ] as const) {
        const refused = yield* Effect.flip(serve.serve(callerOf(linked), input));
        assert.equal(refused.reason, "refused");
        assert.include(refused.detail, "Only this environment's owner");
      }
      assert.deepEqual(record, { checks: 0, starts: 0 });
      assert.isEmpty(engine.writes);
      assert.equal(engine.keyChecks.most, 0);
      assert.equal(engine.health.reads, 0);
    }),
    { state: checkoutState(true), record },
  );
});

it.effect(
  "a confirmed T3 update sends the approved commit and reports the supervisor's answer",
  () => {
    const record: CheckoutRecord = {
      checks: 0,
      starts: 0,
      answer: { accepted: false, reason: "A check or an update is already under way." },
    };
    return run(
      agentEngine(),
      Effect.gen(function* () {
        const serve = yield* ServeUpdates;
        const confirm = (token: string | null) =>
          serve.serve(owner, {
            action: "t3-update",
            confirm: true,
            dryRunToken: token ?? undefined,
            by: "Sam",
          });
        const first = yield* serve.serve(owner, { action: "t3-update" });
        const refusedUpdate = yield* Effect.flip(confirm(first.dryRunToken));
        assert.equal(record.expected, OFFERED);
        assert.deepInclude(refusedUpdate, {
          reason: "refused",
          detail: "A check or an update is already under way.",
        });
        assert.equal(record.starts, 0);

        record.answer = { accepted: true, reason: null };
        const second = yield* serve.serve(owner, { action: "t3-update" });
        const accepted = yield* confirm(second.dryRunToken);
        assert.include(accepted, { state: "accepted", offered: OFFERED });
        assert.equal(record.starts, 1);
      }),
      { state: checkoutState(true), record },
    );
  },
);

it.effect("a failed check is refused, never read as current or previewed", () => {
  const record: CheckoutRecord = {
    checks: 0,
    starts: 0,
    checkProblem: "Could not check origin/master",
  };
  return run(
    agentEngine(),
    Effect.gen(function* () {
      const serve = yield* ServeUpdates;
      const failed = yield* Effect.flip(serve.serve(owner, { action: "t3-update" }));
      assert.deepInclude(failed, { reason: "refused" });
      assert.include(failed.detail, "Could not check origin/master");
    }),
    { state: checkoutState(true), record },
  );
});

it.effect("a check that does not finish is refused rather than answered from old state", () => {
  const record: CheckoutRecord = { checks: 0, starts: 0, checkFinishes: false };
  return run(
    agentEngine(),
    Effect.gen(function* () {
      const serve = yield* ServeUpdates;
      const pending = yield* serve
        .serve(owner, { action: "t3-update" })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 minute");
      const failed = yield* Fiber.join(pending);
      assert.deepInclude(failed, { reason: "refused" });
      assert.include(failed.detail, "did not finish");
    }),
    { state: checkoutState(true), record },
  );
});

it.effect("an engine update confirm is bound to the channel as well as the commit", () => {
  const engine = agentEngine();
  engine.health.versions = versions(true, "main");
  return run(
    engine,
    Effect.gen(function* () {
      const serve = yield* ServeUpdates;
      yield* (yield* DeliveryService.DeliveryService).setBoardApprovalKey(engine.key);
      const preview = yield* serve.serve(owner, { action: "engine-update" });
      engine.health.versions = versions(true, "qa");
      const changed = yield* Effect.flip(
        serve.serve(owner, {
          action: "engine-update",
          confirm: true,
          dryRunToken: preview.dryRunToken ?? undefined,
          by: "Sam",
        }),
      );
      assert.include(changed.detail, "changed since the preview");
      assert.isEmpty(engine.writes);
    }),
  );
});

it("board execution has no write path outside the preview and confirm", () => {
  assert.isFalse(
    isEngineControlInput({ action: "execution", board: "work", mode: "t3", by: "Sam" }),
  );
});
