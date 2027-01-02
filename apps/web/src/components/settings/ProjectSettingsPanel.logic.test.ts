import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  planProjectRemoval,
  serverOwnedThreadCount,
  archivedServerOwnedThreadCount,
} from "@t3tools/client-runtime/state/projects";

import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { Project } from "../../types";
import { scopeProjectSettingsGroup } from "./ProjectSettingsPanel.logic";

const localEnvironmentId = EnvironmentId.make("local");
const remoteEnvironmentId = EnvironmentId.make("remote");
const customIcon = { kind: "lucide", name: "cloud", color: "red" } as const;

function makeProject(environmentId: EnvironmentId, overrides: Partial<Project> = {}): Project {
  return {
    environmentId,
    id: ProjectId.make(`${environmentId}-project`),
    title: "repo",
    workspaceRoot: `/${environmentId}/repo`,
    repositoryIdentity: {
      canonicalKey: "github.com/owner/repo",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/owner/repo.git",
      },
      provider: SourceControlProviderKind.make("github"),
      owner: "owner",
      name: "repo",
      displayName: "owner/repo",
    },
    defaultModelSelection: null,
    faviconPath: null,
    projectIcon: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  };
}

function projectGroup(projects: Project[]) {
  return buildSidebarProjectSnapshots({
    projects,
    settings: { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
    primaryEnvironmentId: localEnvironmentId,
    resolveEnvironmentLabel: (id) => id,
  })[0]!;
}

describe("scopeProjectSettingsGroup", () => {
  it.each([[remoteEnvironmentId, "local-project"]])(
    "uses the complete selected checkout identity for %s/%s",
    (environmentId, id) => {
      const local = makeProject(localEnvironmentId, { projectIcon: customIcon });
      const selected = makeProject(environmentId, {
        id: ProjectId.make(id),
        title: "Selected checkout",
        workspaceRoot: "/selected/repo",
        faviconPath: "selected.svg",
        projectIcon: null,
      });
      const group = projectGroup([local, selected]);
      const members = group.memberProjects.filter(
        (member) => member.environmentId === selected.environmentId && member.id === selected.id,
      );
      const scoped = scopeProjectSettingsGroup(group, members);

      expect(scoped).toMatchObject(selected);
      expect(scoped.memberProjects).toBe(members);
      expect(scoped.memberProjects).toMatchObject([selected]);
      expect(group).toMatchObject(local);
    },
  );

  it.each([1, 2])("names a scope of %i renamed checkouts after its own members", (count) => {
    const local = makeProject(localEnvironmentId, { title: "My App", hasCustomTitle: true });
    const remotes = Array.from({ length: count }, (_, index) =>
      makeProject(remoteEnvironmentId, {
        id: ProjectId.make(`remote-project-${index}`),
        workspaceRoot: `/remote/repo-${index}`,
        title: "Remote App",
        hasCustomTitle: true,
      }),
    );
    const group = projectGroup([local, ...remotes]);
    const members = group.memberProjects.filter(
      (member) => member.environmentId === remoteEnvironmentId,
    );

    expect(group.displayName).toBe("owner/repo");
    expect(scopeProjectSettingsGroup(group, members).displayName).toBe("Remote App");
    expect(scopeProjectSettingsGroup(group, group.memberProjects).displayName).toBe("owner/repo");
  });
});

describe("project removal", () => {
  const local = {
    id: ProjectId.make("shared-id"),
    environmentId: EnvironmentId.make("local"),
    title: "Repo",
    workspaceRoot: "/work/repo",
    environmentLabel: "Local",
  };
  const remote = {
    ...local,
    environmentId: EnvironmentId.make("remote"),
    environmentLabel: "Remote",
  };

  const parentId = ThreadId.make("parent");
  const listed = { rootThreadId: parentId, parentThreadId: null, relationshipToParent: null };
  const child = { rootThreadId: parentId, parentThreadId: parentId };
  it("says how many board task conversations a removal archives, which no list shows", () => {
    const boardTask = { ...listed, engineIntake: "board-task:board-1:task-7" };
    const held = {
      id: ThreadId.make("board-task"),
      environmentId: local.environmentId,
      projectId: local.id,
      lineage: boardTask,
    };
    // Each environment counts its own projects, and these two share a project id.
    const counted = (count: number) => (environmentId: EnvironmentId) => [
      { projectId: local.id, count: environmentId === local.environmentId ? count : 9 },
    ];
    // The shell leaves these rows out and counts them, so the count is all the client has.
    expect(serverOwnedThreadCount({ members: [local], counted: counted(3), threads: [] })).toBe(3);
    // A row that came in since as a delta is one of the counted, or newer than the count.
    expect(
      serverOwnedThreadCount({ members: [local], counted: counted(1), threads: [held, held] }),
    ).toBe(2);
    // A server that does not count sends every row.
    expect(
      serverOwnedThreadCount({ members: [local], counted: () => undefined, threads: [held] }),
    ).toBe(1);
    expect(
      serverOwnedThreadCount({ members: [local, remote], counted: counted(3), threads: [] }),
    ).toBe(12);

    const plan = planProjectRemoval({
      members: [local],
      checkouts: [local],
      groupMemberCount: 1,
      hasOtherMembers: false,
      displayName: "Repo",
      threads: [
        { id: parentId, environmentId: local.environmentId, projectId: local.id, lineage: listed },
        held,
      ],
      serverOwnedThreadCount: 3,
    });
    expect(plan.confirmationMessage).toBe(
      'Remove project "Repo" and delete its 1 thread?\nPath: /work/repo\nEnvironment: Local\nThose threads and any archived threads are deleted from T3 Code. Provider sessions are kept.\n3 conversations started by a board or the engine are archived, not deleted. Board and engine conversations already archived are kept.\nThis removes only the project entries, not the files on disk.\nThis action cannot be undone.',
    );
    // With no listed thread the line still shows: it is the only sign these exist.
    expect(
      planProjectRemoval({
        members: [local],
        checkouts: [local],
        groupMemberCount: 1,
        hasOtherMembers: false,
        displayName: "Repo",
        threads: [],
        serverOwnedThreadCount: 1,
      }).confirmationMessage,
    ).toContain("1 conversation started by a board or the engine is archived, not deleted.");
  });

  it("says a project's already archived board conversations are kept when none is active", async () => {
    const other = ProjectId.make("other-project");
    const rows = [{ projectId: local.id }, { projectId: local.id }, { projectId: other }];
    // Each environment is asked once, and only the members' projects are counted.
    const asked: EnvironmentId[] = [];
    const read = async (environmentId: EnvironmentId) => {
      asked.push(environmentId);
      return environmentId === local.environmentId ? rows : [{ projectId: local.id }];
    };
    expect(await archivedServerOwnedThreadCount({ members: [local], read })).toBe(2);
    expect(await archivedServerOwnedThreadCount({ members: [local, remote], read })).toBe(3);
    expect(asked).toEqual([local.environmentId, local.environmentId, remote.environmentId]);
    // A server without the list, a failed read and a read that never answers all count as none.
    expect(await archivedServerOwnedThreadCount({ members: [local], read: async () => null })).toBe(
      0,
    );
    expect(
      await archivedServerOwnedThreadCount({
        members: [local],
        read: () => Promise.reject(new Error("offline")),
      }),
    ).toBe(0);
    expect(
      await archivedServerOwnedThreadCount({
        members: [local],
        read: () => new Promise(() => {}),
        timeoutMs: 5,
      }),
    ).toBe(0);

    // Every board conversation of the project is archived: the shell counts none.
    const plan = planProjectRemoval({
      members: [local],
      checkouts: [local],
      groupMemberCount: 1,
      hasOtherMembers: false,
      displayName: "Repo",
      threads: [],
      serverOwnedThreadCount: 0,
      archivedServerOwnedThreadCount: 2,
    });
    expect(plan.confirmationMessage).toBe(
      'Remove project "Repo"?\nPath: /work/repo\nEnvironment: Local\nAny archived threads are deleted from T3 Code. Provider sessions are kept.\n2 archived conversations started by a board are kept, not deleted.\nThis removes only the project entries, not the files on disk.\nThis action cannot be undone.',
    );
    expect(
      planProjectRemoval({
        members: [local],
        checkouts: [local],
        groupMemberCount: 1,
        hasOtherMembers: false,
        displayName: "Repo",
        threads: [],
        archivedServerOwnedThreadCount: 1,
      }).confirmationMessage,
    ).toContain("1 archived conversation started by a board is kept, not deleted.");
    // With an active one the archive line already says the archived are kept: one line, not two.
    const both = planProjectRemoval({
      members: [local],
      checkouts: [local],
      groupMemberCount: 1,
      hasOtherMembers: false,
      displayName: "Repo",
      threads: [],
      serverOwnedThreadCount: 1,
      archivedServerOwnedThreadCount: 2,
    }).confirmationMessage;
    expect(both).toContain("Board and engine conversations already archived are kept.");
    expect(both).not.toContain("archived conversations started by a board are kept");
    // No board conversation at all: the dialog is what it was.
    expect(
      planProjectRemoval({
        members: [local],
        checkouts: [local],
        groupMemberCount: 1,
        hasOtherMembers: false,
        displayName: "Repo",
        threads: [],
        archivedServerOwnedThreadCount: 0,
      }).confirmationMessage,
    ).not.toContain("started by a board");
  });

  it("limits a checkout's thread count to its listed threads in that environment and project", () => {
    const plan = planProjectRemoval({
      members: [local],
      groupMemberCount: 2,
      hasOtherMembers: false,
      checkouts: [local, remote],
      displayName: "Repo",
      threads: [
        { id: parentId, environmentId: local.environmentId, projectId: local.id, lineage: listed },
        {
          id: ThreadId.make("subagent"),
          environmentId: local.environmentId,
          projectId: local.id,
          lineage: { ...child, relationshipToParent: "subagent" },
        },
        {
          id: ThreadId.make("side-chat"),
          environmentId: local.environmentId,
          projectId: local.id,
          lineage: { ...child, relationshipToParent: "fork", sideChat: true },
        },
        {
          id: ThreadId.make("remote"),
          environmentId: remote.environmentId,
          projectId: remote.id,
          lineage: listed,
        },
      ],
      snapshotSequence: (environmentId) => (environmentId === local.environmentId ? 7 : undefined),
    });
    expect(plan.projectThreads).toHaveLength(3);
    expect(plan.confirmedThreads(local)).toEqual({
      expectedThreadIds: [parentId, ThreadId.make("subagent"), ThreadId.make("side-chat")],
      snapshotSequence: 7,
    });
    expect(plan.confirmationMessage).toBe(
      'Remove checkout "Repo" and delete its 1 thread?\nPath: /work/repo\nEnvironment: Local\nThose threads and any archived threads are deleted from T3 Code. Provider sessions are kept.\nOther entries in this grouped project are unaffected.\nThis action cannot be undone.',
    );
  });

  it("moves unsent work only to a checkout that is still there, on its own machine first", () => {
    const clone = { ...remote, id: ProjectId.make("clone") };
    const checkouts = [local, remote, clone];
    const { draftMoves } = planProjectRemoval({
      members: checkouts,
      groupMemberCount: 3,
      hasOtherMembers: false,
      checkouts,
      displayName: "Repo",
      threads: [],
    });
    expect(draftMoves([remote])).toEqual([{ from: remote, to: clone }]);
    // Removing the project stopped at its last checkout, which then takes the work of the others.
    expect(draftMoves([remote, clone])).toEqual([
      { from: remote, to: local },
      { from: clone, to: local },
    ]);
    // With all gone nothing moves, so no files upload to a machine that lost the project.
    expect(draftMoves(checkouts).map(({ to }) => to)).toEqual([undefined, undefined, undefined]);
  });
});
