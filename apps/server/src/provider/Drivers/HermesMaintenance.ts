import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  isNixStoreCommandPath,
  makeCachedProviderMaintenanceResolution,
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  normalizeCommandPath,
  resolveProviderMaintenanceCapabilitiesEffect,
  type ProviderMaintenanceCapabilitiesResolver,
  type ProviderMaintenanceResolutionContext,
  type ProviderMaintenanceResolverServices,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { resolveSpawnCommand } from "@t3tools/shared/shell";

const DRIVER = ProviderDriverKind.make("hermes");
// PyPI's `hermes-agent` lags the releases and npm's is an unofficial bridge.
const LATEST_RELEASE = "https://api.github.com/repos/NousResearch/hermes-agent/releases/latest";
const decodeRelease = Schema.decodeUnknownEffect(Schema.Struct({ tag_name: Schema.String }));
const UPSTREAM_REPOSITORY = "NousResearch/hermes-agent";
const UPSTREAM_REMOTE =
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)NousResearch\/hermes-agent(?:\.git)?\/?$/i;
const decodeCompare = Schema.decodeUnknownEffect(Schema.Struct({ behind_by: Schema.Number }));

/** Whether a commit is already part of upstream's main branch; false when that is not known. */
export type IsUpstreamCommit = (sha: string) => Effect.Effect<boolean>;

/** Runs a short, non-interactive command and returns its stdout when it exits 0, else null. */
const readCommandOutput = Effect.fn("HermesMaintenance.readCommandOutput")(function* (
  command: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const run = Effect.gen(function* () {
    const probeEnv = { ...env, GIT_TERMINAL_PROMPT: "0" };
    // Windows `hermes.cmd` wrappers need the shell, as the status probe and updater give them.
    const resolved = yield* resolveSpawnCommand(command, args, { env: probeEnv, extendEnv: true });
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        env: probeEnv,
        extendEnv: true,
        shell: resolved.shell,
        stdin: "ignore",
        stderr: "ignore",
        // The timeout interrupts with SIGTERM and waits; a launcher that ignores it would hang.
        forceKillAfter: "1 second",
      }),
    );
    yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));
    const [stdout, exitCode] = yield* Effect.all(
      [collectUint8StreamText({ stream: child.stdout, maxBytes: 4096 }), child.exitCode],
      { concurrency: "unbounded" },
    );
    return Number(exitCode) === 0 ? stdout.text : null;
  });
  return yield* run.pipe(
    Effect.scoped,
    Effect.timeoutOption("20 seconds"),
    Effect.map(Option.getOrNull),
    Effect.orElseSucceed(() => null),
  );
});

/** The install method and directory `hermes --version` reports, each null when it is silent. */
export function parseHermesInstall(output: string): {
  readonly method: string | null;
  readonly directory: string | null;
} {
  const field = (name: string) =>
    new RegExp(`^[ \\t]*${name}:[ \\t]*(\\S.*?)[ \\t]*$`, "im").exec(output)?.[1] ?? null;
  return {
    method: field("Install method")?.toLowerCase() ?? null,
    directory: field("Install directory"),
  };
}

const isHermesCheckout = Effect.fn("HermesMaintenance.isCheckout")(function* (candidate: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.all([
    fs.exists(path.join(candidate, ".git")),
    fs.exists(path.join(candidate, "pyproject.toml")),
  ]).pipe(
    Effect.map((found) => found.every(Boolean)),
    Effect.orElseSucceed(() => false),
  );
});

/**
 * The checkout a Hermes launcher runs, or null. Hermes names its own install, which finds
 * checkouts behind wrapper scripts; older builds that do not are located from the launcher:
 * the official installer runs the checkout from `<checkout>/venv`, with a launcher in a `bin`
 * beside the checkout on Windows.
 */
