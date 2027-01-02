import { isStaleReading } from "@t3tools/client-runtime/delivery/delivery";
import {
  deploymentStatusOf,
  liveReleaseOf,
  type DeploymentStatus,
} from "@t3tools/client-runtime/delivery/deployments";
import type { DeploymentCandidate, DeploymentsSnapshot } from "@t3tools/contracts/deployments";
import { msg } from "gt-i18n";
import type { MessageResolver } from "../../i18n/messages.ts";

/** web's deploymentStatus in Nitro's words: what the running revision says, not its health. */
export function deploymentStatusWords(status: DeploymentStatus, m: MessageResolver): string {
  switch (status.kind) {
    case "engine":
      return status.text;
    case "deployment-problem":
      return m(msg`Deployment problem: ${{ problem: status.problem }}`);
    case "running-problem":
      return m(msg`Running revision problem: ${{ problem: status.problem }}`);
    case "unavailable":
      return m(msg("Runtime status unavailable. Showing last reading."));
    case "no-live-release":
      return m(msg("The engine reports no live release."));
    case "live-release":
      return status.commit === null
        ? m(msg`Live: release ${{ release: status.label ?? "" }}`)
        : status.label === null
          ? m(msg`Live: a release · ${{ commit: status.commit }}`)
          : m(msg`Live: release ${{ release: status.label }} · ${{ commit: status.commit }}`);
    case "none-deployed":
      return m(msg("No revision deployed at last observation"));
    case "running-unknown":
      return m(msg("Running revision is unknown"));
    case "observed-unknown":
      return m(msg("Runtime observation time is unknown"));
    case "no-merge":
      return m(msg("No merged revision discovered"));
    case "matches":
      return m(msg("Running revision matches latest merge"));
    case "differs":
      return m(msg("Running revision differs from latest merge"));
  }
}

/** A status that says something is wrong, shown in the warning colour. */
export const deploymentStatusWarns = (status: DeploymentStatus) =>
  status.kind === "deployment-problem" ||
  status.kind === "running-problem" ||
  status.kind === "unavailable" ||
  (status.kind === "engine" && status.text !== "");

/** A revision in the short form the board shows. */
export const shortCommit = (commit: string | null | undefined) =>
  commit ? commit.slice(0, 10) : null;

const RECENT = 3;

/**
 * Each instance the engine deploys, with what its running revision says and its newest
 * candidates, newest first.
 */
export function deploymentProjects(snapshot: DeploymentsSnapshot, unavailable: boolean) {
  return snapshot.projects.map((project) => {
    const candidates: DeploymentCandidate[] = snapshot.candidates.filter(
      (candidate) => candidate.projectId === project.id,
    );
    candidates.sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0));
    return {
      project,
      status: deploymentStatusOf(project, unavailable, liveReleaseOf(project, snapshot.candidates)),
      recent: candidates.slice(0, RECENT),
      more: Math.max(0, candidates.length - RECENT),
    };
  });
}

/**
 * web's DeploymentsPage: runtime status is unavailable while the read fails, its reading is
 * stale, or the engine reports a problem. `now` is the minute clock, so staleness shows within a
 * minute rather than web's five seconds.
 */
export function deploymentsUnavailable(input: {
  readonly error: string | null;
  readonly readAt: string | null;
  readonly problem: string | null | undefined;
  readonly now: number;
}): boolean {
  return input.error !== null || isStaleReading(input.readAt, input.now) || !!input.problem;
}
