import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BoardTaskBoardId } from "./boardThreadTasks.ts";

const DEPLOYMENT_STATES = [
  "merged",
  "qualifying",
  "ready",
  "deploying",
  "verifying",
  "live",
  "blocked",
  "superseded",
] as const;
export const DeploymentState = Schema.Literals(DEPLOYMENT_STATES);
export const DeploymentMode = Schema.Literals(["manual", "auto-qualify", "full-auto"]);
export const DeploymentAdapter = Schema.Literals(["engine", "command", "firebase-hosting"]);
export type DeploymentAdapter = typeof DeploymentAdapter.Type;
export const DeploymentAction = Schema.Literals([
  "qualify",
  "deploy",
  "retry",
  "cancel",
  "verify",
  "adopt",
]);
export type DeploymentAction = typeof DeploymentAction.Type;
const Revision = Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/));
const Identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/));
const Problem = Schema.optional(Schema.NullOr(Schema.String));

const CommandArgv = Schema.Array(Schema.String).check(
  Schema.isMinLength(1),
  Schema.makeFilter((args) => !!args[0]?.trim(), {
    expected: "an executable followed by arguments",
  }),
);
export const DeploymentCommands = Schema.Struct({
  setup: Schema.optional(CommandArgv),
  qualify: CommandArgv,
  deploy: CommandArgv,
  verify: CommandArgv,
});
/** The firebase-hosting preset runs its own deploy and verify; only these checks are its own. */
export const FirebaseHostingCommands = Schema.Struct({
  setup: Schema.optional(CommandArgv),
  qualify: Schema.optional(CommandArgv),
});
// The saved steps as the engine reports them, for any adapter.
export const SavedDeploymentCommands = Schema.Struct({
  setup: Schema.optional(CommandArgv),
  qualify: Schema.optional(CommandArgv),
  deploy: Schema.optional(CommandArgv),
  verify: Schema.optional(CommandArgv),
});

// The engine's own patterns for the two saved Firebase fields; it checks them again.
export const FirebaseHosting = Schema.Struct({
  firebaseProject: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/)),
  target: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,62}$/)),
});
export type FirebaseHosting = typeof FirebaseHosting.Type;

/** A branch's Firebase Hosting targets, read by the engine at the fetched tip. */
export const FirebaseHostingListing = Schema.Struct({
  repository: Schema.String,
  branch: Schema.String,
  commit: Schema.String,
  aliases: Schema.Record(Schema.String, Schema.String),
  targets: Schema.Array(
    Schema.Struct({
      firebaseProject: Schema.String,
      target: Schema.String,
      sites: Schema.Array(Schema.String),
      site: Schema.NullOr(Schema.String),
      servedFolder: Schema.NullOr(Schema.String),
      hooks: Schema.Array(Schema.String),
      problem: Schema.NullOr(Schema.String),
    }),
  ),
  problems: Schema.Array(Schema.String),
});
export type FirebaseHostingListing = typeof FirebaseHostingListing.Type;
const OptionalText = Schema.optional(Schema.NullOr(Schema.String));