const findHermesCheckout = Effect.fn("HermesMaintenance.findCheckout")(function* (
  context: ProviderMaintenanceResolutionContext,
) {
  const path = yield* Path.Path;
  const output = yield* readCommandOutput(context.resolvedCommandPath, ["--version"], context.env);
  const reported = parseHermesInstall(output ?? "");
  if (reported.method !== null) {
    return reported.method === "git" &&
      reported.directory !== null &&
      (yield* isHermesCheckout(reported.directory))
      ? reported.directory
      : null;
  }
  for (const commandPath of [context.realCommandPath, context.resolvedCommandPath]) {
    const binDirectory = path.dirname(commandPath);
    const parent = path.dirname(binDirectory);
    const candidates = [
      ...(path.basename(parent).toLowerCase() === "venv" ? [path.dirname(parent)] : []),
      path.join(parent, "hermes-agent"),
    ];
    for (const candidate of candidates) {
      if (yield* isHermesCheckout(candidate)) return candidate;
    }
  }
  return null;
});

/**
 * Commits on the checkout's branch that its upstream lacks, or null when git cannot say.
 * `hermes update` resets a diverged tracked branch to its remote, which discards them.
 */
const countUnpushedCommits = (checkout: string, env: NodeJS.ProcessEnv) =>
  readCommandOutput("git", ["-C", checkout, "rev-list", "--count", "@{upstream}..HEAD"], env).pipe(
    Effect.map((stdout) => {
      const text = stdout?.trim() ?? "";
      return /^\d+$/.test(text) ? Number(text) : null;
    }),
  );

/**
 * The installer's shallow checkout shares no history with an upstream tip fetched at depth 1,
 * so git counts upstream's own commits as unpushed. The commit is then looked up on upstream.
 */
const isShallowUpstreamCommit = Effect.fn("HermesMaintenance.isShallowUpstreamCommit")(function* (
  checkout: string,
  env: NodeJS.ProcessEnv,
  isUpstreamCommit: IsUpstreamCommit,
) {
  const [shallow, head, upstream] = (
    (yield* readCommandOutput(
      "git",
      [
        "-C",
        checkout,
        "rev-parse",
        "--is-shallow-repository",
        "HEAD",
        "--abbrev-ref",
        "@{upstream}",
      ],
      env,
    )) ?? ""
  )
    .split("\n")
    .map((line) => line.trim());
  if (shallow !== "true" || upstream !== "origin/main" || !/^[0-9a-f]{40}$/.test(head ?? "")) {
    return false;
  }
  const origin = yield* readCommandOutput(
    "git",
    ["-C", checkout, "config", "--get", "remote.origin.url"],
    env,
  );
  return UPSTREAM_REMOTE.test(origin?.trim() ?? "") && (yield* isUpstreamCommit(head!));
});

/**
 * The home that owns the checkout when the instance's own home only borrows it, else null.
 * The official installer puts the checkout at `<home>/hermes-agent`. The updater pauses the
 * gateways of the home it runs in, so under a borrowing home the owner's keep the venv locked.
 */
const findOwningHome = Effect.fn("HermesMaintenance.findOwningHome")(function* (
  checkout: string,
  env: NodeJS.ProcessEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const instanceHome = env.HERMES_HOME?.trim();
  if (!instanceHome || path.basename(checkout).toLowerCase() !== "hermes-agent") return null;
  const owner = path.dirname(checkout);
  const fromOwner = path.relative(normalizeCommandPath(owner), normalizeCommandPath(instanceHome));
  // The owner itself, or one of its profiles, already sees the owner's gateways.
  if (!fromOwner.startsWith("..") && !path.isAbsolute(fromOwner)) return null;
  return (yield* fs.exists(path.join(owner, "config.yaml")).pipe(Effect.orElseSucceed(() => false)))
    ? owner
    : null;
});

/**
 * `hermes update` pulls a git checkout and reinstalls its dependencies. Other installs
 * (pip, uv, Docker, Nix) are replaced by the tool that made them, so they stay manual.
 */
