// Periodic probes must not start ACP, which loads the host tool and MCP surface.
// Advertise the host-selected provider/model pair using Hermes' ACP identifier.
import {
  HERMES_DEFAULT_MODEL,
  type CustomModelSetting,
  type ModelCapabilities,
} from "@t3tools/contracts/model";
import { type HermesSettings } from "@t3tools/contracts/settings";
import { type ServerProviderAuth, type ServerProviderModel } from "@t3tools/contracts/server";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { hermesModelSlug } from "./acp/HermesAcpSupport.ts";
import { hermesHome } from "./hermesUsageLimits.ts";
import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  isCommandMissingCause,
  parseGenericCliVersion,
  providerModelsFromSettings,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { HERMES_RUNTIME_MODES } from "@t3tools/provider-core/server/runtimeModeSupport";
import { ACP_OPTION_HARNESS_DEFAULT } from "./acp/AcpSessionOption.ts";

const HERMES_PRESENTATION = {
  runtimeModes: HERMES_RUNTIME_MODES,
  // The harness says what its session holds of the context window, in `usage_update`.
  reportsContextWindow: true,
  displayName: "Hermes",
  badgeLabel: "Early Access",
  // The ACP agent exposes no history rewind, so the UI must not offer one.
  supportsConversationRollback: false,
} as const;

// Each `hermes` command starts Python cold, competing with the other harness probes and any builds
// on Windows; `T3CODE_HERMES_PROBE_TIMEOUT_MS` extends both budgets on a busy machine.
const VERSION_PROBE_TIMEOUT_MS = 20_000;
const CONFIG_READ_TIMEOUT_MS = 30_000;

export const hermesConfigReadTimeoutMs = (environment: NodeJS.ProcessEnv) =>
  resolveProviderProbeTimeoutMs("hermes", CONFIG_READ_TIMEOUT_MS, environment);
const VERSION_PROBE_TIMED_OUT =
  "Hermes Agent CLI is installed but timed out while running `hermes --version`.";
const VERSION_TIMEOUTS_HELD = 2;

// A version probe that timed out says the CLI started slowly, not that Hermes changed, so the last
// answer stands until several in a row time out.
export const makeHermesVersionTimeoutHold = <
  Snapshot extends { readonly message?: string | null | undefined },
>() => {
  let lastAnswer: Snapshot | undefined;
  let timeouts = 0;
  return (snapshot: Snapshot): Snapshot => {
    if (snapshot.message !== VERSION_PROBE_TIMED_OUT) {
      lastAnswer = snapshot;
      timeouts = 0;
      return snapshot;
    }
    timeouts += 1;
    return lastAnswer !== undefined && timeouts <= VERSION_TIMEOUTS_HELD ? lastAnswer : snapshot;
  };
};

// The option `hermes acp` offers per session (0.23.5). An older Hermes offers none, and a level
// its session does not list is not sent, so this is what the picker shows and no more.
const HERMES_REASONING_OPTION_ID = "reasoning_effort";
const HERMES_REASONING_LEVELS = [
  ["none", "None"],
  ["minimal", "Minimal"],
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
  ["xhigh", "Extra high"],
  ["max", "Max"],
  ["ultra", "Ultra"],
] as const;

// A level set for one model outranks the general one, so the default then names none.
export function hermesReasoningCapabilities(
  configured: { readonly level: string | undefined; readonly perModel: boolean } | undefined,
): ModelCapabilities {
  const level = configured && !configured.perModel ? configured.level : undefined;
  return createModelCapabilities({
    optionDescriptors: [
      {
        id: HERMES_REASONING_OPTION_ID,
        label: "Reasoning",
        type: "select",
        options: [
          {
            id: ACP_OPTION_HARNESS_DEFAULT,
            label: level ? `Uses Hermes configuration (${level})` : "Uses Hermes configuration",
            isDefault: true,
          },
          ...HERMES_REASONING_LEVELS.map(([id, label]) => ({ id, label })),
        ],
        currentValue: ACP_OPTION_HARNESS_DEFAULT,
      },
    ],
  });
}

// For a model Hermes was not asked about: the same choices, with no configured level named.
const EMPTY_CAPABILITIES = hermesReasoningCapabilities(undefined);

/**
 * Stand-in used before the CLI answers, or when its config cannot be read. The
 * slug is the alias that means "whatever Hermes is configured with", so picking
 * it sends no model id over ACP.
 */
const HERMES_FALLBACK_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: HERMES_DEFAULT_MODEL,
    name: "Hermes default",
    isCustom: false,
    isDefault: true,
    capabilities: EMPTY_CAPABILITIES,
  },
];

export interface HermesRuntimeConfig {
  readonly provider: string;
  readonly model: string;
  /** The level of reasoning in the configuration of Hermes, if it names one. */
  readonly reasoning?: { readonly level: string | undefined; readonly perModel: boolean };
}

