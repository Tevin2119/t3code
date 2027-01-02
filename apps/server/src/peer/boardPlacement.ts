import { type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import {
  CLIENT_SETTINGS_FILE_NAME,
  decodeClientSettingsJson,
} from "@t3tools/shared/clientSettingsFile";
import { chooseLoadBalancedEnvironment } from "@t3tools/shared/loadBalancing";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { packCandidate } from "./boardCandidate.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import * as ServerConfig from "../config.ts";
import { boardTaskOfMarker } from "../delivery/boardThreadMarker.ts";
import * as DeliveryService from "../delivery/DeliveryService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import type { PeerForwarding } from "./PeerForwarding.ts";

const decodeBoards = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({ id: Schema.String, linkedVisibility: Schema.optional(Schema.String) }),
  ),
);

const decodeTask = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    state: Schema.String,
    team: Schema.String,
    held: Schema.Boolean,
    linkedHidden: Schema.Boolean,
    target: Schema.Struct({ ok: Schema.Boolean, path: Schema.String, base: Schema.String }),
    boardThread: Schema.Struct({ environmentId: Schema.String, threadId: Schema.String }),
    card: Schema.Struct({
      set: Schema.String,
      run: Schema.Struct({ id: Schema.String, candidate: Schema.String }),
    }),
  }),
);

const refuse = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

