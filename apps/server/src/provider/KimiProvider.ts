// Periodic discovery uses short CLI probes without starting the ACP agent.
// oxlint-disable effecttsgo/node-builtin-import -- the compile cache sits beside T3's own, named synchronously.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  CustomModelSetting,
  KimiSettings,
  ModelCapabilities,
  ServerProviderAuth,
  ServerProviderModel,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { KIMI_DEFAULT_MODEL_SLUG } from "./acp/KimiAcpSupport.ts";
import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  isCommandMissingCause,
  parseGenericCliVersion,
  providerModelsFromSettings,
  spawnAndCollect,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { KIMI_RUNTIME_MODES } from "@t3tools/provider-core/server/runtimeModeSupport";
import { ACP_OPTION_HARNESS_DEFAULT } from "./acp/AcpSessionOption.ts";

const KIMI_PRESENTATION = {
  runtimeModes: KIMI_RUNTIME_MODES,
  displayName: "Kimi",
  badgeLabel: "Early Access",
  // The ACP agent exposes no history rewind, so the UI must not offer one.
  supportsConversationRollback: false,
  reportsContextWindow: true,
} as const;

/**
 * The level of reasoning, which the harness offers over ACP as the session option `thinking`.
 * The values differ with the model, so this list is what the picker shows and no more: a
 * value is sent only when a person chose it and the session offers it.
 */
const KIMI_THINKING_OPTION_ID = "thinking";
const KIMI_THINKING_LEVELS = ["low", "high", "max"] as const;

const LEVEL_LABELS: Record<string, string> = { low: "Low", high: "High", max: "Max" };

// Named EMPTY while no option was offered. It now holds the level of reasoning.
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: KIMI_THINKING_OPTION_ID,
      label: "Reasoning",
      type: "select",
      options: [
        { id: ACP_OPTION_HARNESS_DEFAULT, label: "Harness default", isDefault: true },
        ...KIMI_THINKING_LEVELS.map((level) => ({
          id: level,
          label: LEVEL_LABELS[level] ?? level,
        })),
      ],
      currentValue: ACP_OPTION_HARNESS_DEFAULT,
    },
  ],
});

// Kimi loads a 25 MB script even for its version, which passes 10 seconds on a busy machine.
const KIMI_PROBE_TIMEOUT = "25 seconds";
const MAX_CATALOG_OUTPUT_CHARS = 8 * 1024 * 1024;

/**
 * Fallback catalog used before the CLI answers, or when it cannot be reached.
 * The live list from `kimi provider list --json` replaces this whenever the
 * probe succeeds.
 */
const KIMI_BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: KIMI_DEFAULT_MODEL_SLUG,
    name: "K2.7 Coding",
    isCustom: false,
    isDefault: true,
    capabilities: EMPTY_CAPABILITIES,
  },
];

/**
 * Shape of `kimi provider list --json`. Only the fields the snapshot reads are
 * declared; the CLI adds more (base URLs, credentials) that must not leak into
 * the snapshot.
 */
const KimiProviderCatalog = Schema.Struct({
  providers: Schema.Record(
    Schema.String,
    Schema.Struct({
      type: Schema.optional(Schema.String),
      apiKey: Schema.optional(Schema.String),
      oauth: Schema.optional(Schema.Unknown),
    }),
  ),
  models: Schema.Record(
    Schema.String,
    Schema.Struct({
      provider: Schema.optional(Schema.String),
      displayName: Schema.optional(Schema.String),
    }),
  ),
});

const decodeKimiProviderCatalog = Schema.decodeUnknownOption(KimiProviderCatalog);

export interface KimiCatalog {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly auth: ServerProviderAuth;
}

/**
 * Turn the CLI's provider config into a model list and a login verdict. A
 * provider entry carrying either an `oauth` block or a non-empty `apiKey`
 * counts as signed in; an empty provider map means the CLI is installed but
 * never logged in.
 */
