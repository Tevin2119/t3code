// The harness owns the API key. Headless auth verifies it; interactive setup belongs to dsh web.
import { DeepSeekSettings } from "@t3tools/contracts/settings";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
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
import { makeDeepSeekTextGeneration } from "../../textGeneration/DeepSeekTextGeneration.ts";
import {
  makeDeepSeekAcpRuntime,
  makeDeepSeekEnvironment,
  deepseekPermissionModeFor,
} from "../acp/DeepSeekAcpSupport.ts";
import { makeCliAuth } from "../CliAuth.ts";
import { ProviderDriverError } from "../Errors.ts";
import { deepseekUsageReader, type DeepSeekUsageReaderEnv } from "./deepseekUsage.ts";
import { makeDeepSeekAdapter, type DeepSeekAdapterOptions } from "../DeepSeekAdapter.ts";
import { readDeepSeekBalance } from "../deepseekBalance.ts";
import {
  buildInitialDeepSeekProviderSnapshot,
  checkDeepSeekProviderStatus,
  probeDeepSeekAuthenticated,
} from "../DeepSeekProvider.ts";
import { ProviderEventLoggers } from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";

const decodeDeepSeekSettings = Schema.decodeSync(DeepSeekSettings);

const DRIVER_KIND = ProviderDriverKind.make("deepseek");
const UPDATE = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER_KIND,
  npmPackageName: "@deepseek-ai/dsh",
  nativeUpdate: null,
});

export type DeepSeekDriverEnv =
  | Effect.Services<ReturnType<typeof makeDeepSeekAdapter>>
  | IdAllocator.IdAllocatorV2
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | ProviderEventLoggers
  | ProviderLatestVersions.ProviderLatestVersions;

export const DeepSeekDriver: ProviderDriver<
  DeepSeekSettings,
  DeepSeekDriverEnv,
  DeepSeekUsageReaderEnv
> = {
  driverKind: DRIVER_KIND,
  usage: deepseekUsageReader,
  metadata: {
    displayName: "DeepSeek",
    supportsMultipleInstances: true,
  },
  configSchema: DeepSeekSettings,
  defaultConfig: (): DeepSeekSettings => decodeDeepSeekSettings({}),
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
    const fileSystem = yield* FileSystem.FileSystem;
    const httpClient = yield* HttpClient.HttpClient;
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
    const processEnv = makeDeepSeekEnvironment(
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
    const effectiveConfig = { ...config, enabled } satisfies DeepSeekSettings;
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(UPDATE, {
        binaryPath: effectiveConfig.binaryPath || "dsh",
        env: processEnv,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );

    const makeRuntime: DeepSeekAdapterOptions["makeRuntime"] = (input) =>
      makeDeepSeekAcpRuntime({
        ...input,
        deepseekSettings: effectiveConfig,
        permissionMode: deepseekPermissionModeFor(input.runtimePolicy.runtimeMode) ?? "read-only",
        environment: { ...processEnv, ...input.processEnvironment },
        childProcessSpawner: spawner,
      }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));

    const orchestrationAdapter = yield* makeDeepSeekAdapter(effectiveConfig, {
      instanceId,
      makeRuntime,
      selfInvocation,
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: eventLoggers.native,
          provider: DRIVER_KIND,
          threadId,
        }),
    });
    const textGeneration = yield* makeDeepSeekTextGeneration(effectiveConfig, processEnv);

    // DeepSeek bills prepaid credit rather than plan windows: its balance goes with the check.
    const checkProvider = checkDeepSeekProviderStatus(effectiveConfig, processEnv).pipe(
      Effect.filterOrElse(
        (snapshot) => !(effectiveConfig.enabled && snapshot.installed),
        (snapshot) =>
          readDeepSeekBalance(processEnv).pipe(
            Effect.map((usageLimits) => ({ ...snapshot, usageLimits })),
          ),
      ),
      Effect.map(stampIdentity),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<DeepSeekSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialDeepSeekProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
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
            detail: `Failed to build DeepSeek snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );

    const auth = yield* makeCliAuth({
      instanceId,
      providerName: "DeepSeek",
      verify: probeDeepSeekAuthenticated(processEnv).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
      signInHint:
        "DeepSeek has no API key. Run `dsh web` in a terminal on this environment, save a key on its credentials page, then check again.",
      signOutHint:
        "The DeepSeek key is removed from the harness itself. Run `dsh web` and clear it on its credentials page.",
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