// Web clients keep their own preferences. Only a host-owned file can opt a
// server into placement, and only explicitly weighted peers are eligible.
export const SERVER_BOARD_SETTINGS = "board-placement.json";
export const makeBoardPlacement = Effect.gen(function* () {
  const git = Option.getOrUndefined(yield* Effect.serviceOption(Git.GitVcsDriver));
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig.ServerConfig));
  const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const paths = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
  const delivery = Option.getOrUndefined(
    yield* Effect.serviceOption(DeliveryService.DeliveryService),
  );

  return Effect.fn("RemoteDelegation.placeBoardWork")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    input: OrchestratorMcpDelegateTaskInput,
    marker: string | null | undefined,
    projectRoot: string,
    forwarding: PeerForwarding["Service"],
    match: (environmentId: EnvironmentId) => Effect.Effect<ProjectId, OrchestratorMcpFailure>,
  ) {
    const task = boardTaskOfMarker(marker);
    const candidate = input.boardCandidate;
    if (
      !task ||
      !candidate ||
      !/^[a-f0-9]{40}$/.test(candidate) ||
      scope.delivery === false ||
      scope.linkedEnvironments === false ||
      scope.client ||
      McpInvocationContext.isLinkedDeliveryCaller(scope) ||
      !scope.capabilities.has("orchestration") ||
      !config ||
      (config.mode !== "desktop" && config.mode !== "web") ||
      !fs ||
      !paths ||
      !delivery
    )
      return yield* refuse(
        "Use a local board thread with delivery and linked environments enabled.",
      );
    if (
      (input.role !== "review" && input.role !== "test") ||
      input.target?.environmentId ||
      input.target?.projectId ||
      input.isolation === "shared" ||
      input.clientRequestId !== undefined
    )
      return yield* refuse(
        "Choose review or test. Omit shared isolation, project, environment and clientRequestId.",
      );
    const desktop = config.mode === "desktop";
    const file = desktop ? CLIENT_SETTINGS_FILE_NAME : SERVER_BOARD_SETTINGS;
    const preferences = yield* fs.readFileString(paths.join(config.stateDir, file)).pipe(
      Effect.flatMap(decodeClientSettingsJson),
      Effect.orElseSucceed(() => null),
    );
    if (!preferences?.loadBalancingEnabled)
      return yield* refuse(
        desktop
          ? "The desktop has no active load balancing preferences."
          : "The server owner must enable load balancing in board-placement.json and name eligible peers.",
      );
    const weightOf = (id: EnvironmentId) =>
      preferences.loadBalancingWeights[id] ?? (desktop ? 50 : 0);

    const invalid = refuse(
      "Check the shared board, task ownership, project and candidate before retrying.",
    );
    const source = Effect.gen(function* () {
      const detail = yield* delivery
        .read({ path: `/api/tasks/${task.id}` })
        .pipe(Effect.mapError(() => invalid));
      const current = Option.getOrUndefined(decodeTask(detail.body));
      if (
        !current ||
        current.held ||
        current.state !== "doing" ||
        current.linkedHidden ||
        current.id !== task.id ||
        current.card.set !== task.board ||
        !current.target.ok ||
        current.card.run.candidate !== candidate ||
        current.boardThread.environmentId !== scope.environmentId ||
        current.boardThread.threadId !== scope.thread.threadId ||
        paths.resolve(current.target.path) !== paths.resolve(projectRoot)
      )
        return yield* invalid;
      const ownerBoards = yield* delivery
        .read({ path: "/api/boards" })
        .pipe(Effect.mapError(() => invalid));
      const shared = Option.getOrUndefined(decodeBoards(ownerBoards.body));
      if (!shared?.some((board) => board.id === task.board && board.linkedVisibility === "shared"))
        return yield* invalid;
      return current;
    });
    const before = yield* source;
    const {
      team,
      target: { base },
    } = before;
    const local = yield* delivery.discover(
      { folder: projectRoot, board: task.board, team, fresh: true, preflight: true },
      {
        environmentId: scope.environmentId,
        authorized: true,
        toolsSupported: true,
        threadId: scope.thread.threadId,
        providerInstanceId: scope.thread.providerInstanceId,
      },
    );
    if (
      local.preflight !== "ready" ||
      !local.boards.some((row) => row.id === task.board && row.branch === base)
    )
      return yield* invalid;

    const links = yield* forwarding.links(scope);
    const eligible = links.links.filter(
      (link) =>
        link.status === "reachable" &&
        link.access === "full-access" &&
        weightOf(link.environmentId) > 0,
    );
    const probe = Effect.fn("RemoteDelegation.probe")(function* (environmentId: EnvironmentId) {
      const projectId = yield* match(environmentId);
      const project = yield* forwarding.call(
        scope,
        ProjectToolkit.tools.t3_project_read,
        environmentId,
        {
          projectId,
          boardCheck: { board: task.board, team, base, candidate },
        },
      );
      if ((!project.boardReady && !(project.boardTransfer && git)) || project.id !== projectId)
        return null;
      const {
        machine,
        environmentId: from,
        alwaysOn,
      } = yield* forwarding.call(
        scope,
        EnvironmentToolkit.tools.t3_environment_read,
        environmentId,
        {},
      );
      if (
        !machine ||
        from !== environmentId ||
        Object.values(machine.pressure).some((level) => level !== "none")
      )
        return null;
      return {
        environmentId,
        projectId,
        alwaysOn,
        ready: project.boardReady,
        supportsTransfer: project.boardTransfer,
        weight: weightOf(environmentId),
        resources: {
          sampledAt: yield* Clock.currentTimeMillis,
          cpuUtilization: machine.cpuUsedPercent === null ? null : machine.cpuUsedPercent / 100,
          cpuCount: machine.cpuCount,
          availableMemoryBytes: machine.memoryAvailableGb * 1e9,
          totalMemoryBytes: machine.memoryTotalGb * 1e9,
        },
      };
    });
    const found = yield* Effect.forEach(
      eligible,
      (link) =>
        probe(link.environmentId).pipe(
          Effect.timeout("12 seconds"),
          Effect.orElseSucceed(() => null),
        ),
      { concurrency: 4 },
    );
    const candidates = found.filter((row) => row !== null);
    const selected = chooseLoadBalancedEnvironment(candidates, yield* Clock.currentTimeMillis);
    const chosen = candidates.find((item) => item.environmentId === selected);
    if (!chosen) return yield* refuse("No eligible linked machine can check this candidate.");
    const transfer = chosen.ready
      ? undefined
      : git
        ? yield* packCandidate(git, fs, projectRoot, base, candidate)
        : yield* invalid;
    const after = yield* source;
    if (
      after.card.run.id !== before.card.run.id ||
      after.team !== team ||
      after.target.base !== base
    )
      return yield* invalid;
    return {
      ...input.target,
      environmentId: chosen.environmentId,
      projectId: chosen.projectId,
      boardPreparation: chosen.supportsTransfer
        ? { board: task.board, team, base, candidate, ...(transfer ? { transfer } : {}) }
        : undefined,
    };
  });
});
