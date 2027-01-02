import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as EffectAcpErrors from "effect-acp/errors";
import { forkModelSelection, withNativeTurnReceipt } from "./ForkAcpAdapter.ts";

const start = () =>
  Effect.succeed({
    sessionId: "native-session",
    initializeResult: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
    sessionSetupResult: { sessionId: "native-session" },
    modelConfigId: undefined,
  });
const session = { level: "high", levels: ["low", "high"] };
const prompt = { prompt: [{ type: "text" as const, text: "Do the requested work." }] };

it.effect("a successful ACP stop reason cannot hide a failed native turn receipt", () =>
  Effect.gen(function* () {
    const native = yield* AcpSessionRuntime.AcpSessionRuntime;
    const runtime = withNativeTurnReceipt(native, {
      turnEnd: () => Effect.succeed({ endedWell: false, why: "The inference call failed." }),
    });
    yield* runtime.start();
    const result = yield* runtime.prompt(prompt).pipe(Effect.result);
    if (result._tag !== "Failure")
      return assert.fail("The failed native turn was marked complete.");
    assert.strictEqual(result.failure._tag, "AcpTransportError");
  }).pipe(
    Effect.provide(
      Layer.mock(AcpSessionRuntime.AcpSessionRuntime)({
        start,
        prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
      }),
    ),
  ),
);

it.effect(
  "native receipt checks use the pre-prompt turn count and preserve verified completion",
  () =>
    Effect.gen(function* () {
      const native = yield* AcpSessionRuntime.AcpSessionRuntime;
      const runtime = withNativeTurnReceipt(native, {
        countTurnEnds: () => Effect.succeed(4),
        turnEnd: (sessionId, before) => {
          assert.strictEqual(sessionId, "native-session");
          assert.strictEqual(before, 4);
          return Effect.succeed({ endedWell: true, why: undefined });
        },
      });
      yield* runtime.start();
      assert.deepEqual(yield* runtime.prompt(prompt), { stopReason: "end_turn" });
    }).pipe(
      Effect.provide(
        Layer.mock(AcpSessionRuntime.AcpSessionRuntime)({
          start,
          prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
        }),
      ),
    ),
);

it.effect("an interrupted native prompt stays cancelled without consulting a success receipt", () =>
  Effect.gen(function* () {
    const native = yield* AcpSessionRuntime.AcpSessionRuntime;
    const runtime = withNativeTurnReceipt(native, {
      turnEnd: () => Effect.die("Cancelled prompts must not be checked for successful completion."),
    });
    yield* runtime.start();
    assert.deepEqual(yield* runtime.prompt(prompt), { stopReason: "cancelled" });
  }).pipe(
    Effect.provide(
      Layer.mock(AcpSessionRuntime.AcpSessionRuntime)({
        start,
        prompt: () => Effect.succeed({ stopReason: "cancelled" as const }),
      }),
    ),
  ),
);

it.effect("a Hermes session already on the picked model is not asked to switch to it", () =>
  Effect.gen(function* () {
    const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
    const select = (currentModelId: string) =>
      forkModelSelection("hermes")({
        runtime,
        startResult: {
          sessionId: "native-session",
          initializeResult: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
          sessionSetupResult: {
            sessionId: "native-session",
            models: { currentModelId, availableModels: [] },
          },
          modelConfigId: undefined,
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("hermes"),
          model: "deepseek:deepseek-v4-flash",
        },
      }).pipe(Effect.result);
    assert.strictEqual((yield* select("deepseek:deepseek-v4-flash"))._tag, "Success");
    // Another model still goes to the harness, whose refusal is kept.
    assert.strictEqual((yield* select("deepseek:deepseek-v4-pro"))._tag, "Failure");
  }).pipe(
    Effect.provide(
      Layer.mock(AcpSessionRuntime.AcpSessionRuntime)({
        getConfigOptions: Effect.succeed([]),
        setSessionModel: () =>
          Effect.fail(
            new EffectAcpErrors.AcpTransportError({ detail: "refused", cause: undefined }),
          ),
      }),
    ),
  ),
);

it.effect("a DeepSeek session is set to low reasoning unless a person picked a level", () =>
  Effect.gen(function* () {
    const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
    const select = (reasoning?: string) =>
      forkModelSelection("deepseek")({
        runtime,
        startResult: {
          sessionId: "native-session",
          initializeResult: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
          sessionSetupResult: { sessionId: "native-session" },
          modelConfigId: undefined,
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("deepseek"),
          model: "deepseek-v4-flash",
          ...(reasoning ? { options: [{ id: "reasoning_effort", value: reasoning }] } : {}),
        },
      }).pipe(Effect.result);

    session.levels = ["low", "high"];
    assert.strictEqual((yield* select())._tag, "Success");
    assert.strictEqual(session.level, "low");
    assert.strictEqual((yield* select("high"))._tag, "Success");
    assert.strictEqual(session.level, "high");
    yield* select("harness-default");
    assert.strictEqual(session.level, "high");

    // A model without the level still opens when nobody picked it; a picked level must apply.
    session.levels = ["high", "max"];
    assert.strictEqual((yield* select())._tag, "Success");
    assert.strictEqual(session.level, "high");
    assert.strictEqual((yield* select("low"))._tag, "Failure");
  }).pipe(
    Effect.provide(
      Layer.mock(AcpSessionRuntime.AcpSessionRuntime)({
        getConfigOptions: Effect.sync(() => [
          {
            id: "reasoning_effort",
            name: "Reasoning effort",
            type: "select" as const,
            currentValue: session.level,
            options: session.levels.map((value) => ({ value, name: value })),
          },
        ]),
        setConfigOption: (id, value) =>
          Effect.sync(() => {
            if (id === "reasoning_effort" && typeof value === "string") session.level = value;
            return { configOptions: [] };
          }),
      }),
    ),
  ),
);
