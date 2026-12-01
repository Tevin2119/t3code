import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  DeploymentCandidate,
  DeploymentCompare,
  DeploymentProject,
  DeploymentProjectInput,
  FirebaseHosting,
  SavedDeploymentCommands,
} from "./deployments.ts";

const { repository, branch, environment, mode, adapter, firebase } = DeploymentProjectInput.fields;
const { id, promotesTo, liveCommit } = DeploymentProject.fields;
const { commit } = DeploymentCandidate.fields;

const BoardId = Schema.String.check(Schema.isPattern(/^[\w-]{1,160}$/));
const RouteId = Schema.String.check(Schema.isPattern(/^[\w-]{1,80}$/));

export const DeploymentAgentReadInput = Schema.Struct({
  action: Schema.Literals(["list", "get"]),
  repository: Schema.optional(repository),
  projectId: Schema.optional(id),
});
export type DeploymentAgentReadInput = typeof DeploymentAgentReadInput.Type;

export const DeploymentAgentWriteInput = Schema.Struct({
  action: Schema.Literals([
    "create_project",
    "configure_instance",
    "discover",
    "qualify",
    "adopt",
    "deploy",
    "promote",
    "link_board",
    "unlink_board",
    "save_route",
  ]),
  repository: Schema.optional(repository),
  projectId: Schema.optional(id),
  branch: Schema.optional(branch),
  environment: Schema.optional(environment),
  mode: Schema.optional(mode),
  adapter: Schema.optional(adapter),
  target: firebase,
  promotesTo,
  commands: Schema.optional(SavedDeploymentCommands),
  candidateId: Schema.optional(DeploymentCandidate.fields.id),
  commit: Schema.optional(commit),
  from: Schema.optional(id),
  to: Schema.optional(id),
  board: Schema.optional(BoardId),
  route: Schema.optional(RouteId),
  by: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(60))),
  confirm: Schema.optional(Schema.Boolean),
  dryRunToken: Schema.optional(Schema.String),
});
export type DeploymentAgentWriteInput = typeof DeploymentAgentWriteInput.Type;

export const DeploymentAgentToolInput = Schema.Struct({
  action: Schema.Literals([
    ...DeploymentAgentReadInput.fields.action.literals,
    ...DeploymentAgentWriteInput.fields.action.literals,
  ]),
  args: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});

const Candidate = Schema.Struct(Struct.pick(DeploymentCandidate.fields, ["id", "commit", "state"]));
const Instance = Schema.Struct({
  id,
  repository,
  branch,
  environment,
  mode,
  adapter,
  target: Schema.NullOr(FirebaseHosting),
  site: Schema.NullOr(Schema.String),
  promotesTo: Schema.NullOr(Schema.String),
  liveCommit,
  lastResult: Schema.NullOr(Candidate),
});

export const DeploymentAgentReadResult = Schema.Struct({
  projects: Schema.Array(Instance),
  repositories: Schema.Array(Schema.Struct({ id: repository, branches: Schema.Array(branch) })),
  candidates: Schema.Array(Candidate),
  truncated: Schema.Boolean,
});
export type DeploymentAgentReadResult = typeof DeploymentAgentReadResult.Type;

const CommandPreview = Schema.Struct({
  argv: Schema.NullOr(Schema.Array(Schema.String)),
  truncated: Schema.Boolean,
});

export const DeploymentAgentWriteResult = Schema.Struct({
  state: Schema.Literals(["dry-run", "submitted"]),
  id: Schema.NullOr(id),
  dryRunToken: Schema.NullOr(Schema.String),
  preview: Schema.NullOr(
    Schema.Struct({
      instance: Schema.NullOr(Schema.Struct({ ...Instance.fields, id: Schema.NullOr(id) })),
      commands: Schema.Struct({
        setup: CommandPreview,
        qualify: CommandPreview,
        deploy: CommandPreview,
        verify: CommandPreview,
      }),
      candidate: Schema.NullOr(Candidate),
      board: Schema.optionalKey(
        Schema.Struct({
          id: BoardId,
          linkedProjectId: Schema.NullOr(id),
          route: Schema.NullOr(RouteId),
        }),
      ),
      adoptionCommit: Schema.NullOr(commit),
      promotion: Schema.NullOr(
        Schema.Struct({
          ...Struct.pick(DeploymentCompare.fields, ["points", "promote"]),
          incomplete: Schema.Boolean,
        }),
      ),
    }),
  ),
});
export type DeploymentAgentWriteResult = typeof DeploymentAgentWriteResult.Type;
