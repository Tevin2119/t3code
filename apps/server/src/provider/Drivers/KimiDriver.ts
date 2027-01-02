// Kimi sign-in uses a device code from the CLI; sign-out uses the ACP auth.logout request.
import { KimiSettings } from "@t3tools/contracts/settings";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import { makeKimiTextGeneration } from "../../textGeneration/KimiTextGeneration.ts";
import {
  kimiLoginArgs,
  makeKimiAcpRuntime,
  parseKimiLoginChallenge,
} from "../acp/KimiAcpSupport.ts";
import { makeCliAuth } from "../CliAuth.ts";
import { ProviderDriverError } from "../Errors.ts";
import { kimiUsageReader, type KimiUsageReaderEnv } from "./kimiUsage.ts";
import { countKimiTurnEnds, readKimiTurnEnd } from "../acp/KimiTurnEnd.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { makeKimiAdapter, type KimiAdapterOptions } from "../KimiAdapter.ts";
import {
  buildInitialKimiProviderSnapshot,
  checkKimiProviderStatus,
  probeKimiAuthenticated,
} from "../KimiProvider.ts";
import { withKimiUsageLimits } from "../kimiUsageLimits.ts";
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

const decodeKimiSettings = Schema.decodeSync(KimiSettings);
const isSetupError = Schema.is(ProviderSetupError);

const DRIVER_KIND = ProviderDriverKind.make("kimi");
const UPDATE = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER_KIND,
  npmPackageName: "@moonshot-ai/kimi-code",
  nativeUpdate: null,
});

export type KimiDriverEnv =
  | Effect.Services<ReturnType<typeof makeKimiAdapter>>
  | IdAllocator.IdAllocatorV2
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | ProviderEventLoggers
  | ProviderLatestVersions.ProviderLatestVersions;

export const KimiDriver: ProviderDriver<KimiSettings, KimiDriverEnv, KimiUsageReaderEnv> = {
  driverKind: DRIVER_KIND,
  usage: kimiUsageReader,
  metadata: {
    displayName: "Kimi",
    supportsMultipleInstances: true,
  },
  configSchema: KimiSettings,
  defaultConfig: (): KimiSettings => decodeKimiSettings({}),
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
    const processEnv = yield* mergeProviderInstanceEnvironment(environment);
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
    const effectiveConfig = { ...config, enabled } satisfies KimiSettings;
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(UPDATE, {
        binaryPath: effectiveConfig.binaryPath || "kimi",
        env: processEnv,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );

    const makeRuntime: KimiAdapterOptions["makeRuntime"] = (input) =>
      makeKimiAcpRuntime({
        ...input,
        kimiSettings: effectiveConfig,
        environment: { ...processEnv, ...input.processEnvironment },
        childProcessSpawner: spawner,
      }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));

    // Where Kimi keeps its sessions: the home it was given, or its own.
    const kimiHome =
      processEnv["KIMI_CODE_HOME"]?.trim() ||
      expandHomePath("~/.kimi-code", yield* HostProcess.HomeDirectory);
    const withFiles = <A>(effect: Effect.Effect<A, never, FileSystem.FileSystem | Path.Path>) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    const orchestrationAdapter = yield* makeKimiAdapter(effectiveConfig, {
      instanceId,
      makeRuntime,
      countTurnEnds: (sessionId) => withFiles(countKimiTurnEnds({ sessionId, home: kimiHome })),
      turnEnd: (sessionId, endsBefore) =>
        withFiles(readKimiTurnEnd({ sessionId, home: kimiHome, endsBefore })),
      selfInvocation,
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: eventLoggers.native,
          provider: DRIVER_KIND,
          threadId,
        }),
    });
    const textGeneration = yield* makeKimiTextGeneration(effectiveConfig, processEnv);

    const checkProvider = checkKimiProviderStatus(effectiveConfig, processEnv).pipe(
      Effect.flatMap((snapshot) => withKimiUsageLimits(snapshot, processEnv)),
      Effect.map(stampIdentity),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<KimiSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialKimiProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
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
            detail: `Failed to build Kimi snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );

    const setupError = (operation: string, detail: string) =>
      new ProviderSetupError({ instanceId, operation, detail });

    const auth = yield* makeCliAuth({
      instanceId,
      providerName: "Kimi",
      login: {
        command: Effect.gen(function* () {
          const binary = effectiveConfig.binaryPath || "kimi";
          const resolved = yield* resolveSpawnCommand(
            binary,
            kimiLoginArgs(effectiveConfig.region),
            { env: processEnv },
          );
          return ChildProcess.make(resolved.command, resolved.args, {
            env: processEnv,
            shell: resolved.shell,
          });
        }).pipe(
          Effect.mapError(() =>
            setupError("start", "Kimi Code CLI (`kimi`) is not installed or not on PATH."),
          ),
        ),
        parseChallenge: parseKimiLoginChallenge,
        // The CLI prints "Code expires in 1800s"; expire the flow with it
        // rather than earlier, or the UI cancels a code that still works.
        timeoutMs: 1_800_000,
      },
      verify: probeKimiAuthenticated(effectiveConfig, processEnv).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
      signInHint: "Kimi sign-in did not complete. Start sign-in again.",
      // `kimi acp` advertises `auth.logout`, so sign-out is an ACP request
      // against a throwaway runtime rather than another CLI invocation.
      logout: Effect.fn("logout")(
        function* (stopSessions) {
          yield* stopSessions;
          // Built here rather than through the adapter's `makeRuntime`, whose
          // return type is narrowed to the session surface the adapter uses.
          const runtime = yield* makeKimiAcpRuntime({
            cwd: process.cwd(),
            clientInfo: { name: "t3-code-auth", version: "0.0.0" },
            kimiSettings: effectiveConfig,
            environment: processEnv,
            childProcessSpawner: spawner,
          }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));
          const initialized = yield* runtime.initialize();
          if (!initialized.agentCapabilities?.auth?.logout) {
            return yield* setupError(
              "logout",
              "This Kimi Code CLI version does not support sign-out. Update the CLI.",
            );
          }
          yield* runtime.request("logout", {});
        },
        Effect.scoped,
        Effect.mapError((cause) =>
          isSetupError(cause) ? cause : setupError("logout", "Kimi sign-out failed. Try again."),
        ),
      ),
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