/** `hermes config get <key>` prints the resolved value, or exits non-zero. */
export function parseHermesConfigValue(output: string): string | undefined {
  const value = output
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return value && value !== "None" ? value : undefined;
}

/** `hermes auth status <provider>` prints "<provider>: logged in" or "… logged out". */
export function parseHermesAuthStatus(output: string): boolean | undefined {
  if (/^\S+:\s*logged in\b/im.test(output)) return true;
  if (/^\S+:\s*logged out\b/im.test(output)) return false;
  return undefined;
}

class HermesProbeError extends Schema.TaggedError<HermesProbeError>()("HermesProbeError", {
  operation: Schema.Literals(["config", "auth"]),
  reason: Schema.Literals(["timeout", "failed", "invalid-output"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const target = this.operation === "config" ? "configuration" : "authentication status";
    return `Could not read Hermes ${target}. ${this.reason === "timeout" ? "The CLI timed out." : "The CLI did not return a valid result."} Check the Hermes installation and try again.`;
  }
}

const decodeProviderModelsCache = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Struct({ models: Schema.Array(Schema.String) })),
  ),
);

/** The models Hermes' own picker lists for a provider, from its model cache file. */
export function parseHermesProviderModels(
  contents: string,
  provider: string,
): ReadonlyArray<string> {
  const cache = Option.getOrUndefined(decodeProviderModelsCache(contents));
  return cache?.[provider.trim().toLowerCase()]?.models ?? [];
}

/** Read from disk: listing models over ACP would start an agent on every probe. */
const readHermesProviderModels = Effect.fn("readHermesProviderModels")(function* (
  provider: string,
  environment: NodeJS.ProcessEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs
    .readFileString(path.join(hermesHome(environment, path), "provider_models_cache.json"))
    .pipe(
      Effect.map((contents) => parseHermesProviderModels(contents, provider)),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
});

/**
 * The configured pair, then the other models Hermes lists for that provider. The configured
 * pair carries the default alias so a thread that never picked a model resolves to it, and
 * `provider:model` is the id `hermes acp` reports and accepts.
 */
export function hermesModelsFromRuntimeConfig(
  runtime: HermesRuntimeConfig | undefined,
  providerModels: ReadonlyArray<string> = [],
): ReadonlyArray<ServerProviderModel> {
  if (runtime === undefined) return HERMES_FALLBACK_MODELS;
  const slug = hermesModelSlug(runtime.provider, runtime.model);
  if (!slug) return HERMES_FALLBACK_MODELS;
  const capabilities = hermesReasoningCapabilities(runtime.reasoning);
  const others = [...new Set(providerModels.map((model) => model.trim()))].filter(
    (model) => model.length > 0 && hermesModelSlug(runtime.provider, model) !== slug,
  );
  return [
    {
      slug,
      name: runtime.model,
      isCustom: false,
      isDefault: true,
      aliases: [HERMES_DEFAULT_MODEL],
      capabilities,
    },
    ...others.map((model) => ({
      slug: hermesModelSlug(runtime.provider, model),
      name: model,
      isCustom: false,
      capabilities,
    })),
  ];
}

// Authentication re-checks host credentials; setup requires Hermes' interactive wizard.
function buildHermesProvider(
  input: Parameters<typeof buildServerProvider>[0],
): ServerProviderDraft {
  return {
    ...buildServerProvider(input),
    setup: { canAuthenticate: true, canInstall: false, canSignOut: false },
  };
}

const runHermesCliCommand = Effect.fn("runHermesCliCommand")(function* (
  hermesSettings: HermesSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) {
  const command = hermesSettings.binaryPath || "hermes";
  // Health checks must not finish Hermes updates or prepare a borrowed home's dependencies.
  const probeEnvironment = { ...environment, HERMES_DISABLE_LAZY_INSTALLS: "1" };
  const spawnCommand = yield* resolveSpawnCommand(command, args, { env: probeEnvironment });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: probeEnvironment,
      shell: spawnCommand.shell,
    }),
  );
});