export const makeHermesMaintenance = (
  isUpstreamCommit: IsUpstreamCommit,
): ProviderMaintenanceCapabilitiesResolver => ({
  resolve: Effect.fn("HermesMaintenance.resolve")(function* (context) {
    if (!context) {
      return makeManualOnlyProviderMaintenanceCapabilities({
        provider: DRIVER,
        packageName: null,
      });
    }
    const checkout = [context.resolvedCommandPath, context.realCommandPath].some(
      isNixStoreCommandPath,
    )
      ? null
      : yield* findHermesCheckout(context);
    // An unknown count is treated as unsafe, so a failed check never runs the updater.
    const unpushed = checkout === null ? null : yield* countUnpushedCommits(checkout, context.env);
    if (
      checkout === null ||
      unpushed === null ||
      (unpushed !== 0 && !(yield* isShallowUpstreamCommit(checkout, context.env, isUpstreamCommit)))
    ) {
      return makeManualOnlyProviderMaintenanceCapabilities({
        provider: DRIVER,
        packageName: null,
        installPath: context.realCommandPath,
        manualCommand: "hermes update",
      });
    }
    const owningHome = yield* findOwningHome(checkout, context.env);
    return makeProviderMaintenanceCapabilities({
      provider: DRIVER,
      packageName: null,
      updateExecutable: context.resolvedCommandPath,
      // Nothing answers the updater's prompts; --yes takes their defaults instead of blocking.
      updateArgs: ["update", "--yes"],
      updateLockKey: `hermes-git:${normalizeCommandPath(checkout)}`,
      platform: context.platform,
      env: owningHome === null ? context.env : { ...context.env, HERMES_HOME: owningHome },
    });
  }),
});

export const hermesMaintenance = makeHermesMaintenance(() => Effect.succeed(false));

export const makeHermesMaintenanceResolution = Effect.fn("HermesMaintenance.make")(function* (
  options: Parameters<typeof resolveProviderMaintenanceCapabilitiesEffect>[1],
) {
  const services = yield* Effect.context<ProviderMaintenanceResolverServices>();
  const client = yield* HttpClient.HttpClient;
  const lookupLatestVersion = client
    .execute(
      HttpClientRequest.get(LATEST_RELEASE).pipe(
        HttpClientRequest.setHeader("accept", "application/vnd.github+json"),
        HttpClientRequest.setHeader("user-agent", "t3code"),
      ),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.flatMap(decodeRelease),
      Effect.map((release) => /^v?(\d+\.\d+\.\d+)$/.exec(release.tag_name.trim())?.[1] ?? null),
      Effect.timeoutOption("4 seconds"),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );
  const isUpstreamCommit: IsUpstreamCommit = (sha) =>
    client
      .execute(
        HttpClientRequest.get(
          `https://api.github.com/repos/${UPSTREAM_REPOSITORY}/compare/${sha}...main?per_page=1`,
        ).pipe(
          HttpClientRequest.setHeader("accept", "application/vnd.github+json"),
          HttpClientRequest.setHeader("user-agent", "t3code"),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.flatMap(decodeCompare),
        // Nothing reachable from the commit is missing from main.
        Effect.map((compare) => compare.behind_by === 0),
        Effect.timeoutOption("4 seconds"),
        Effect.map(Option.getOrElse(() => false)),
        Effect.orElseSucceed(() => false),
      );
  const resolveInstallation = yield* makeCachedProviderMaintenanceResolution(
    resolveProviderMaintenanceCapabilitiesEffect(
      makeHermesMaintenance(isUpstreamCommit),
      options,
    ).pipe(Effect.provideContext(services)),
  );
  const resolve: typeof resolveInstallation = (refreshOptions) =>
    resolveInstallation(refreshOptions).pipe(
      Effect.map((capabilities) => ({
        ...capabilities,
        latestVersion: null,
        latestVersionCacheKey: LATEST_RELEASE,
        lookupLatestVersion,
      })),
    );
  return resolve;
});
