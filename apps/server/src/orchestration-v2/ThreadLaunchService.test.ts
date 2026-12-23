import { cleanCandidate } from "../delivery/boardQa.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  seatCommandId,
  stageMessageId,
  engineStageNotice,
  turnCommandId,
} from "../delivery/boardTaskAttempts.ts";
import { assert, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CommandId,
  DeliveryError,
  EnvironmentId,
  IssueTrackerKind,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import { archivedBoardThreads } from "../delivery/archivedBoardThreads.ts";
import {
  boardTaskOf,
  boardTaskThreadCommandId,
  boardTaskThreadMarker,
} from "../delivery/boardThreadMarker.ts";
import { listBoardThreadRows } from "../delivery/boardThreadRows.ts";
import { linkedBoardTasks } from "../delivery/linkedBoardTasks.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import { listLinkedPullRequestThreads } from "../pullRequest/linkedThreads.ts";
import type * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

interface LaunchFixtureOptions {
  readonly workspaceRoot: string;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  } as const;

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-launch-test-",
    name: "thread-launch",
    baseDir: options.workspaceRoot,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
    ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
  });
  const overrides = Layer.mergeAll(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (service) =>
        ProjectService.ProjectService.of({
          ...service,
          getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
          getByWorkspaceRoot: () => Effect.succeedSome(project),
        }),
      ),
    ),
    Layer.succeed(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
        runForThread: (input) => {
          setupCalls.push(input);
          return options.runSetup?.(input) ?? Effect.succeed({ status: "no-script" as const });
        },
      }),
    ),
    Layer.effect(
      TextGeneration.TextGeneration,
      Effect.map(TextGeneration.TextGeneration, (service) =>
        TextGeneration.TextGeneration.of({
          ...service,
          generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
          generateBranchName:
            options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
        }),
      ),
    ),
    options.taskFolders ??
      layerTaskFoldersWithGit({
        workspaceRoot: options.workspaceRoot,
        trackedFolders: [],
        thread: null,
      }).pipe(Layer.orDie),
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (service) =>
        ManagedProjectFolders.ManagedProjectFolders.of({
          ...service,
          scratchRoot: Effect.succeedNone,
          settledScratchRoot: Effect.succeedNone,
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
          namedProjectsRoot: "/projects",
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(base));
  const layerLaunch = Layer.fresh(ThreadLaunch.layer).pipe(Layer.provideMerge(overrides));
  return {
    setupCalls,
    layer: Layer.merge(layerLaunch, EffectOutbox.layer.pipe(Layer.provide(overrides))),
  };
};

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