/** Stdout of a CLI call that exited cleanly within the probe budget. */
const runHermesCliValue = Effect.fn("runHermesCliValue")(function* (
  hermesSettings: HermesSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<string | undefined, HermesProbeError, ChildProcessSpawner.ChildProcessSpawner> {
  const operation = args[0] === "config" ? "config" : "auth";
  const result = yield* runHermesCliCommand(hermesSettings, args, environment).pipe(
    Effect.timeoutOption(hermesConfigReadTimeoutMs(environment)),
    Effect.result,
  );
  if (Result.isFailure(result)) {
    return yield* new HermesProbeError({ operation, reason: "failed", cause: result.failure });
  }
  if (Option.isNone(result.success)) {
    return yield* new HermesProbeError({ operation, reason: "timeout" });
  }
  const output = result.success.value;
  if (output.code !== 0) {
    if (
      operation === "config" &&
      output.code === 1 &&
      output.stderr.trim() === `Config key not set: ${args[2]}`
    )
      return undefined;
    return yield* new HermesProbeError({ operation, reason: "failed" });
  }
  if (!output.stdout.trim()) {
    return yield* new HermesProbeError({ operation, reason: "invalid-output" });
  }
  return output.stdout;
});

const readHermesRequiredConfigValue = Effect.fn("readHermesRequiredConfigValue")(function* (
  hermesSettings: HermesSettings,
  key: string,
  environment: NodeJS.ProcessEnv,
) {
  const output = yield* runHermesCliValue(hermesSettings, ["config", "get", key], environment);
  if (output === undefined) return undefined;
  if (output.split("\n").filter((line) => line.trim()).length !== 1) {
    return yield* new HermesProbeError({ operation: "config", reason: "invalid-output" });
  }
  return parseHermesConfigValue(output);
});

/** What `hermes acp` will run: the provider it authenticates with and its model. */
const readHermesRuntimeConfig = Effect.fn("readHermesRuntimeConfig")(function* (
  hermesSettings: HermesSettings,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<
  HermesRuntimeConfig | undefined,
  HermesProbeError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const provider = yield* readHermesRequiredConfigValue(
    hermesSettings,
    "model.provider",
    environment,
  );
  if (provider === undefined) return undefined;
  const model = yield* readHermesRequiredConfigValue(hermesSettings, "model.default", environment);
  if (model === undefined) return undefined;
  // Read, never written: `config get` prints what the configuration holds.
  const level = parseHermesConfigValue(
    (yield* runHermesCliValue(
      hermesSettings,
      ["config", "get", "agent.reasoning_effort"],
      environment,
    ).pipe(Effect.orElseSucceed(() => undefined))) ?? "",
  );
  const overridesResult = yield* runHermesCliValue(
    hermesSettings,
    ["config", "get", "agent.reasoning_overrides"],
    environment,
  ).pipe(Effect.result);
  const overrides = Result.isSuccess(overridesResult)
    ? parseHermesConfigValue(overridesResult.success ?? "")
    : undefined;
  const perModel =
    Result.isFailure(overridesResult) ||
    (overrides !== undefined && !/^(\{\s*\}|\[\s*\]|null)$/i.test(overrides));
  return { provider, model, reasoning: { level, perModel } };
});

/**
 * Read whether Hermes holds usable credentials for its configured provider.
 * Used by the auth controller, where the full status probe would re-run the
 * version check for nothing.
 */
export const probeHermesAuthenticated = Effect.fn("probeHermesAuthenticated")(function* (
  hermesSettings: HermesSettings,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<boolean, HermesProbeError, ChildProcessSpawner.ChildProcessSpawner> {
  const runtime = yield* readHermesRuntimeConfig(hermesSettings, environment);
  if (runtime === undefined) return false;
  const status = yield* runHermesCliValue(
    hermesSettings,
    ["auth", "status", runtime.provider],
    environment,
  );
  const authenticated = status === undefined ? undefined : parseHermesAuthStatus(status);
  if (authenticated === undefined) {
    return yield* new HermesProbeError({ operation: "auth", reason: "invalid-output" });
  }
  return authenticated;
});

function hermesModelsFromSettings(
  customModels: ReadonlyArray<CustomModelSetting>,
  builtIn: ReadonlyArray<ServerProviderModel> = HERMES_FALLBACK_MODELS,
): ReadonlyArray<ServerProviderModel> {
  return providerModelsFromSettings(builtIn, customModels, EMPTY_CAPABILITIES);
}

export const buildInitialHermesProviderSnapshot = Effect.fn("buildInitialHermesProviderSnapshot")(
  function* (hermesSettings: HermesSettings): Effect.fn.Return<ServerProviderDraft> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return buildHermesProvider({
      presentation: HERMES_PRESENTATION,
      enabled: hermesSettings.enabled,
      checkedAt,
      models: hermesModelsFromSettings(hermesSettings.customModels),
      slashCommands: [COMPACT_SLASH_COMMAND],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Checking Hermes Agent CLI…",
      },
    });
  },
);

/** Snapshot plus the runtime the probe already read, so the driver enriches usage limits
 * without spawning the cold-Python config probes a second time. */
interface HermesProviderStatus {
  readonly snapshot: ServerProviderDraft;
  readonly runtime: HermesRuntimeConfig | undefined;
}

const statusOnly = (snapshot: ServerProviderDraft): HermesProviderStatus => ({
  snapshot,
  runtime: undefined,
});

