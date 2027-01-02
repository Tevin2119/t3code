import {
  DeploymentsSnapshot,
  type DeploymentCandidate,
  type DeploymentProject,
} from "@t3tools/contracts/deployments";
import {
  type TaskDeployment,
  type TaskDeploymentPublication,
} from "@t3tools/contracts/boardDelivery";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decode = Schema.decodeUnknownOption(DeploymentsSnapshot);

/** The engine's `/api/deployments` answer, or null when it is not one. */
export const parseDeployments = (body: unknown): DeploymentsSnapshot | null =>
  Option.getOrNull(decode(body));

/** What the running revision says, which is not the same as whether it is healthy. */
export type DeploymentStatus =
  /** The engine's own words, shown as they are. */
  | { readonly kind: "engine"; readonly text: string }
  | { readonly kind: "deployment-problem"; readonly problem: string }
  | { readonly kind: "running-problem"; readonly problem: string }
  | { readonly kind: "unavailable" }
  | { readonly kind: "no-live-release" }
  | { readonly kind: "live-release"; readonly label: string | null; readonly commit: string | null }
  | { readonly kind: "none-deployed" }
  | { readonly kind: "running-unknown" }
  | { readonly kind: "observed-unknown" }
  | { readonly kind: "no-merge" }
  | { readonly kind: "matches" }
  | { readonly kind: "differs" };

export function deploymentStatusOf(
  project: Pick<
    DeploymentProject,
    "latestCommit" | "liveCommit" | "liveProblem" | "liveObservedAt" | "problem"
  > &
    Partial<Pick<DeploymentProject, "adapter" | "liveCandidate">>,
  unavailable = false,
  /** The engine's live candidate, to name it as its card does. */
  liveRelease: Pick<DeploymentCandidate, "seq" | "commit"> | null = null,
): DeploymentStatus {
  // The engine derives Firebase live state once; its words are shown as they are.
  if (project.adapter === "firebase-hosting") {
    if (project.liveProblem) return { kind: "engine", text: project.liveProblem };
    if (project.problem) return { kind: "deployment-problem", problem: project.problem };
    if (unavailable) return { kind: "unavailable" };
    if (!project.liveCandidate) return { kind: "no-live-release" };
    if (!liveRelease) return { kind: "live-release", label: project.liveCandidate, commit: null };
    return {
      kind: "live-release",
      label: liveRelease.seq !== undefined ? `#${liveRelease.seq}` : null,
      commit: liveRelease.commit.slice(0, 10),
    };
  }
  if (project.liveProblem) return { kind: "running-problem", problem: project.liveProblem };
  if (project.problem) return { kind: "deployment-problem", problem: project.problem };
  if (unavailable) return { kind: "unavailable" };
  const observed = !!project.liveObservedAt && Number.isFinite(Date.parse(project.liveObservedAt));
  if (project.liveCommit === null) return { kind: observed ? "none-deployed" : "running-unknown" };
  if (!observed) return { kind: "observed-unknown" };
  if (project.latestCommit === null) return { kind: "no-merge" };
  return { kind: project.liveCommit === project.latestCommit ? "matches" : "differs" };
}

/** The live candidate a project names, when the snapshot holds it. */
export const liveReleaseOf = (
  project: Pick<DeploymentProject, "liveCandidate">,
  candidates: ReadonlyArray<DeploymentCandidate>,
): DeploymentCandidate | null =>
  project.liveCandidate
    ? (candidates.find((candidate) => candidate.id === project.liveCandidate) ?? null)
    : null;

export interface TaskDeploymentRow {
  readonly environment: string | null;
  readonly latest: TaskDeploymentPublication;
  readonly older: ReadonlyArray<TaskDeploymentPublication>;
  /** Not the current publication of the current run: last known, not current evidence. */
  readonly historical: boolean;
}

/**
 * A task's publications as one row per environment, newest first; the current publication comes
 * first, so it is its environment's row. `earlier`: it belongs to an earlier run than the task's.
 */
export function taskDeploymentRows(
  deployment: TaskDeployment,
  run: string | null,
  stale: boolean,
): { readonly earlier: boolean; readonly rows: ReadonlyArray<TaskDeploymentRow> } {
  const earlier = deployment.current.run !== run;
  const rows = new Map<
    string | null,
    { latest: TaskDeploymentPublication; older: TaskDeploymentPublication[] }
  >();
  for (const value of [deployment.current, ...deployment.history]) {
    const environment = value.project?.environment ?? null;
    const row = rows.get(environment);
    if (row) row.older.push(value);
    else rows.set(environment, { latest: value, older: [] });
  }
  return {
    earlier,
    rows: [...rows].map(([environment, row]) => ({
      environment,
      latest: row.latest,
      older: row.older,
      historical: stale || earlier || row.latest !== deployment.current,
    })),
  };
}
