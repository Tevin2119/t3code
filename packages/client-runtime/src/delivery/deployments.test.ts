import type { TaskDeploymentPublication } from "@t3tools/contracts/boardDelivery";
import { describe, expect, it } from "vite-plus/test";
import { deploymentStatusOf, liveReleaseOf, taskDeploymentRows } from "./deployments.ts";

const project = {
  latestCommit: "a".repeat(40),
  liveCommit: "a".repeat(40),
  liveProblem: null,
  problem: null,
  liveObservedAt: "2026-01-01T00:00:00Z",
};

describe("deploymentStatusOf", () => {
  it("says whether the running revision matches the latest merge, problems first", () => {
    expect(deploymentStatusOf(project).kind).toBe("matches");
    expect(deploymentStatusOf({ ...project, liveCommit: "b".repeat(40) }).kind).toBe("differs");
    expect(deploymentStatusOf({ ...project, liveProblem: "down" })).toEqual({
      kind: "running-problem",
      problem: "down",
    });
    expect(deploymentStatusOf(project, true).kind).toBe("unavailable");
    expect(deploymentStatusOf({ ...project, liveCommit: null }).kind).toBe("none-deployed");
    expect(deploymentStatusOf({ ...project, liveCommit: null, liveObservedAt: null }).kind).toBe(
      "running-unknown",
    );
  });
  it("shows a Firebase site's live state in the engine's words", () => {
    const firebase = { ...project, adapter: "firebase-hosting" as const, liveCandidate: "c1" };
    expect(deploymentStatusOf({ ...firebase, liveProblem: "Site gone" })).toEqual({
      kind: "engine",
      text: "Site gone",
    });
    expect(deploymentStatusOf(firebase, false, { seq: 4, commit: "abcdef1234567" })).toEqual({
      kind: "live-release",
      label: "#4",
      commit: "abcdef1234",
    });
    expect(deploymentStatusOf({ ...firebase, liveCandidate: null }).kind).toBe("no-live-release");
  });
  it("finds the live candidate a project names", () => {
    const candidates = [{ id: "c1" }, { id: "c2" }] as never;
    expect(liveReleaseOf({ liveCandidate: "c2" }, candidates)).toEqual({ id: "c2" });
    expect(liveReleaseOf({ liveCandidate: null }, candidates)).toBeNull();
  });
});

describe("taskDeploymentRows", () => {
  const publication = (id: string, run: string, environment: string | null) =>
    ({
      publication: id,
      run,
      project: environment === null ? null : { environment },
    }) as unknown as TaskDeploymentPublication;
  it("gives each environment its newest publication, the current one first", () => {
    const current = publication("p3", "r2", "qa");
    const { earlier, rows } = taskDeploymentRows(
      {
        current,
        history: [publication("p2", "r1", "qa"), publication("p1", "r1", "production")],
      },
      "r2",
      false,
    );
    expect(earlier).toBe(false);
    expect(
      rows.map((row) => [
        row.environment,
        row.latest.publication,
        row.older.map((p) => p.publication),
        row.historical,
      ]),
    ).toEqual([
      ["qa", "p3", ["p2"], false],
      ["production", "p1", [], true],
    ]);
  });
  it("marks every row last known when it is an earlier run's or the reading is stale", () => {
    const deployment = { current: publication("p1", "r1", null), history: [] };
    expect(taskDeploymentRows(deployment, "r2", false).earlier).toBe(true);
    expect(taskDeploymentRows(deployment, "r2", false).rows[0]?.historical).toBe(true);
    expect(taskDeploymentRows(deployment, "r1", true).rows[0]?.historical).toBe(true);
    expect(taskDeploymentRows(deployment, "r1", false).rows[0]?.environment).toBeNull();
  });
});
