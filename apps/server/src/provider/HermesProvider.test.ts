import { HERMES_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { HermesSettings } from "@t3tools/contracts/settings";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  hermesConfigReadTimeoutMs,
  hermesModelsFromRuntimeConfig,
  hermesReasoningCapabilities,
  makeHermesVersionTimeoutHold,
  parseHermesAuthStatus,
  parseHermesConfigValue,
  parseHermesProviderModels,
  checkHermesProviderStatus,
  probeHermesAuthenticated,
} from "./HermesProvider.ts";

// Captured verbatim from `hermes auth status <provider>` on Hermes Agent 0.21.1.
it("reads the sign-in verdict the CLI prints", () => {
  expect(parseHermesAuthStatus("deepseek: logged in\n")).toBe(true);
  expect(parseHermesAuthStatus("nvidia: logged out\n")).toBe(false);
  expect(parseHermesAuthStatus("")).toBeUndefined();
});

const decodeSettings = Schema.decodeSync(HermesSettings);

function hermesSpawner(input: {
  provider?: string;
  providerFailure?: "timeout" | "exit" | "missing";
  auth?: string;
  requireReadOnly?: boolean;
}) {
  return ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command)) return Effect.die("Expected standard command");
    const args = command.args.join(" ");
    let stdout = "";
    let stderr = "";
    let code = 0;
    if (args.includes("--version")) stdout = "Hermes Agent 0.23.6\n";
    else if (input.requireReadOnly && command.options.env?.HERMES_DISABLE_LAZY_INSTALLS !== "1") {
      stderr = "hermes: preparing dependencies for this data root";
      code = 1;
    } else if (args.includes("model.provider")) {
      if (input.providerFailure === "timeout") return Effect.never;
      if (input.providerFailure) {
        code = 1;
        stderr =
          input.providerFailure === "missing"
            ? "Config key not set: model.provider\n"
            : "dependency failure with private-token\n";
      } else stdout = `${input.provider ?? "zai"}\n`;
    } else if (args.includes("model.default")) stdout = "glm-5\n";
    else if (args.includes("agent.reasoning_effort")) stdout = "medium\n";
    else if (args.includes("agent.reasoning_overrides")) {
      code = 1;
      stderr = "Config key not set: agent.reasoning_overrides\n";
    } else if (args.includes("auth status")) stdout = input.auth ?? "zai: logged in\n";
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900_000_301),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(code) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(stdout)),
        stderr: Stream.encodeText(Stream.make(stderr)),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

it.layer(
  Layer.mergeAll(
    Path.layer,
    FileSystem.layerNoop({
      readFileString: () => Effect.succeed("{}"),
    }),
  ),
)("Hermes probes", (it) => {
  it.effect("checks Hermes without preparing dependencies and accepts absent optional config", () =>
    Effect.gen(function* () {
      const environment = { HERMES_HOME: "profile-home", HERMES_DISABLE_LAZY_INSTALLS: "0" };
      const { snapshot } = yield* checkHermesProviderStatus(
        decodeSettings({ enabled: true }),
        environment,
      ).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          hermesSpawner({ requireReadOnly: true }),
        ),
      );
      expect(snapshot.status).toBe("ready");
      expect(snapshot.models[0]?.slug).toBe("zai:glm-5");
      expect(environment.HERMES_DISABLE_LAZY_INSTALLS).toBe("0");
    }),
  );

  it.effect.each(["timeout", "exit"] as const)(
    "keeps failed configuration probes unknown: %s",
    (providerFailure) =>
      Effect.gen(function* () {
        const spawner = hermesSpawner({ providerFailure });
        const fiber = yield* checkHermesProviderStatus(decodeSettings({ enabled: true }), {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.forkChild,
        );
        yield* TestClock.adjust("30 seconds");
        const { snapshot } = yield* Fiber.join(fiber);
        expect(snapshot.auth.status).toBe("unknown");
        expect(snapshot.message).toContain("Could not read Hermes configuration");
        expect(snapshot.message).not.toContain("private-token");
        expect(snapshot.message).not.toContain("--setup");
        const authFiber = yield* probeHermesAuthenticated(
          decodeSettings({ enabled: true }),
          {},
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.result,
          Effect.forkChild,
        );
        yield* TestClock.adjust("30 seconds");
        expect(Result.isFailure(yield* Fiber.join(authFiber))).toBe(true);
      }),
  );

  it.effect.each(["None", "missing"])("reports confirmed absent configuration: %s", (provider) =>
    Effect.gen(function* () {
      const { snapshot } = yield* checkHermesProviderStatus(
        decodeSettings({ enabled: true }),
        {},
      ).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          hermesSpawner(provider === "missing" ? { providerFailure: "missing" } : { provider }),
        ),
      );
      expect(snapshot.message).toContain("no provider configured");
    }),
  );

  it.effect("does not interpret unexpected auth output as logged out", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* checkHermesProviderStatus(
        decodeSettings({ enabled: true }),
        {},
      ).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          hermesSpawner({ auth: "initializing\n" }),
        ),
      );
      expect(snapshot.auth.status).toBe("unknown");
      expect(snapshot.message).not.toContain("--setup");
    }),
  );

  it.effect.each(["", "preparing dependencies\nzai"])(
    "keeps malformed required configuration unknown: %j",
    (provider) =>
      Effect.gen(function* () {
        const { snapshot } = yield* checkHermesProviderStatus(
          decodeSettings({ enabled: true }),
          {},
        ).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            hermesSpawner({ provider }),
          ),
        );
        expect(snapshot.auth.status).toBe("unknown");
        expect(snapshot.message).toContain("Could not read Hermes configuration");
      }),
  );
});