export const DeploymentProject = Schema.Struct({
  id: Identifier,
  repository: TrimmedNonEmptyString,
  title: Schema.String,
  branch: TrimmedNonEmptyString,
  environment: TrimmedNonEmptyString,
  mode: DeploymentMode,
  adapter: DeploymentAdapter,
  latestCommit: Schema.NullOr(Revision),
  liveCommit: Schema.NullOr(Revision),
  problem: Problem,
  liveProblem: Problem,
  liveObservedAt: Schema.optional(Schema.NullOr(Schema.String)),
  commands: Schema.optional(Schema.NullOr(SavedDeploymentCommands)),
  firebase: Schema.optional(Schema.NullOr(FirebaseHosting)),
  // Live facts as the engine derived them; T3 shows them and derives none.
  liveCandidate: Schema.optional(Schema.NullOr(Schema.String)),
  liveSite: OptionalText,
  configuredSite: OptionalText,
  liveAdoptedBy: OptionalText,
  liveAdoptedAt: OptionalText,
  liveAdoptedCommit: OptionalText,
  liveAdoptedSite: OptionalText,
  busy: Schema.optional(Schema.Boolean),
  // The environment of this repository's instance its work promotes into (qa into production).
  promotesTo: OptionalText,
});
export type DeploymentProject = typeof DeploymentProject.Type;
export const DeploymentCandidate = Schema.Struct({
  id: Identifier,
  projectId: Identifier,
  commit: Revision,
  baseCommit: Schema.NullOr(Revision),
  state: DeploymentState,
  phase: Schema.optional(Schema.NullOr(Schema.String)),
  seq: Schema.optional(Schema.Number),
  subject: Schema.optional(Schema.NullOr(Schema.String)),
  failedPhase: Schema.optional(Schema.NullOr(Schema.String)),
  resumeState: Schema.optional(Schema.NullOr(Schema.String)),
  // The name of whoever asked; the engine stops at its next safe point.
  cancelRequested: Schema.optional(Schema.NullOr(Schema.String)),
  attempts: Schema.optional(Schema.Struct({ qualify: Schema.Number, deploy: Schema.Number })),
  liveAt: Schema.optional(Schema.NullOr(Schema.String)),
  liveUntil: Schema.optional(Schema.NullOr(Schema.String)),
  needsVerify: Schema.optional(Schema.Boolean),
  // The branch it was made from; work of a branch no longer watched is parked.
  branch: Schema.optional(Schema.String),
  // Where the engine recorded it deployed or adopted; any entry means it was deployed.
  deployedTo: Schema.optional(Schema.Array(Schema.Unknown)),
  awaitingRestart: Schema.optional(Schema.Boolean),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  problem: Problem,
  evidence: Schema.Unknown,
  events: Schema.Array(Schema.Unknown),
  dependencies: Schema.optional(Schema.Unknown),
});
export type DeploymentCandidate = typeof DeploymentCandidate.Type;
/** One repository's instances in promotion order, as the engine's promotesTo settings make it. */
export const DeploymentReleaseLine = Schema.Struct({
  repository: Schema.String,
  instances: Schema.Array(Schema.String),
  problem: Schema.NullOr(Schema.String),
});
export type DeploymentReleaseLine = typeof DeploymentReleaseLine.Type;
/** The hotfixes on `to`'s branch that a sync must keep: compare's `fromTip..toTip` range. */
export const DeploymentPromotionHotfixes = Schema.Struct({
  count: Schema.Number,
  truncated: Schema.optional(Schema.Boolean),
  prs: Schema.Array(
    Schema.Struct({
      number: Schema.NullOr(Schema.Number),
      url: OptionalText,
      title: OptionalText,
      commit: Schema.String,
    }),
  ),
  loose: Schema.Array(Schema.Struct({ commit: Schema.String, subject: OptionalText })),
});
export type DeploymentPromotionHotfixes = typeof DeploymentPromotionHotfixes.Type;
/** The sync pull request: head `paperclip/sync/<id>`, base `from`'s branch. */
// Every field is optional: a sync PR the engine half-records must not drop the whole snapshot.
export const DeploymentPromotionSyncPr = Schema.Struct({
  host: OptionalText,
  repository: OptionalText,
  number: Schema.optional(Schema.NullOr(Schema.Number)),
  url: OptionalText,
  head: OptionalText,
  base: OptionalText,
  state: OptionalText,
  reason: OptionalText,
});
export type DeploymentPromotionSyncPr = typeof DeploymentPromotionSyncPr.Type;
/** One hotfix hunk against the resolved tree. Status is any string, so a newer one shows by name. */
export const DeploymentSurvivalHunk = Schema.Struct({
  commit: Schema.String,
  path: Schema.String,
  header: Schema.String,
  status: Schema.String,
  superseded: Schema.optional(Schema.Boolean),
  excerpt: Schema.optional(Schema.Array(Schema.String)),
});
export type DeploymentSurvivalHunk = typeof DeploymentSurvivalHunk.Type;
/** The hotfix survival report, made for exactly one sync branch head. */
export const DeploymentSurvivalReport = Schema.Struct({
  head: Schema.String,
  commits: Schema.optional(
    Schema.Array(
      Schema.Struct({
        commit: Schema.String,
        subject: OptionalText,
        pr: Schema.optional(Schema.NullOr(Schema.Number)),
      }),
    ),
  ),
  hunks: Schema.Array(DeploymentSurvivalHunk),
  counts: Schema.Struct({
    present: Schema.Number,
    changed: Schema.Number,
    missing: Schema.Number,
    superseded: Schema.Number,
  }),
  truncated: Schema.optional(Schema.Boolean),
  problem: OptionalText,
});
export type DeploymentSurvivalReport = typeof DeploymentSurvivalReport.Type;
export const DeploymentPromotionResolution = Schema.Struct({
  head: Schema.String,
  report: Schema.optional(Schema.NullOr(DeploymentSurvivalReport)),
  merged: Schema.optional(Schema.Boolean),
  approved: Schema.optional(
    Schema.NullOr(Schema.Struct({ by: Schema.String, head: Schema.String })),
  ),
});
export type DeploymentPromotionResolution = typeof DeploymentPromotionResolution.Type;
/**
 * A promotion of one instance's verified live commit into the instance it promotes into.
 * State is any string: a newer engine adds states, which are shown by name with their reason.
 */