export function parseKimiProviderCatalog(output: string): KimiCatalog | undefined {
  const parsed = Option.getOrUndefined(
    decodeKimiProviderCatalog(Option.getOrUndefined(parseJson(output))),
  );
  if (parsed === undefined) return undefined;

  const credentialed = Object.values(parsed.providers).filter(
    (provider) => provider.oauth !== undefined || (provider.apiKey ?? "").trim().length > 0,
  );
  const usesOauth = credentialed.some((provider) => provider.oauth !== undefined);
  const models = Object.entries(parsed.models).map(([slug, model]): ServerProviderModel => ({
    slug,
    name: model.displayName?.trim() || slug,
    isCustom: false,
    ...(slug === KIMI_DEFAULT_MODEL_SLUG ? { isDefault: true } : {}),
    capabilities: EMPTY_CAPABILITIES,
  }));
  return {
    models,
    auth:
      credentialed.length > 0
        ? {
            status: "authenticated",
            type: usesOauth ? "oauth" : "api-key",
            label: usesOauth ? "Kimi account" : "API key",
          }
        : { status: "unauthenticated" },
  };
}

const KimiSavedLogin = Schema.Struct({
  access_token: Schema.optional(Schema.String),
  refresh_token: Schema.optional(Schema.String),
});

const decodeKimiSavedLogin = Schema.decodeUnknownOption(KimiSavedLogin);

/**
 * `provider list` keeps the account entry after a failed refresh empties the
 * saved login, so the file decides. Reading it starts no agent, which could
 * spend Kimi's single-use refresh token. None when it cannot be read.
 */
export const readKimiSavedLogin = Effect.fn("readKimiSavedLogin")(function* (
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<Option.Option<boolean>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const home = expandHomePath(
    environment.KIMI_CODE_HOME?.trim() || path.join(homeDirectory, ".kimi-code"),
    homeDirectory,
  );
  const file = path.join(home, "credentials", "kimi-code.json");
  if (!(yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => true)))) {
    return Option.some(false);
  }
  const text = yield* fileSystem.readFileString(file).pipe(Effect.option);
  if (Option.isNone(text)) return Option.none();
  const saved = decodeKimiSavedLogin(Option.getOrUndefined(parseJson(text.value)));
  return Option.map(
    saved,
    (login) =>
      (login.access_token ?? "").trim().length > 0 || (login.refresh_token ?? "").trim().length > 0,
  );
});

/** Narrows an account login the catalog reports to what the saved file holds. */
const withSavedLogin = Effect.fn("withSavedLogin")(function* (
  auth: ServerProviderAuth,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<ServerProviderAuth, never, FileSystem.FileSystem | Path.Path> {
  if (auth.status !== "authenticated" || auth.type !== "oauth") return auth;
  const saved = yield* readKimiSavedLogin(environment);
  if (Option.isNone(saved)) return auth;
  return saved.value ? auth : { ...auth, status: "unauthenticated" };
});

function parseJson(output: string): Option.Option<unknown> {
  // The CLI prints the JSON document on its own, but a stray banner line before
  // it must not poison the parse.
  const start = output.indexOf("{");
  if (start < 0) return Option.none();
  try {
    return Option.some(JSON.parse(output.slice(start)) as unknown);
  } catch {
    return Option.none();
  }
}

/**
 * Every Kimi snapshot advertises `canAuthenticate` so clients render the
 * sign-in affordance: the driver owns a device-code controller that runs
 * `kimi login`. There is no managed runtime to download, so `canInstall`
 * stays false and the CLI has to be installed by the user.
 */
function buildKimiProvider(input: Parameters<typeof buildServerProvider>[0]): ServerProviderDraft {
  return {
    ...buildServerProvider(input),
    setup: { canAuthenticate: true, canInstall: false },
  };
}

/** Status checks keep Kimi's compiled script, which about halves its start. */
const kimiProbeEnvironment = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  NODE_COMPILE_CACHE: NodePath.join(NodeOS.tmpdir(), "t3code", "compile-cache"),
  ...environment,
});