it("takes the first printed line as the config value", () => {
  expect(parseHermesConfigValue("\ndeepseek\n")).toBe("deepseek");
  expect(parseHermesConfigValue("None\n")).toBeUndefined();
  expect(parseHermesConfigValue("   \n")).toBeUndefined();
});

it("publishes the configured pair under the default alias", () => {
  const models = hermesModelsFromRuntimeConfig({
    provider: "deepseek",
    model: "deepseek-v4-pro",
  });

  expect(models).toEqual([
    {
      slug: "deepseek:deepseek-v4-pro",
      name: "deepseek-v4-pro",
      isCustom: false,
      isDefault: true,
      aliases: [HERMES_DEFAULT_MODEL],
      capabilities: models[0]?.capabilities,
    },
  ]);
});

it("lists the other models Hermes offers for the configured provider after the default", () => {
  // The shape of `provider_models_cache.json` on Hermes Agent 0.23.5.
  const cache = JSON.stringify({
    zai: { fp: "a", at: 1795901398.7, models: ["glm-5.3-flash", "glm-5.3", "glm-5.2"] },
    deepseek: { fp: "b", at: 1795901398.7, models: ["deepseek-v4-pro"] },
  });

  const models = hermesModelsFromRuntimeConfig(
    { provider: "zai", model: "glm-5.3" },
    parseHermesProviderModels(cache, "zai"),
  );

  expect(models.map((model) => [model.slug, model.isDefault ?? false])).toEqual([
    ["zai:glm-5.3", true],
    ["zai:glm-5.3-flash", false],
    ["zai:glm-5.2", false],
  ]);
  expect(parseHermesProviderModels(cache, "nvidia")).toEqual([]);
  expect(parseHermesProviderModels("not json", "zai")).toEqual([]);
});

it("offers the default alias itself when Hermes reports no configuration", () => {
  expect(hermesModelsFromRuntimeConfig(undefined).map((model) => model.slug)).toEqual([
    HERMES_DEFAULT_MODEL,
  ]);
});

it("offers the levels of reasoning of Hermes, and names the configured one where it is sure", () => {
  const options = (configured: Parameters<typeof hermesReasoningCapabilities>[0]) =>
    hermesReasoningCapabilities(configured).optionDescriptors?.flatMap((descriptor) =>
      descriptor.type === "select" ? descriptor.options : [],
    ) ?? [];
  const defaultLabel = (configured: Parameters<typeof hermesReasoningCapabilities>[0]) =>
    options(configured)[0]?.label;
  expect(defaultLabel({ level: "medium", perModel: false })).toBe(
    "Uses Hermes configuration (medium)",
  );
  // A level set for one model outranks the general one, so none is named.
  expect(defaultLabel({ level: "medium", perModel: true })).toBe("Uses Hermes configuration");
  expect(defaultLabel(undefined)).toBe("Uses Hermes configuration");
  // The option id and the values are the ones `hermes acp` takes for a session.
  expect(hermesReasoningCapabilities(undefined).optionDescriptors?.[0]?.id).toBe(
    "reasoning_effort",
  );
  expect(options(undefined).map((option) => option.id)).toEqual([
    "harness-default",
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
  ]);
});

it("keeps the last answer through a slow version probe, but not through three in a row", () => {
  const hold = makeHermesVersionTimeoutHold<{ readonly message: string | null }>();
  const timedOut = {
    message: "Hermes Agent CLI is installed but timed out while running `hermes --version`.",
  };
  const ready = { message: null };
  expect(hold(timedOut)).toBe(timedOut);
  expect(hold(ready)).toBe(ready);
  expect(hold(timedOut)).toBe(ready);
  expect(hold(timedOut)).toBe(ready);
  expect(hold(timedOut)).toBe(timedOut);
  expect(hold(ready)).toBe(ready);
  expect(hold(timedOut)).toBe(ready);
});

it("gives each cold config read 30 seconds, which the probe override can only extend", () => {
  expect(hermesConfigReadTimeoutMs({})).toBe(30_000);
  expect(hermesConfigReadTimeoutMs({ T3CODE_HERMES_PROBE_TIMEOUT_MS: "60000" })).toBe(60_000);
  expect(hermesConfigReadTimeoutMs({ T3CODE_HERMES_PROBE_TIMEOUT_MS: "10000" })).toBe(30_000);
});