export const checkHermesProviderStatus = Effect.fn("checkHermesProviderStatus")(function* (
  hermesSettings: HermesSettings,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<
  HermesProviderStatus,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fallbackModels = hermesModelsFromSettings(hermesSettings.customModels);

  if (!hermesSettings.enabled) {
    return statusOnly(
      buildHermesProvider({
        presentation: HERMES_PRESENTATION,
        enabled: false,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: "Hermes is disabled in T3 Code settings.",
        },
      }),
    );
  }

  const versionResult = yield* runHermesCliCommand(hermesSettings, ["--version"], environment).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("hermes", VERSION_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const error = versionResult.failure;
    yield* Effect.logWarning("Hermes CLI health check failed.", { errorTag: error._tag });
    return statusOnly(
      buildHermesProvider({
        presentation: HERMES_PRESENTATION,
        enabled: hermesSettings.enabled,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: !isCommandMissingCause(error),
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: isCommandMissingCause(error)
            ? "Hermes Agent CLI (`hermes`) is not installed or not on PATH."
            : "Failed to execute the Hermes Agent CLI health check.",
        },
      }),
    );
  }

  if (Option.isNone(versionResult.success)) {
    return statusOnly(
      buildHermesProvider({
        presentation: HERMES_PRESENTATION,
        enabled: hermesSettings.enabled,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: true,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: VERSION_PROBE_TIMED_OUT,
        },
      }),
    );
  }

  const versionOutput = versionResult.success.value;
  const version = parseGenericCliVersion(`${versionOutput.stdout}\n${versionOutput.stderr}`);
  if (versionOutput.code !== 0) {
    yield* Effect.logWarning("Hermes CLI version probe exited with a non-zero status.", {
      exitCode: versionOutput.code,
    });
    return statusOnly(
      buildHermesProvider({
        presentation: HERMES_PRESENTATION,
        enabled: hermesSettings.enabled,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: true,
          version,
          status: "error",
          auth: { status: "unknown" },
          message: "Hermes Agent CLI is installed but failed to run.",
        },
      }),
    );
  }

  const runtimeResult = yield* readHermesRuntimeConfig(hermesSettings, environment).pipe(
    Effect.result,
  );
  const runtime = Result.isSuccess(runtimeResult) ? runtimeResult.success : undefined;
  if (runtime === undefined) {
    return statusOnly(
      buildHermesProvider({
        presentation: HERMES_PRESENTATION,
        enabled: hermesSettings.enabled,
        checkedAt,
        models: fallbackModels,
        slashCommands: [COMPACT_SLASH_COMMAND],
        probe: {
          installed: true,
          version,
          status: "warning",
          auth: { status: "unknown" },
          message: Result.isFailure(runtimeResult)
            ? runtimeResult.failure.message
            : "Hermes has no provider configured. Run `hermes acp --setup` to choose one.",
        },
      }),
    );
  }

  const models = hermesModelsFromSettings(
    hermesSettings.customModels,
    hermesModelsFromRuntimeConfig(
      runtime,
      yield* readHermesProviderModels(runtime.provider, environment),
    ),
  );
  const statusResult = yield* runHermesCliValue(
    hermesSettings,
    ["auth", "status", runtime.provider],
    environment,
  ).pipe(Effect.result);
  const authenticated =
    Result.isSuccess(statusResult) && statusResult.success !== undefined
      ? parseHermesAuthStatus(statusResult.success)
      : undefined;
  if (authenticated === undefined) {
    return {
      snapshot: buildHermesProvider({
        presentation: HERMES_PRESENTATION,
        enabled: hermesSettings.enabled,
        checkedAt,
        models,
        slashCommands: [COMPACT_SLASH_COMMAND],
        probe: {
          installed: true,
          version,
          status: "warning",
          auth: { status: "unknown" },
          message: Result.isFailure(statusResult)
            ? statusResult.failure.message
            : "Could not read Hermes authentication status. The CLI did not return a valid result.",
        },
      }),
      runtime,
    };
  }

  const auth: ServerProviderAuth = authenticated
    ? { status: "authenticated", type: "api-key", label: `${runtime.provider} credentials` }
    : { status: "unauthenticated" };
  return {
    snapshot: buildHermesProvider({
      presentation: HERMES_PRESENTATION,
      enabled: hermesSettings.enabled,
      checkedAt,
      models,
      slashCommands: [COMPACT_SLASH_COMMAND],
      probe: {
        installed: true,
        version,
        status: authenticated ? "ready" : "warning",
        auth,
        ...(authenticated
          ? {}
          : {
              message: `Hermes has no credentials for '${runtime.provider}'. Run \`hermes acp --setup\` to sign in.`,
            }),
      },
    }),
    runtime,
  };
});