export const DeploymentPromotion = Schema.Struct({
  id: Schema.String,
  from: Schema.String,
  to: Schema.String,
  by: Schema.String,
  state: Schema.String,
  // The engine's reason: why it is blocked or conflicted, or what it waits for.
  problem: OptionalText,
  waiting: OptionalText,
  source: OptionalText,
  sync: Schema.optional(Schema.NullOr(Schema.Struct({ commit: OptionalText }))),
  // A conflicted sync (D3b): what must survive, the sync branch and PR, and the survival report.
  conflict: Schema.optional(
    Schema.NullOr(Schema.Struct({ files: Schema.optional(Schema.Array(Schema.String)) })),
  ),
  hotfixes: Schema.optional(Schema.NullOr(DeploymentPromotionHotfixes)),
  syncBranch: Schema.optional(
    Schema.NullOr(Schema.Struct({ name: Schema.String, commit: OptionalText })),
  ),
  syncPr: Schema.optional(Schema.NullOr(DeploymentPromotionSyncPr)),
  hostProblem: OptionalText,
  resolution: Schema.optional(Schema.NullOr(DeploymentPromotionResolution)),
  events: Schema.optional(Schema.Array(Schema.Struct({ at: Schema.String, type: Schema.String }))),
  createdAt: OptionalText,
  updatedAt: OptionalText,
});
export type DeploymentPromotion = typeof DeploymentPromotion.Type;
export const DeploymentsSnapshot = Schema.Struct({
  problem: Problem,
  version: Schema.Literal(1),
  projects: Schema.Array(DeploymentProject),
  candidates: Schema.Array(DeploymentCandidate),
  // Absent from an engine older than release lines.
  lines: Schema.optional(Schema.Array(DeploymentReleaseLine)),
  // Absent from an engine older than promotions.
  promotions: Schema.optional(Schema.Array(DeploymentPromotion)),
  repositories: Schema.Array(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      title: Schema.String,
      path: Schema.String,
      defaultBase: Schema.NullOr(Schema.String),
      branches: Schema.Array(Schema.String),
      kind: Schema.String,
      ok: Schema.Boolean,
      // The built-in adapter can release this repository: it is the engine's own checkout.
      engineAdapter: Schema.optional(Schema.Boolean),
    }),
  ),
  capabilities: Schema.Struct({
    engine: Schema.Boolean,
    command: Schema.Boolean,
    "firebase-hosting": Schema.optional(Schema.Boolean),
  }),
});
export type DeploymentsSnapshot = typeof DeploymentsSnapshot.Type;
const CompareKind = Schema.Literals(["feature", "fix", "other"]);
const ComparePullRequest = Schema.Struct({
  number: Schema.NullOr(Schema.Number),
  url: Schema.NullOr(Schema.String),
  title: Schema.String,
  commit: Schema.String,
  kind: CompareKind,
  source: Schema.String,
  head: Schema.optional(Schema.String),
  task: Schema.NullOr(Schema.String),
  run: Schema.NullOr(Schema.String),
});
export type DeploymentComparePullRequest = typeof ComparePullRequest.Type;
const CompareTask = Schema.Struct({
  id: Schema.String,
  number: Schema.NullOr(Schema.Number),
  title: Schema.String,
  state: Schema.NullOr(Schema.String),
  prs: Schema.Array(Schema.NullOr(Schema.Number)),
});
export type DeploymentCompareTask = typeof CompareTask.Type;
/** A Port to app filing that names an ahead commit; one commit can have several. */
const ComparePort = Schema.Struct({
  commit: Schema.String,
  task: Schema.String,
  number: Schema.NullOr(Schema.Number),
  title: Schema.String,
  state: Schema.NullOr(Schema.String),
  by: Schema.NullOr(Schema.String),
  filed: Schema.String,
});
export type DeploymentComparePort = typeof ComparePort.Type;
const CompareRange = Schema.Struct({
  prs: Schema.Array(ComparePullRequest),
  loose: Schema.Array(Schema.Struct({ commit: Schema.String, subject: Schema.String })),
  tasks: Schema.Array(CompareTask),
  count: Schema.Number,
  truncated: Schema.Boolean,
  // Ahead only, and absent from an engine older than Port to app.
  ports: Schema.optional(Schema.Array(ComparePort)),
});
export type DeploymentCompareRange = typeof CompareRange.Type;
const CompareInstance = Schema.Struct({
  id: Schema.String,
  environment: Schema.String,
  branch: Schema.String,
  servedFolder: Schema.NullOr(Schema.String),
});
const NullableCount = Schema.NullOr(Schema.Number);
/** GET /api/deployments/compare: what promoting from into to would bring, read only. */
export const DeploymentCompare = Schema.Struct({
  version: Schema.Literal(1),
  repository: Schema.String,
  from: CompareInstance,
  to: CompareInstance,
  points: Schema.Struct({
    fromLive: Schema.NullOr(Schema.String),
    toLive: Schema.NullOr(Schema.String),
    fromTip: Schema.NullOr(Schema.String),
    toTip: Schema.NullOr(Schema.String),
  }),
  limit: Schema.Number,
  ahead: CompareRange,
  hotfixes: CompareRange,
  waiting: CompareRange,
  folders: Schema.NullOr(
    Schema.Struct({
      unknown: Schema.optional(Schema.Boolean),
      to: Schema.NullOr(Schema.String),
      from: Schema.NullOr(Schema.String),
      touchesTo: NullableCount,
      onlyFrom: NullableCount,
      untouched: NullableCount,
      commits: Schema.optional(
        Schema.Struct({
          touchesTo: Schema.Array(Schema.String),
          onlyFrom: Schema.Array(Schema.String),
        }),
      ),
      truncated: Schema.Boolean,
      text: Schema.NullOr(Schema.String),
      problem: Schema.optional(Schema.String),
    }),
  ),
  promote: Schema.Literals(["promote", "sync-hotfixes-first"]),
  problem: Schema.NullOr(Schema.String),
});
export type DeploymentCompare = typeof DeploymentCompare.Type;