const runKimiCliCommand = Effect.fn("runKimiCliCommand")(function* (
  kimiSettings: KimiSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) {
  const command = kimiSettings.binaryPath || "kimi";
  const spawnCommand = yield* resolveSpawnCommand(command, args, { env: environment });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: kimiProbeEnvironment(environment),
      shell: spawnCommand.shell,
    }),
  );
});

/** How long a status check waits for Kimi to exit once the catalog is in. */
const CATALOG_EXIT_WAIT = "3 seconds";
/** When a Kimi that never exits is stopped. */
const CATALOG_PROCESS_LIMIT = "30 seconds";

/**
 * Kimi prints the catalog first, then renews an expiring login. Stopping it there loses the
 * single-use refresh token and signs the account out, so it is left to exit by itself. Kimi 2.7
 * can idle for longer than the probe allows; the check then goes on without it.
 */
const readKimiProviderCatalog = Effect.fn("readKimiProviderCatalog")(function* (
  kimiSettings: KimiSettings,
  environment: NodeJS.ProcessEnv,
) {
  const command = kimiSettings.binaryPath || "kimi";
  const spawnCommand = yield* resolveSpawnCommand(command, ["provider", "list", "--json"], {
    env: environment,
  });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const found = yield* Deferred.make<Option.Option<KimiCatalog>, PlatformError.PlatformError>();
  const run = Effect.gen(function* () {
    const child = yield* spawner.spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: kimiProbeEnvironment(environment),
        shell: spawnCommand.shell,
        forceKillAfter: "1 second",
      }),
    );
    const catalog = yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.scan(
        () => "",
        (text, chunk) => text + chunk,
      ),
      Stream.takeWhile((text) => text.length <= MAX_CATALOG_OUTPUT_CHARS),
      Stream.map(parseKimiProviderCatalog),
      Stream.filter(Predicate.isNotUndefined),
      Stream.runHead,
    );
    yield* Deferred.succeed(found, catalog);
    yield* child.exitCode;
  }).pipe(
    Effect.scoped,
    Effect.timeoutOption(CATALOG_PROCESS_LIMIT),
    Effect.asVoid,
    Effect.onExit((exit) =>
      Exit.isFailure(exit)
        ? Deferred.failCause(found, exit.cause)
        : Deferred.succeed(found, Option.none()),
    ),
  );
  const process = yield* Effect.forkDetach(run);
  const catalog = yield* Deferred.await(found);
  yield* Fiber.await(process).pipe(Effect.timeoutOption(CATALOG_EXIT_WAIT));
  return Option.getOrUndefined(catalog);
});

function kimiModelsFromSettings(
  customModels: ReadonlyArray<CustomModelSetting>,
  builtIn: ReadonlyArray<ServerProviderModel> = KIMI_BUILT_IN_MODELS,
): ReadonlyArray<ServerProviderModel> {
  return providerModelsFromSettings(builtIn, customModels, EMPTY_CAPABILITIES);
}

/**
 * Read whether the CLI currently holds usable credentials. Used by the auth
 * controller after a sign-in or sign-out, where the full status probe would
 * re-run the version check for nothing.
 */
export const probeKimiAuthenticated = Effect.fn("probeKimiAuthenticated")(function* (
  kimiSettings: KimiSettings,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<
  boolean,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const result = yield* readKimiProviderCatalog(kimiSettings, environment).pipe(
    Effect.timeoutOption(KIMI_PROBE_TIMEOUT),
    Effect.result,
  );
  if (Result.isFailure(result) || Option.isNone(result.success)) return false;
  const catalog = result.success.value;
  if (catalog === undefined) return false;
  return (yield* withSavedLogin(catalog.auth, environment)).status === "authenticated";
});