function launchInput(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

const preparationSettled = (threadId: ThreadId, afterSequence = 0) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const reviewPullRequest = {
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url: "https://github.com/acme/app/pull/42",
        };
        const request = {
          reviewPullRequest,
          ...launchInput({
            command: "command:launch:concurrent",
            message: "Race me",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        };
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        const winner = results.find(Exit.isSuccess);
        assert.isDefined(winner);
        const threadId = winner!.value.threadId;
        for (const result of results) {
          if (Exit.isSuccess(result)) {
            assert.equal(result.value.threadId, threadId);
            continue;
          }
          const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
          assert.equal(error._tag, "ThreadLaunchError");
          const retried = yield* launches.launch(request);
          assert.equal(retried.threadId, threadId);
        }

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.pullRequests, [
          {
            ...reviewPullRequest,
            source: "agent",
            reviewTarget: true,
            linkedAt: DateTime.formatIso(projection.thread.createdAt),
            snapshot: null,
            stack: null,
          },
        ]);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettled(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a client without a base can launch in a plain folder but must choose a branch in a Git repository",
  () =>
    withGitRepo("launch-check-project-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plain = (yield* Path.Path).join(tmp, "plain");
        yield* fs.makeDirectory(plain);
        const request = { projectId, workspaceStrategy: { type: "worktree" } } as const;
        const resolve = Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy(request),
        );
        assert.deepEqual(
          yield* resolve.pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: plain }).layer)),
          { type: "root" },
        );
        const error = yield* resolve.pipe(
          Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer),
          Effect.flip,
        );
        assert.instanceOf(error, ThreadLaunch.ThreadLaunchBaseRefRequiredError);
        const selected = yield* Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              plainProjectBaseRef: "release",
              repositories: [{ path: repo }],
            },
          }),
        ).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: tmp }).layer));
        assert.deepEqual(selected, {
          type: "worktree",
          baseRef: "release",
          repositories: [{ path: repo }],
        });
      }),
    ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
      );
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run.outputSchema, outputSchema);
      assert.isUndefined(next.run.output);

      const unusable = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInput({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettled(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId,
              title: "Asker",
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInput({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal((yield* preparationSettled(below.threadId)).runs[0]?.status, "failed");
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInput({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettled(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal(yield* readRan, "create\n");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo, git }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(repo + "/pnpm-lock.yaml", "lockfileVersion: '9.0'");
      yield* git.execute({ operation: "launch-test", cwd: repo, args: ["add", "pnpm-lock.yaml"] });
      yield* git.execute({
        operation: "launch-test",
        cwd: repo,
        args: ["commit", "-m", "lockfile"],
      });
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        prepareBoardDependencies: true,
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal((yield* preparationSettled(limited.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        prepareBoardDependencies: true,
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal((yield* preparationSettled(full.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 1);
      assert.equal(fixture.setupCalls[0]?.preparePnpm, true);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "cancels tracked worktree setup before provider work is released and cleans up the worktree",
  () =>
    withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: () =>
            Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInput({
            command: "command:launch:cancel-setup",
            thread: "thread:cancel-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(setupEntered);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
          assert.isTrue(yield* tracker.cancel(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.runs[0]?.status, "failed");
          assert.isNull(projection.thread.worktreePath);
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
          );
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live("a custom generated branch name that is taken gets a free suffix", () =>
  withGitRepo("launch-custom-taken-", ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({
        operation: "launch-test",
        cwd: repo,
        args: ["branch", "generated-branch"],
      });
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        serverSettings: { branchNamingMode: "custom" },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:custom-taken",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        const settled = yield* preparationSettled(launched.threadId);
        assert.equal(settled.runs[0]?.status, "starting");
        assert.equal(settled.thread.branch, "generated-branch-1");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("keeps a board task's thread out of both lists, however often it is created", () => {
  const harness = makeLaunchFixture({ workspaceRoot: process.cwd() });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* launches.launch(
      launchInput({ command: "command:top-level", thread: "thread:top-level" }),
    );
    const task = boardTaskOf("board-1", "task-7")!;
    const threadId = ThreadId.make("thread:board-task");
    const create = threads.dispatch({
      type: "thread.create",
      commandId: boardTaskThreadCommandId(task),
      threadId,
      projectId,
      title: "Task 7",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "system",
      creationSource: "server",
      engineIntake: boardTaskThreadMarker(task),
    });
    const first = yield* create;
    const repeated = yield* create;
    // The receipt answers the second create with the first one's events.
    assert.deepEqual(
      repeated.storedEvents.map((stored) => stored.sequence),
      first.storedEvents.map((stored) => stored.sequence),
    );
    const { thread } = yield* threads.getProjectThreadRecords({ projectId, threadId }, []);
    assert.equal(thread.lineage.engineIntake, "board-task:board-1:task-7");
    for (const includeSubagents of [false, true]) {
      const listed = yield* threads.listProjectThreads({ projectId, includeSubagents });
      assert.deepEqual(
        listed.map((entry) => entry.id),
        [ThreadId.make("thread:top-level")],
      );
    }
    // The board reaches it by its marker: among the live ones, and once archived among those.
    const rows = (archived: boolean) =>
      listBoardThreadRows({ archived }).pipe(
        Effect.map((found) => found.map((row) => ({ threadId: row.threadId, task: row.task }))),
      );
    assert.deepEqual(yield* rows(false), [{ threadId, task }]);
    assert.deepEqual(yield* rows(true), []);
    // Linked to a pull request and an issue, it shows as its task: by the engine's title when the
    // engine answers, by the thread's own when it does not. The list of linked threads leaves it out.
    const pullRequest = { host: "github.com", repository: "acme/api", number: 7 };
    const issue = {
      tracker: IssueTrackerKind.make("github"),
      host: "github.com",
      scope: "acme/api",
      key: "42",
    };
    yield* threads.dispatch({
      type: "thread.pull-request.link",
      commandId: CommandId.make("command:board-task-pr"),
      threadId,
      ...pullRequest,
      url: "https://github.com/acme/api/pull/7",
      source: "created",
    });
    yield* threads.dispatch({
      type: "thread.issue.link",
      commandId: CommandId.make("command:board-task-issue"),
      threadId,
      ...issue,
      projectId,
      url: "https://github.com/acme/api/issues/42",
      displayKey: "#42",
      title: "Issue",
      source: "manual",
    });
    const lanes = Effect.succeed({
      readAt: "2026-11-22T10:00:00.000Z",
      body: { lanes: [{ cards: [{ id: "task-7", title: "The engine's title" }] }] },
    });
    const asTask = (title: string, ended = false) => [
      { board: "board-1", taskId: "task-7", title, ended },
    ];
    assert.deepEqual(yield* linkedBoardTasks({ pullRequest }, lanes), asTask("The engine's title"));
    assert.deepEqual(yield* linkedBoardTasks({ issue }, null), asTask("Task 7"));
    assert.deepEqual(
      yield* linkedBoardTasks({ pullRequest: { ...pullRequest, number: 8 } }, lanes),
      [],
    );
    assert.deepEqual((yield* listLinkedPullRequestThreads(pullRequest)).threads, []);
    yield* threads.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("command:archive-board-task"),
      threadId,
    });
    assert.deepEqual(yield* rows(false), []);
    assert.deepEqual(yield* rows(true), [{ threadId, task }]);
    // The task ended and its conversation is archived: the row stays, told as ended.
    assert.deepEqual(yield* linkedBoardTasks({ pullRequest }, null), asTask("Task 7", true));
    // The board's archive says how the task stands, which decides whether a restore is offered.
    const here = "environment-here";
    const standing = (
      card: Record<string, unknown> | null,
      detail: "gone" | "down" | Record<string, unknown> = "gone",
    ) =>
      archivedBoardThreads(here, (path) =>
        path.startsWith("/api/lanes")
          ? card === null
            ? Effect.fail(new DeliveryError({ reason: "unreachable", detail: "down" }))
            : Effect.succeed({
                readAt: "2026-11-22T10:00:00.000Z",
                body: { lanes: [{ cards: "id" in card ? [card] : [] }] },
              })
          : typeof detail === "object"
            ? Effect.succeed({ readAt: "2026-11-22T10:00:00.000Z", body: detail })
            : Effect.fail(
                new DeliveryError({
                  reason: detail === "gone" ? "refused" : "unreachable",
                  detail,
                  ...(detail === "gone" ? { status: 404 } : {}),
                }),
              ),
      ).pipe(Effect.map((result) => result.threads.map((entry) => entry.task)));
    const card = { id: "task-7", state: "running" };
    // Its link is free, or names this thread: restoring it makes it the task's conversation.
    assert.deepEqual(yield* standing({ ...card, boardThread: null }), ["open"]);
    assert.deepEqual(yield* standing({ ...card, boardThread: { environmentId: here, threadId } }), [
      "open",
    ]);
    // Another conversation holds the task, or it is on its way to another machine: no restore.
    assert.deepEqual(
      yield* standing({ ...card, boardThread: { environmentId: "other", threadId } }),
      ["held"],
    );
    assert.deepEqual(yield* standing({ ...card, state: "moving", boardThread: null }), ["held"]);
    // Not in the lanes and the engine answers 404 for it: deleted. Any other answer, or an
    // engine that is away or not asked, is unknown, never deleted and never restorable.
    assert.deepEqual(yield* standing({}), ["deleted"]);
    assert.deepEqual(yield* standing({}, { state: "closed" }), ["unknown"]);
    assert.deepEqual(yield* standing({}, {}), ["unknown"]);
    // Another conversation holds a task the lanes leave out, or list on a card this build cannot
    // read: held.
    const elsewhere = { state: "running", boardThread: { environmentId: "other", threadId } };
    assert.deepEqual(yield* standing({}, elsewhere), ["held"]);
    assert.deepEqual(yield* standing({ id: "task-7", state: 7 }, elsewhere), ["held"]);
    // A task that moved away is in no lane, and the engine still answers for it: held, unless
    // it kept this thread as its conversation.
    assert.deepEqual(yield* standing({}, { state: "moved", boardThread: null }), ["held"]);
    assert.deepEqual(
      yield* standing({}, { state: "moved", boardThread: { environmentId: "other", threadId } }),
      ["held"],
    );
    assert.deepEqual(
      yield* standing({}, { state: "moved", boardThread: { environmentId: here, threadId } }),
      ["open"],
    );
    assert.deepEqual(yield* standing({}, "down"), ["unknown"]);
    assert.deepEqual(yield* standing(null), ["unknown"]);
    assert.deepEqual(
      (yield* archivedBoardThreads(here, null)).threads.map((entry) => entry.task),
      ["unknown"],
    );
    // The row carries the thread's revision, which every archive and restore raises: it is what
    // lets a restored thread be archived anew instead of being answered by the first archive.
    const revision = (archived: boolean) =>
      listBoardThreadRows({ archived }).pipe(Effect.map((found) => found[0]!.revision));
    const seen = [yield* revision(true)];
    for (const round of [1, 2]) {
      yield* threads.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make(`command:restore-board-task-${round}`),
        threadId,
      });
      seen.push(yield* revision(false));
      yield* threads.dispatch({
        type: "thread.archive",
        commandId: CommandId.make(`command:archive-board-task-${round}`),
        threadId,
      });
      seen.push(yield* revision(true));
    }
    assert.isTrue(seen[0]! > 0);
    assert.deepEqual(
      seen,
      seen.toSorted((a, b) => a - b),
    );
    assert.equal(new Set(seen).size, seen.length);
  }).pipe(Effect.provide(Layer.merge(harness.layer, SqlitePersistence.layerMemory)));
});

it.live("an archived thread receives no message, a board task's or any other", () => {
  const harness = makeLaunchFixture({ workspaceRoot: process.cwd() });
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const create = (name: string, engineIntake?: string) =>
      threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`command:create:${name}`),
        threadId: ThreadId.make(`thread:${name}`),
        projectId,
        title: name,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "system",
        creationSource: "server",
        ...(engineIntake === undefined ? {} : { engineIntake }),
      });
    // The command the web composer sends.
    const send = (name: string) =>
      threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:send:${name}`),
        threadId: ThreadId.make(`thread:${name}`),
        messageId: MessageId.make(`message:${name}`),
        createdBy: "user",
        creationSource: "web",
        text: "Still there?",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
    const received = (name: string) =>
      threads
        .getProjectThreadRecords({ projectId, threadId: ThreadId.make(`thread:${name}`) }, [
          "runs",
          "messages",
        ])
        .pipe(Effect.map((records) => [records.runs.length, records.messages.length]));
    const marker = boardTaskThreadMarker(boardTaskOf("board-1", "task-9")!);
    yield* create("archived-board", marker);
    yield* create("archived-ordinary");
    yield* create("live-board", boardTaskThreadMarker(boardTaskOf("board-1", "task-10")!));
    for (const name of ["archived-board", "archived-ordinary"]) {
      yield* threads.dispatch({
        type: "thread.archive",
        commandId: CommandId.make(`command:archive:${name}`),
        threadId: ThreadId.make(`thread:${name}`),
      });
      const refused = yield* Effect.flip(send(name));
      assert.equal(refused._tag, "OrchestratorThreadArchivedError");
      assert.equal(
        refused.message,
        `Thread thread:${name} is archived and cannot receive messages.`,
      );
      assert.deepEqual(yield* received(name), [0, 0]);
    }
    yield* send("live-board");
    assert.deepEqual(yield* received("live-board"), [1, 1]);
  }).pipe(Effect.provide(harness.layer));
});

it.live(
  "a worktree child of a thread at the root of a plain folder with more than 8 repositories gets a checkout",
  () =>
    withGitRepo("launch-child-many-repos-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: 9 }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: repositories.map((repository) => ({
            path: repository,
            name: path.basename(repository),
          })),
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-many-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            // delegate_task has no way to name repositories, so a parent at the project root
            // must still get a worktree child that holds some of them.
            const exit = yield* Effect.exit(
              launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
            assert.isTrue(Exit.isSuccess(exit), String(exit));
            assert.deepStrictEqual(
              Exit.isSuccess(exit) ? exit.value?.map((repository) => repository.path) : null,
              repositories,
            );
            // A layout command chooses its own checkouts from an empty selection.
            yield* fs.writeFileString(
              path.join(umbrella, "t3.json"),
              JSON.stringify({ worktreeLayout: { create: "true" } }),
            );
            assert.isUndefined(
              yield* launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live(
  "a worktree child of a root thread with more than 8 discovered repositories skips a broken one",
  () =>
    withGitRepo("launch-child-broken-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const count = 9;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: count }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        // Make one auto-discovered nested repository unable to create a worktree.
        yield* fs.writeFileString(path.join(repositories.at(-1)!, ".git", "worktrees"), "");
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-broken-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const taskFolders = yield* TaskFolders.TaskFolders;
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, taskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const childRepositories = yield* launches.childWorktreeRepositories({
              projectId,
              parentWorktreePath: null,
            });
            const launched = yield* launches.launch({
              ...launchInput({
                command: "launch:child-broken",
                thread: "thread:child-broken",
                message: "Start",
                workspace: {
                  type: "worktree",
                  baseRef: "HEAD",
                  // As delegate_task passes them for a parent at the project root.
                  ...(childRepositories === undefined
                    ? {}
                    : { repositories: childRepositories, discoveredOptional: true }),
                },
              }),
              createdBy: "agent",
              creationSource: "mcp",
            });
            const settled = yield* preparationSettled(launched.threadId);
            assert.equal(settled.runs[0]?.status, "starting");
            const worktreePath = settled.thread.worktreePath;
            assert(worktreePath !== null);
            const createdFolder = yield* taskFolders.find(worktreePath);
            assert.lengthOf(createdFolder?.repositories ?? [], count - 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("checks a board child again after setup and refuses release if authority expired", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const fixture = makeLaunchFixture({
      workspaceRoot: process.cwd(),
      runSetup: () =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const commandId = seatCommandId(ThreadId.make("board-task:work:task-7"), "att-delayed");
      const threadId = IdAllocator.derive.delegatedTaskThread({ commandId });
      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:delayed"),
        threadId,
        projectId,
        title: "Delayed worker",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "system",
        creationSource: "server",
      });
      yield* threads.dispatch({
        type: "message.dispatch",
        threadId,
        commandId,
        messageId: IdAllocator.derive.delegatedTaskMessage({ commandId }),
        text: "Delayed",
        attachments: [],
        dispatchMode: {
          type: "defer_start",
          workspaceStrategy: { type: "existing_worktree", worktreePath: process.cwd() },
        },
        createdBy: "user",
        creationSource: "web",
      });
      const runId = (yield* threads.getThreadProjection(threadId)).runs[0]!.id;
      let active = true;
      let checks = 0;
      yield* (yield* ThreadLaunch.ThreadLaunchService).prepareRun({
        commandId,
        threadId,
        runId,
        authorizeRelease: Effect.sync(() => {
          checks++;
          return active;
        }),
      });
      yield* Deferred.await(entered);
      assert.equal(checks, 0);
      active = false;
      yield* Deferred.succeed(finish, undefined);
      const settled = yield* preparationSettled(threadId);
      assert.equal(checks, 1);
      assert.equal(settled.runs[0]?.status, "failed");
      assert.isFalse(yield* threads.hasReceipt(CommandId.make(commandId + ":release")));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "retries ordinary native v2 with a fresh command but never releases a lead seat without authority",
  () =>
    Effect.gen(function* () {
      const fixture = makeLaunchFixture({ workspaceRoot: process.cwd() });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const launch = yield* ThreadLaunch.ThreadLaunchService;
        for (const lead of [false, true]) {
          const attemptId = lead ? "att-lead" : "att-v2";
          const parentThreadId = ThreadId.make("board-task:work:" + attemptId);
          const commandId = seatCommandId(parentThreadId, attemptId);
          const threadId = IdAllocator.derive.delegatedTaskThread({ commandId });
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:" + attemptId),
            threadId: parentThreadId,
            projectId,
            title: "Parent",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "system",
            creationSource: "server",
          });
          const messageId = stageMessageId(attemptId);
          const notification = engineStageNotice("build", [
            {
              attemptId,
              seat: "builder",
              childThreadId: threadId,
              modelSelection,
              access: "full",
              worktreePath: process.cwd(),
              ...(lead ? { leadRun: { id: "lead-run" } } : {}),
            },
          ]);
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: turnCommandId(messageId),
            threadId: parentThreadId,
            messageId,
            text: notification.summary,
            notification,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });
          const parent = (yield* threads.getThreadProjection(parentThreadId)).runs[0]!;
          yield* threads.dispatch({
            type: "delegated_task.request",
            commandId,
            parentThreadId,
            parentRunId: parent.id,
            parentNodeId: parent.rootNodeId!,
            teamChat: { stage: "engine", sourceRunId: parent.id, seat: "builder" },
            task: "Build",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "system",
            creationSource: "server",
            workspaceStrategy: { type: "existing_worktree", worktreePath: process.cwd() },
            completionWake: "settled_only",
          });
          const runId = (yield* threads.getThreadProjection(threadId)).runs[0]!.id;
          yield* launch.prepareRun({
            threadId,
            runId,
            commandId,
            authorizeRelease: Effect.succeed(false),
          });
          assert.equal((yield* preparationSettled(threadId)).runs[0]?.status, "failed");
          const retry = CommandId.make("retry:" + attemptId);
          const afterSequence = yield* threads.getThreadEventSequence(threadId);
          yield* launch.retryPreparation({ threadId, runId, commandId: retry });
          const settled = yield* preparationSettled(threadId, afterSequence);
          assert.equal(settled.runs[0]?.status, lead ? "failed" : "starting");
          assert.equal(yield* threads.hasReceipt(CommandId.make(retry + ":release")), !lead);
        }
      }).pipe(Effect.provide(fixture.layer));
    }),
);

it.live("never substitutes another revision for a missing or moved candidate", () =>
  withGitRepo("launch-pinned-", ({ repo, git }) =>
    Effect.gen(function* () {
      const { commitSha } = yield* git.resolveCommit({ cwd: repo, revision: "HEAD" });
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          git
            .execute({
              operation: "launch-test",
              cwd: worktreePath!,
              args: ["commit", "--allow-empty", "-m", "fixture setup moved HEAD"],
            })
            .pipe(Effect.orDie, Effect.as({ status: "no-script" as const })),
      });
      yield* Effect.gen(function* () {
        const launch = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        for (const [name, baseRef] of [
          ["missing", "b".repeat(40)],
          ["moved", commitSha],
        ] as const) {
          const input = launchInput({
            command: "command:pinned:" + name,
            thread: "thread:pinned:" + name,
            message: "Check",
            workspace: { type: "worktree", baseRef, startFromOrigin: false },
          });
          const result = yield* launch.launch(input).pipe(Effect.result);
          if (result._tag === "Failure") {
            assert.equal(name, "missing");
            assert.equal(result.failure._tag, "ThreadLaunchBaseRefError");
            continue;
          }
          const settled = yield* preparationSettled(result.success.threadId);
          assert.equal(settled.runs[0]?.status, "failed");
          assert.isFalse(yield* threads.hasReceipt(CommandId.make(input.commandId + ":release")));
        }
        assert.lengthOf(fixture.setupCalls, 1);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "checks the delegated QA worktree after execution against its prepared path and commit",
  () =>
    withGitRepo("launch-qa-", ({ repo, git }) =>
      Effect.gen(function* () {
        const { commitSha } = yield* git.resolveCommit({ cwd: repo, revision: "HEAD" });
        const fixture = makeLaunchFixture({ workspaceRoot: repo });
        yield* Effect.gen(function* () {
          const launch = yield* ThreadLaunch.ThreadLaunchService;
          const delegatedFrom = {
            environmentId: EnvironmentId.make("coordinator"),
            threadId: ThreadId.make("lead"),
            title: "Lead",
            boardCheck: {
              candidate: commitSha,
              assignment: "assignment",
              role: "test" as const,
              checklist: "checklist",
            },
          };
          const launched = yield* launch.launch({
            ...launchInput({
              command: "command:qa",
              thread: "thread:qa",
              message: "Check",
              workspace: { type: "worktree", baseRef: commitSha, startFromOrigin: false },
            }),
            createdBy: "agent",
            creationSource: "mcp",
            linkOrigin: {
              sessionId: "mcp-session:linked",
              label: "Coordinator",
              access: "full-access",
            },
            delegatedFrom,
          });
          const settled = yield* preparationSettled(launched.threadId);
          assert.deepEqual(settled.thread.delegatedFrom, delegatedFrom);
          const cwd = settled.thread.worktreePath!;
          const run = settled.runs[0]!;
          assert.isTrue(yield* cleanCandidate(git, cwd, run, commitSha));
          assert.isFalse(yield* cleanCandidate(git, repo, run, commitSha));
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(cwd + "/.qa");
          yield* fs.writeFileString(cwd + "/.qa/result.txt", "ok");
          assert.isTrue(yield* cleanCandidate(git, cwd, run, commitSha));
          yield* git.execute({
            operation: "launch-test",
            cwd,
            args: ["add", "-f", ".qa/result.txt"],
          });
          assert.isFalse(yield* cleanCandidate(git, cwd, run, commitSha));
          yield* git.execute({
            operation: "launch-test",
            cwd,
            args: ["reset", "--", ".qa/result.txt"],
          });
          assert.isTrue(yield* cleanCandidate(git, cwd, run, commitSha));
          yield* fs.writeFileString(cwd + "/mutation", "changed");
          assert.isFalse(yield* cleanCandidate(git, cwd, run, commitSha));
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);