/**
 * Port to app: file one draft on a board asking to port sandbox-only commits of from into what
 * to serves. The server stamps the origin and reads each commit's subject from the compare.
 */
export const DeploymentPortInput = Schema.Struct({
  board: BoardTaskBoardId,
  from: Identifier,
  to: Identifier,
  // Attribution in the task text only: the server files as this environment, never as this name.
  requestedBy: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(60))),
  commits: Schema.Array(Revision).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
});
export type DeploymentPortInput = typeof DeploymentPortInput.Type;

// Deployment mutations need the direct approval key; an open approval window is not enough.
const Approval = { by: TrimmedNonEmptyString, key: Schema.String.check(Schema.isMinLength(1)) };
export const DeploymentProjectInput = Schema.Struct({
  repository: TrimmedNonEmptyString,
  branch: TrimmedNonEmptyString,
  environment: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,39}$/)),
  mode: DeploymentMode,
  adapter: DeploymentAdapter,
  ...Approval,
  confirmed: Schema.optional(Schema.Boolean),
  commands: Schema.optional(Schema.Union([DeploymentCommands, FirebaseHostingCommands])),
  firebase: Schema.optional(FirebaseHosting),
}).check(
  Schema.makeFilter((input) => input.adapter !== "engine" || input.environment === "production", {
    expected: "production for the built-in engine adapter",
  }),
  Schema.makeFilter((input) => input.mode !== "full-auto" || input.confirmed === true, {
    expected: "explicit consent for full-auto mode",
  }),
  Schema.makeFilter((input) => (input.adapter === "firebase-hosting") === !!input.firebase, {
    expected: "a Firebase project and hosting target exactly for the firebase-hosting adapter",
  }),
  Schema.makeFilter(
    (input) =>
      input.adapter !== "firebase-hosting" ||
      !input.commands ||
      (!("deploy" in input.commands) && !("verify" in input.commands)),
    { expected: "no deploy or verify step for the firebase-hosting adapter" },
  ),
  Schema.makeFilter(
    (input) =>
      input.adapter !== "command" ||
      !input.commands ||
      ("qualify" in input.commands && "deploy" in input.commands && "verify" in input.commands),
    { expected: "qualify, deploy and verify steps for the command adapter" },
  ),
);
export const DeploymentDiscoverInput = Schema.Struct({
  projectId: Schema.optional(TrimmedNonEmptyString),
  ...Approval,
});
export const DeploymentActionInput = Schema.Struct({
  action: DeploymentAction,
  // adopt only: the exact commit a person says runs, or none for "unknown, accept once".
  commit: Schema.optional(Schema.NullOr(Revision)),
  ...Approval,
}).check(
  Schema.makeFilter((input) => input.action === "adopt" || input.commit === undefined, {
    expected: "a commit only when adopting",
  }),
);

export const DeploymentDependenciesInput = Schema.Struct({
  dependencies: Schema.Array(Identifier),
  ...Approval,
});

export const DeploymentPromotionAction = Schema.Literals(["advance", "approve", "retry", "cancel"]);
export type DeploymentPromotionAction = typeof DeploymentPromotionAction.Type;
export const DeploymentPromotionInput = Schema.Struct({
  from: TrimmedNonEmptyString,
  to: Schema.optional(TrimmedNonEmptyString),
  ...Approval,
});
export const DeploymentPromotionActionInput = Schema.Struct({
  action: DeploymentPromotionAction,
  // Approve names the sync branch head whose survival report was shown; the engine refuses another.
  head: Schema.optional(Revision),
  ...Approval,
});