export const buildInitialKimiProviderSnapshot = Effect.fn("buildInitialKimiProviderSnapshot")(
  function* (kimiSettings: KimiSettings): Effect.fn.Return<ServerProviderDraft> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return buildKimiProvider({
      presentation: KIMI_PRESENTATION,
      enabled: kimiSettings.enabled,
      checkedAt,
      models: kimiModelsFromSettings(kimiSettings.customModels),
      slashCommands: [COMPACT_SLASH_COMMAND],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Checking Kimi Code CLI…",
      },
    });
  },
);

export const checkKimiProviderStatus = Effect.fn("checkKimiProviderStatus")(function* (
  kimiSettings: KimiSettings,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fallbackModels = kimiModelsFromSettings(kimiSettings.customModels);

  if (!kimiSettings.enabled) {
    return buildKimiProvider({
      presentation: KIMI_PRESENTATION,
      enabled: false,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Kimi is disabled in T3 Code settings.",
      },
    });
  }

  const versionResult = yield* runKimiCliCommand(kimiSettings, ["--version"], environment).pipe(
    Effect.timeoutOption(KIMI_PROBE_TIMEOUT),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const error = versionResult.failure;
    yield* Effect.logWarning("Kimi CLI health check failed.", { errorTag: error._tag });
    return buildKimiProvider({
      presentation: KIMI_PRESENTATION,
      enabled: kimiSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: !isCommandMissingCause(error),
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: isCommandMissingCause(error)
          ? "Kimi Code CLI (`kimi`) is not installed or not on PATH."
          : "Failed to execute the Kimi Code CLI health check.",
      },
    });
  }

  if (Option.isNone(versionResult.success)) {
    return buildKimiProvider({
      presentation: KIMI_PRESENTATION,
      enabled: kimiSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "Kimi Code CLI is installed but timed out while running `kimi --version`.",
      },
    });
  }

  const versionOutput = versionResult.success.value;
  const version = parseGenericCliVersion(`${versionOutput.stdout}\n${versionOutput.stderr}`);
  if (versionOutput.code !== 0) {
    yield* Effect.logWarning("Kimi CLI version probe exited with a non-zero status.", {
      exitCode: versionOutput.code,
    });
    return buildKimiProvider({
      presentation: KIMI_PRESENTATION,
      enabled: kimiSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: "Kimi Code CLI is installed but failed to run.",
      },
    });
  }

  // `kimi provider list --json` reports credentials and the model catalog
  // without starting the agent.
  const catalogResult = yield* readKimiProviderCatalog(kimiSettings, environment).pipe(
    Effect.timeoutOption(KIMI_PROBE_TIMEOUT),
    Effect.result,
  );
  const catalog =
    Result.isSuccess(catalogResult) && Option.isSome(catalogResult.success)
      ? catalogResult.success.value
      : undefined;

  if (catalog === undefined) {
    return buildKimiProvider({
      presentation: KIMI_PRESENTATION,
      enabled: kimiSettings.enabled,
      checkedAt,
      models: fallbackModels,
      slashCommands: [COMPACT_SLASH_COMMAND],
      probe: {
        installed: true,
        version,
        status: "warning",
        auth: { status: "unknown" },
        message: "Could not read Kimi providers. Run `kimi login` if sign-in has expired.",
      },
    });
  }

  const models = kimiModelsFromSettings(
    kimiSettings.customModels,
    catalog.models.length > 0 ? catalog.models : KIMI_BUILT_IN_MODELS,
  );
  const auth = yield* withSavedLogin(catalog.auth, environment);
  const authenticated = auth.status === "authenticated";
  return buildKimiProvider({
    presentation: KIMI_PRESENTATION,
    enabled: kimiSettings.enabled,
    checkedAt,
    models,
    slashCommands: [COMPACT_SLASH_COMMAND],
    probe: {
      installed: true,
      version,
      status: authenticated ? "ready" : "warning",
      auth,
      ...(authenticated ? {} : { message: "Sign in with `kimi login` to use Kimi in T3 Code." }),
    },
  });
});
