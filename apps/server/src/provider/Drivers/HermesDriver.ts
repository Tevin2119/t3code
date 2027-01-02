// Hermes owns inference credentials. Headless auth verifies them; setup requires its TTY wizard.
import { HermesSettings } from "@t3tools/contracts/settings";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import { makeHermesTextGeneration } from "../../textGeneration/HermesTextGeneration.ts";
import { makeHermesAcpRuntime, makeHermesEnvironment } from "../acp/HermesAcpSupport.ts";
import { makeCliAuth } from "../CliAuth.ts";
import { ProviderDriverError } from "../Errors.ts";
import { hermesUsageReader, type HermesUsageReaderEnv } from "./hermesUsage.ts";
import { readHermesTurnEnd } from "../acp/HermesTurnEnd.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { makeHermesAdapter, type HermesAdapterOptions } from "../HermesAdapter.ts";
import {
  buildInitialHermesProviderSnapshot,
  checkHermesProviderStatus,
  makeHermesVersionTimeoutHold,
  probeHermesAuthenticated,
} from "../HermesProvider.ts";
import { readHermesUsageLimits } from "../hermesUsageLimits.ts";
import { ProviderEventLoggers } from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { enrichProviderSnapshotWithVersionAdvisory } from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { makeHermesMaintenanceResolution } from "./HermesMaintenance.ts";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";

const decodeHermesSettings = Schema.decodeSync(HermesSettings);

const DRIVER_KIND = ProviderDriverKind.make("hermes");

export type HermesDriverEnv =
  | Effect.Services<ReturnType<typeof makeHermesAdapter>>
  | IdAllocator.IdAllocatorV2
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | ProviderEventLoggers
  | ProviderLatestVersions.ProviderLatestVersions;

export const HermesDriver: ProviderDriver<HermesSettings, HermesDriverEnv, HermesUsageReaderEnv> = {
  driverKind: DRIVER_KIND,
  usage: hermesUsageReader,
  metadata: {
    displayName: "Hermes",
    supportsMultipleInstances: true,
  },
  configSchema: HermesSettings,
  defaultConfig: (): HermesSettings => decodeHermesSettings({}),
  create: Effect.fn("create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const random = yield* SecureRandom.SecureRandom;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const httpClient = yield* HttpClient.HttpClient;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const eventLoggers = yield* ProviderEventLoggers;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const selfInvocation = yield* resolveSelfInvocation().pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Could not locate the provider bridge runtime.",
            cause,
          }),
      ),
    );
    const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
    // One environment for the ACP agent, the status probes and the credential
    // check, so a scoped `homePath` governs everything the card reports.
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const processEnv = makeHermesEnvironment(
      config,
      yield* mergeProviderInstanceEnvironment(environment),
    );
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = { ...config, enabled } satisfies HermesSettings;
    const resolveMaintenance = yield* makeHermesMaintenanceResolution({
      binaryPath: effectiveConfig.binaryPath || "hermes",
      env: processEnv,
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(Path.Path, path),
    );

    const makeRuntime: HermesAdapterOptions["makeRuntime"] = (input) =>
      makeHermesAcpRuntime({
        ...input,
        hermesSettings: effectiveConfig,
        environment: { ...processEnv, ...input.processEnvironment },
        childProcessSpawner: spawner,
      }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));

    // Where Hermes keeps its sessions: the home it was given, or its own.
    const hermesHome =
      effectiveConfig.homePath.trim().length > 0
        ? expandHomePath(effectiveConfig.homePath, homeDirectory)
        : processEnv["HERMES_HOME"]?.trim() ||
          (processEnv["LOCALAPPDATA"]
            ? `${processEnv["LOCALAPPDATA"]}/hermes`
            : expandHomePath("~/.hermes", homeDirectory));
    const orchestrationAdapter = yield* makeHermesAdapter(effectiveConfig, {
      instanceId,
      makeRuntime,
      turnEnd: (sessionId) => readHermesTurnEnd({ sessionId, storeFile: `${hermesHome}/state.db` }),
      selfInvocation,
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: eventLoggers.native,
          provider: DRIVER_KIND,
          threadId,
        }),
    });
    const textGeneration = yield* makeHermesTextGeneration(effectiveConfig, processEnv);

    const holdVersionTimeout = makeHermesVersionTimeoutHold<ReturnType<typeof stampIdentity>>();
    const checkProvider = checkHermesProviderStatus(effectiveConfig, processEnv).pipe(
      Effect.flatMap(({ snapshot, runtime }) =>
        effectiveConfig.enabled && snapshot.installed && snapshot.auth.status === "authenticated"
          ? readHermesUsageLimits({
              provider: runtime?.provider ?? "",
              environment: processEnv,
            }).pipe(Effect.map((usageLimits) => ({ ...snapshot, usageLimits })))
          : Effect.succeed(snapshot),
      ),
      Effect.map(stampIdentity),
      Effect.map(holdVersionTimeout),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<HermesSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialHermesProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichProviderSnapshotWithVersionAdvisory(currentSnapshot, maintenanceCapabilities, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap(publishSnapshot),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build Hermes snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );

    const auth = yield* makeCliAuth({
      instanceId,
      providerName: "Hermes",
      verify: probeHermesAuthenticated(effectiveConfig, processEnv).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "start",
              detail: cause.message,
            }),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
      signInHint:
        "Hermes has no usable credentials. Run `hermes acp --setup` in a terminal on this environment to choose a provider and model, then check again.",
      signOutHint: "Hermes signs out from its own CLI. Run `hermes logout` in a terminal.",
      onSettled: snapshot.refresh.pipe(Effect.asVoid),
    });

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration,
      auth,
    } satisfies ProviderInstance;
  }),
};
