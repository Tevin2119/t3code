import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type CheckoutUpdateState,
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
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CheckoutUpdate from "../checkoutUpdate/CheckoutUpdate.ts";
import * as ServerConfig from "../config.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BoardAgentTools from "./BoardAgentTools.ts";
import { agentEngine, agentEngineHttp, type AgentEngine } from "./boardAgentEngine.testkit.ts";
import * as DeliveryService from "./DeliveryService.ts";
import { ServeUpdates, layer } from "./ServeUpdates.ts";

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
const RUNNING = "1".repeat(40);
const OFFERED = "2".repeat(40);
const checkoutState = (available: boolean): CheckoutUpdateState => ({
  running: { commit: RUNNING, subject: "the running commit" },
  available: available ? { commit: OFFERED, subject: "fix(web): faster board", behind: 2 } : null,
  phase: "idle",
  message: null,
  checkedAt: "2026-12-02T10:00:00.000Z",
  lastOutcome: null,
});

/** The supervisor's end: a check stamps a new `checkedAt`; a start is only counted. */
const fakeCheckout = (initial: CheckoutUpdateState, record: { checks: number; starts: number }) =>
  Layer.effect(
    CheckoutUpdate.CheckoutUpdate,
    Effect.gen(function* () {
      const state = yield* SubscriptionRef.make(initial);
      return CheckoutUpdate.CheckoutUpdate.of({
        states: SubscriptionRef.changes(state),
        check: SubscriptionRef.update(state, (current) => {
          record.checks += 1;
          return { ...current, checkedAt: `2026-12-02T10:0${record.checks}:00.000Z` };
        }),
        start: Effect.sync(() => void (record.starts += 1)),
      });
    }),
  );

const versions = (updateAvailable: boolean) => ({
  channel: "main",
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
  checkout = { state: checkoutState(true), record: { checks: 0, starts: 0 } },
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
  const record = { checks: 0, starts: 0 };
  return run(
    agentEngine(),
    Effect.gen(function* () {
      const serve = yield* ServeUpdates;
      const preview = yield* serve.serve(scope, { action: "t3-update" });
      assert.include(preview, { state: "preview", running: RUNNING, offered: OFFERED });
      assert.include(preview.note, "running turns continue afterwards");
      assert.equal(record.checks, 1);
      assert.equal(record.starts, 0);
      const token = preview.dryRunToken ?? undefined;
      assert.isDefined(token);

      const unnamed = yield* Effect.flip(
        serve.serve(scope, { action: "t3-update", confirm: true, dryRunToken: token }),
      );
      assert.include(unnamed.detail, "approving person's name");
      const machine = yield* Effect.flip(
        serve.serve(scope, { action: "t3-update", confirm: true, dryRunToken: token, by: "agent" }),
      );
      assert.include(machine.detail, "approving person's name");
      // Another action's confirm cannot spend this preview.
      const crossed = yield* Effect.flip(
        serve.serve(scope, {
          action: "engine-update",
          confirm: true,
          dryRunToken: token,
          by: "Sam",
        }),
      );
      assert.equal(crossed.reason, "invalid");
      assert.equal(record.starts, 0);

      const again = yield* serve.serve(scope, { action: "t3-update" });
      const accepted = yield* serve.serve(scope, {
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
        serve.serve(scope, {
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
      const result = yield* (yield* ServeUpdates).serve(scope, { action: "t3-update" });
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
      const noKey = yield* Effect.flip(serve.serve(scope, { action: "engine-update" }));
      assert.deepInclude(noKey, {
        reason: "refused",
        detail: DeliveryService.NO_BOARD_APPROVAL_KEY,
      });

      yield* delivery.setBoardApprovalKey(engine.key);
      const preview = yield* serve.serve(scope, { action: "engine-update" });
      assert.include(preview, { state: "preview", running: RUNNING, offered: OFFERED });
      assert.isEmpty(engine.writes);

      const accepted = yield* serve.serve(scope, {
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
      const current = yield* serve.serve(scope, { action: "engine-update" });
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
      const update = yield* serve.serve(scope, { action: "engine-update" });
      const wrongUpdate = yield* Effect.flip(
        serve.serve(scope, {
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

      const mode = yield* serve.serve(scope, { action: "execution", board: "work", mode: "t3" });
      const wrongMode = yield* Effect.flip(
        serve.serve(scope, {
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
        const unreported = yield* serve.serve(scope, { action: "execution", board: "work" });
        assert.include(unreported, { state: "read", board: "work", mode: null });

        const unknown = yield* Effect.flip(
          serve.serve(scope, { action: "execution", board: "elsewhere", mode: "t3" }),
        );
        assert.include(unknown.detail, "No board elsewhere");
        const noBoard = yield* Effect.flip(serve.serve(scope, { action: "execution", mode: "t3" }));
        assert.include(noBoard.detail, "Name the board");
        const badMode = yield* Effect.flip(
          serve.serve(scope, {
            action: "execution",
            board: "work",
            mode: "auto" as unknown as "t3",
          }),
        );
        assert.include(badMode.detail, "engine or t3");
        assert.isFalse(isLifecycleInput({ action: "execution", board: "work", mode: "auto" }));

        const preview = yield* serve.serve(scope, {
          action: "execution",
          board: "work",
          mode: "t3",
        });
        assert.include(preview, { state: "preview", board: "work", mode: "t3" });
        assert.isEmpty(engine.writes);
        const otherMode = yield* Effect.flip(
          serve.serve(scope, {
            action: "execution",
            board: "work",
            mode: "engine",
            confirm: true,
            dryRunToken: preview.dryRunToken ?? undefined,
            by: "Sam",
          }),
        );
        assert.include(otherMode.detail, "another mode");

        const again = yield* serve.serve(scope, { action: "execution", board: "work", mode: "t3" });
        const saved = yield* serve.serve(scope, {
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
        const read = yield* serve.serve(scope, { action: "execution", board: "work" });
        assert.include(read, { state: "read", mode: "t3" });
        const same = yield* serve.serve(scope, { action: "execution", board: "work", mode: "t3" });
        assert.include(same, { state: "current", mode: "t3" });
        assert.isNull(same.dryRunToken);
      }),
    );
  },
);

it.effect("a linked caller is refused every serving control and reaches nothing", () => {
  const engine = agentEngine();
  engine.addBoard("work");
  engine.health.versions = versions(true);
  const record = { checks: 0, starts: 0 };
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
      ] as const) {
        const refused = yield* Effect.flip(serve.serve(linked, input));
        assert.equal(refused.reason, "refused");
        assert.include(refused.detail, "Only this environment's owner");
      }
      assert.deepEqual(record, { checks: 0, starts: 0 });
      assert.isEmpty(engine.writes);
      assert.equal(engine.keyChecks.most, 0);
    }),
    { state: checkoutState(true), record },
  );
});
