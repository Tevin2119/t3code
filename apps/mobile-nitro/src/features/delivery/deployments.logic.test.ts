import { parseDeployments } from "@t3tools/client-runtime/delivery/deployments";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import {
  deploymentProjects,
  deploymentStatusWarns,
  deploymentStatusWords,
  shortCommit,
} from "./deployments.logic.ts";

const sha = (char: string) => char.repeat(40);
const project = {
  id: "p1",
  repository: "repo",
  title: "Web",
  branch: "main",
  environment: "production",
  mode: "manual",
  adapter: "command",
  latestCommit: sha("a"),
  liveCommit: sha("a"),
  problem: null,
  liveProblem: null,
  liveObservedAt: "2026-01-01T00:00:00Z",
};
const candidate = (id: string, seq: number) => ({
  id,
  projectId: "p1",
  commit: sha("b"),
  baseCommit: null,
  state: "merged",
  seq,
  createdAt: "2026-10-28T00:00:00Z",
  updatedAt: "2026-10-28T00:00:00Z",
  evidence: [],
  events: [],
});

describe("the deployments screen", () => {
  it("lists each instance with its newest candidates first, and how many more", () => {
    const snapshot = parseDeployments({
      problem: null,
      version: 1,
      projects: [project],
      candidates: [1, 4, 2, 3].map((seq) => candidate(`c${seq}`, seq)),
      repositories: [],
      capabilities: { engine: true, command: true },
    });
    expect(snapshot).not.toBeNull();
    const [row] = deploymentProjects(snapshot!, false);
    expect(row?.recent.map((item) => item.seq)).toEqual([4, 3, 2]);
    expect(row?.more).toBe(1);
    expect(deploymentStatusWords(row!.status, mFallback)).toBe(
      "Running revision matches latest merge",
    );
    expect(deploymentProjects(snapshot!, true)[0]?.status.kind).toBe("unavailable");
  });
  it("says a problem in the warning colour, and a healthy reading plainly", () => {
    expect(deploymentStatusWarns({ kind: "running-problem", problem: "down" })).toBe(true);
    expect(deploymentStatusWarns({ kind: "matches" })).toBe(false);
    expect(
      deploymentStatusWords({ kind: "live-release", label: "#4", commit: "abc" }, mFallback),
    ).toBe("Live: release #4 · abc");
    expect(shortCommit(sha("c"))).toBe("cccccccccc");
    expect(shortCommit(null)).toBeNull();
  });
});
