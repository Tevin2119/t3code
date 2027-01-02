import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { Thread } from "../types";
import { makeThreadFixture } from "../test-fixtures";
import {
  buildProjectActionItems,
  buildThreadActionItems,
  boardTaskSearchPath,
  buildBoardTaskActionItems,
  buildLinkedThreadActionItems,
  filterCommandPaletteGroups,
  reduceCommandPaletteUiState,
  resolveAddProjectEntry,
  createCommandPaletteSearchState,
  reduceCommandPaletteSearchState,
  type CommandPaletteUiState,
} from "./CommandPalette.logic";

describe("linked pull request thread navigation", () => {
  it("lists a linked board task by its task, and opens the task and never its thread", async () => {
    const environmentId = EnvironmentId.make("remote");
    const runThread = vi.fn(async () => {});
    const runBoardTask = vi.fn(async () => {});
    const linkedThreads = {
      environmentId,
      threads: [],
      boardTasks: [
        { board: "work", taskId: "task-7", title: "Ship the thing", ended: false },
        // Deleted or moved for good: still a row, by the title its thread kept.
        { board: "work", taskId: "task-8", title: "Gone", ended: true },
      ],
    };
    const query = "https://github.com/acme/web/pull/42";
    const [item, ended, ...rest] = buildLinkedThreadActionItems({
      ...linkedThreads,
      query,
      icon: null,
      runThread,
      runBoardTask,
    });
    expect(rest).toEqual([]);
    expect(item?.title).toBe("Board task: Ship the thing");
    expect(item?.threadRef).toBeUndefined();
    await item?.run();
    expect(runBoardTask).toHaveBeenCalledWith({ environmentId, taskId: "task-7" });
    // An ended task opens the board, where its archived conversation is listed.
    expect(ended?.title).toBe("Board task: Gone");
    await ended?.run();
    expect(runBoardTask).toHaveBeenLastCalledWith({ environmentId, taskId: null });
    expect(runThread).not.toHaveBeenCalled();
    // A surface that cannot open a task view lists no row that would open the thread instead.
    expect(
      buildLinkedThreadActionItems({ ...linkedThreads, query, icon: null, runThread }),
    ).toEqual([]);
  });
});

describe("board tasks", () => {
  it("lists the board's tasks as the person types, by number or title, each opening its task", async () => {
    const runTask = vi.fn(async () => {});
    const taskSearchItems = buildBoardTaskActionItems({
      tasks: [
        { id: "task-1", number: 1001, title: "Rework the board sync" },
        { id: "task-2", number: 1002, title: "Ship the onboarding copy" },
      ],
      icon: null,
      runTask,
    });
    const search = (query: string, tasks = taskSearchItems) =>
      filterCommandPaletteGroups({
        activeGroups: [],
        query,
        isInSubmenu: false,
        projectSearchItems: [],
        threadSearchItems: [],
        taskSearchItems: tasks,
      });
    const titles = (query: string, tasks = taskSearchItems) =>
      search(query, tasks)
        .filter((group) => group.value === "tasks-search")
        .flatMap((group) => group.items.map((item) => item.title));
    expect(titles("sync")).toEqual(["#1001 Rework the board sync"]);
    expect(titles("1002")).toEqual(["#1002 Ship the onboarding copy"]);
    expect(titles("#1001")).toEqual(["#1001 Rework the board sync"]);
    // Nothing before anything is typed, and nothing from a board that is not there.
    expect(search("")).toEqual([]);
    expect(titles("sync", [])).toEqual([]);
    const [group] = search("onboarding");
    expect(group?.label).toBe("Tasks");
    const picked = group?.items[0];
    if (picked?.kind === "action") await picked.run();
    expect(runTask).toHaveBeenCalledExactlyOnceWith("task-2");
  });

  it("asks the board's own search for what is typed, so a task older than the newest 200 is found", () => {
    // 250 tasks, newest first as the engine lists them; the one asked for is the oldest.
    const board = Array.from({ length: 250 }, (_, index) => {
      const number = 250 - index;
      return { id: `task-${number}`, number, title: number === 1 ? "Migrate the ledger" : "Chore" };
    });
    // The engine's list: `q` looks through every task, and `limit` cuts what comes back.
    const engine = (path: string) => {
      const params = new URL(path, "http://engine").searchParams;
      const q = (params.get("q") ?? "").toLowerCase();
      return board
        .filter((task) => `#${task.number} ${task.title}`.toLowerCase().includes(q))
        .slice(0, Number(params.get("limit")));
    };
    const path = boardTaskSearchPath(" ledger ", "work");
    expect(path).toBe("/api/tasks?q=ledger&limit=100&set=work");
    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "ledger",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
      taskSearchItems: buildBoardTaskActionItems({
        tasks: engine(path!),
        icon: null,
        runTask: async () => {},
      }),
    });
    expect(groups.flatMap((group) => group.items.map((item) => item.title))).toEqual([
      "#1 Migrate the ledger",
    ]);
    expect(boardTaskSearchPath("  ", "work")).toBeNull();
  });
});

describe("reduceCommandPaletteUiState", () => {
  it("starts a new session when a shortcut replaces the active mode", () => {
    let state: CommandPaletteUiState = {
      open: false,
      mode: "command",
      openIntent: null,
      session: 0,
    };
    state = reduceCommandPaletteUiState(state, { _tag: "OpenNewThreadIn" });
    expect(state).toMatchObject({ open: true, openIntent: { kind: "new-thread-in" }, session: 1 });
    state = reduceCommandPaletteUiState(state, { _tag: "ToggleMode", mode: "files" });
    expect(state).toMatchObject({ mode: "files", openIntent: null, session: 2 });
    state = reduceCommandPaletteUiState(state, { _tag: "OpenAddProject" });
    expect(state).toMatchObject({
      mode: "command",
      openIntent: { kind: "add-project" },
      session: 3,
    });
  });
});

describe("resolveAddProjectEntry", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");

  it("asks for an environment when there is a choice or no connected default", () => {
    expect(
      resolveAddProjectEntry([{ environmentId: local }, { environmentId: remote }], local),
    ).toEqual({ kind: "choose-environment" });
    expect(resolveAddProjectEntry([{ environmentId: local }], null)).toEqual({
      kind: "choose-environment",
    });
  });
});

const LOCAL_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const PROJECT_ID = ProjectId.make("project-1");

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return makeThreadFixture({
    id: ThreadId.make("thread-1"),
    environmentId: LOCAL_ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    messages: [],
    proposedPlans: [],
    createdAt: "2026-03-01T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    updatedAt: "2026-03-01T00:00:00.000Z",
    latestRun: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  });
}

describe("buildThreadActionItems", () => {
  it("orders groups by their best match, so a strong thread is not under a weak action", () => {
    const action = (value: string, title: string) => ({
      kind: "action" as const,
      value,
      searchTerms: [title],
      title,
      icon: null,
      run: async () => undefined,
    });
    const threadSearchItems = buildThreadActionItems({
      threads: [makeThread({ title: "Upgrade to pnpm 12" })],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const labels = (query: string) =>
      filterCommandPaletteGroups({
        activeGroups: [
          { value: "actions", label: "Actions", items: [action("action:upload", "Upload file")] },
        ],
        query,
        isInSubmenu: false,
        projectSearchItems: [],
        threadSearchItems,
      }).map((group) => group.label);

    expect(labels("upgrade")).toEqual(["Threads"]);
    expect(labels("upl")).toEqual(["Actions"]);
    // A short query still finds a command by a keyword it equals.
    const prGroups = filterCommandPaletteGroups({
      activeGroups: [
        {
          value: "actions",
          label: "Actions",
          items: [
            {
              kind: "action",
              value: "action:open-prs",
              searchTerms: ["Open pull requests", "pr", "prs", "review"],
              title: "Open pull requests",
              icon: null,
              run: async () => undefined,
            },
            action("action:project", "Project settings"),
          ],
        },
      ],
      query: "pr",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
    });
    expect(prGroups.flatMap((group) => group.items.map((item) => item.value))).toEqual([
      "action:open-prs",
      "action:project",
    ]);
    expect(labels("up")).toEqual(["Actions", "Threads"]);
    expect(labels("pnpm up")).toEqual(["Threads"]);
  });

  it("labels a thread by its latest run, not only its last message", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-04T00:01:00.000Z"));
    try {
      const [item] = buildThreadActionItems({
        threads: [
          makeThread({
            latestUserMessageAt: "2026-03-01T00:00:00.000Z",
            latestRun: {
              runId: RunId.make("run-1"),
              status: "completed",
              requestedAt: "2026-03-01T00:00:00.000Z",
              startedAt: "2026-03-01T00:00:00.000Z",
              completedAt: "2026-03-04T00:00:00.000Z",
              assistantMessageId: null,
            },
          }),
        ],
        projectByKey: new Map(),
        icon: null,
        runThread: async () => undefined,
      });

      expect(item?.timestamp).toBe("1m ago");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reuses a thread's search subject across builds", () => {
    const threads = [makeThread({ title: "Upgrade to pnpm 12" })];
    const build = () =>
      buildThreadActionItems({
        threads,
        projectByKey: new Map(),
        icon: null,
        runThread: async () => undefined,
      })[0]?.threadSearch;

    const subject = build();
    expect(subject?.title).toBe(threads[0]!.title);
    expect(build()).toBe(subject);
  });

  it("hides subagent threads, board tasks' conversations and delegated tasks but keeps forks", () => {
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    const boardTaskId = ThreadId.make("board-task");
    const items = buildThreadActionItems({
      threads: [
        makeThread({ id: parentId, title: "Parent" }),
        makeThread({
          id: delegatedId,
          title: "Delegated task",
          delegatedFrom: {
            environmentId: LOCAL_ENVIRONMENT_ID,
            threadId: parentId,
            title: "Parent",
          },
        }),
        // A board task's conversation opens in the task's view, which the board's rows list.
        makeThread({
          id: boardTaskId,
          title: "Board task conversation",
          lineage: {
            rootThreadId: boardTaskId,
            parentThreadId: null,
            relationshipToParent: null,
            engineIntake: "board-task:board-1:task-7",
          },
        }),
        makeThread({
          id: ThreadId.make("subagent"),
          title: "Subagent",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThread({
          id: ThreadId.make("fork"),
          title: "Fork",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "fork",
          },
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    expect(items.map((item) => item.value).toSorted()).toEqual([
      "thread:environment-local:fork",
      "thread:environment-local:parent",
    ]);
  });

  it("ranks word-start title matches above newer mid-word matches", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("mid-word"),
          title: "Fix oauth redirect",
          updatedAt: "2026-03-20T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("word-start"),
          title: "Clean up auth tokens",
          updatedAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("branch-word-start"),
          title: "Refactor login",
          branch: "feature/auth-cleanup",
          updatedAt: "2026-03-01T00:00:00.000Z",
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "auth",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });

    expect(groups[0]?.items.map((item) => item.value)).toEqual([
      "thread:environment-local:word-start",
      "thread:environment-local:branch-word-start",
      "thread:environment-local:mid-word",
    ]);
  });

  it("excludes orphan remote delegates and departed handoff copies even outside delegatedUnderParent", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({ id: ThreadId.make("listed"), title: "Deploy fix" }),
        makeThread({
          id: ThreadId.make("orphan-delegate"),
          title: "Deploy fix",
          delegatedFrom: {
            environmentId: EnvironmentId.make("env-remote"),
            threadId: ThreadId.make("archived-parent"),
            title: "Deploy fix",
          },
        }),
        makeThread({
          id: ThreadId.make("departed-copy"),
          title: "Deploy fix",
          handoff: {
            handoffId: "h-1",
            state: "departed",
            environmentId: EnvironmentId.make("env-remote"),
            label: "Remote",
            threadId: ThreadId.make("continued"),
          },
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    expect(items.map((item) => item.value)).toEqual(["thread:environment-local:listed"]);
  });

  it("strips home-directory prefixes from project search terms while preserving description", () => {
    const project = {
      id: PROJECT_ID,
      environmentId: LOCAL_ENVIRONMENT_ID,
      title: "Web App",
      displayName: "Web App",
      workspaceRoot: "/Users/theo/code/web-app",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      scripts: [],
    };
    const [item] = buildProjectActionItems({
      projects: [project],
      valuePrefix: "project",
      icon: () => null,
      runProject: async () => undefined,
    });

    expect(item?.description).toBe("/Users/theo/code/web-app");
    expect(item?.searchTerms).toContain("code/web-app");
    expect(item?.searchTerms.join(" ").toLowerCase()).not.toContain("theo");
    expect(item?.searchTerms.join(" ").toLowerCase()).not.toContain("users");
  });

  it("does not match scratch threads on the 'No project' placeholder title", () => {
    const scratchProjectId = ProjectId.make("scratch");
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("scratch-1"),
          projectId: scratchProjectId,
          title: "Quick investigation",
        }),
      ],
      projectByKey: new Map([
        [`${LOCAL_ENVIRONMENT_ID}:${scratchProjectId}`, { title: "No project", isScratch: true }],
      ]),
      icon: null,
      runThread: async () => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "project",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });

    expect(groups).toEqual([]);
  });
});

it.each(["#10839", "https://github.com/pingdotgg/t3code/pull/10839"])(
  "finds linked threads from PR query %s",
  (query) => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          title: "Implementation",
          pullRequests: [
            {
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 10839,
              url: "https://github.com/pingdotgg/t3code/pull/10839",
              source: "manual",
              linkedAt: "2026-09-08T00:00:00Z",
              snapshot: null,
              stack: null,
            },
          ],
        }),
        makeThread({ id: ThreadId.make("unrelated"), title: "Other work" }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query,
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });
    expect(groups.flatMap((group) => group.items.map((item) => item.title))).toEqual([
      "Implementation",
    ]);
  },
);

describe("command palette search return", () => {
  const picker = { addonIcon: null, groups: [] };

  it("restores each parent query when backing out of nested pickers", () => {
    let state = createCommandPaletteSearchState(">new thread");
    state = reduceCommandPaletteSearchState(state, { type: "push", view: picker });
    expect(state.query).toBe("");
    state = reduceCommandPaletteSearchState(state, { type: "query", query: "remote project" });
    state = reduceCommandPaletteSearchState(state, {
      type: "push",
      view: { ...picker, initialQuery: "~/" },
    });
    expect(state.query).toBe("~/");

    state = reduceCommandPaletteSearchState(state, { type: "query", query: "" });
    state = reduceCommandPaletteSearchState(state, { type: "back" });
    expect(state.query).toBe("remote project");
    expect(state.views).toHaveLength(1);
    state = reduceCommandPaletteSearchState(state, { type: "back" });
    expect(state.query).toBe(">new thread");
    expect(state.views).toHaveLength(0);
  });
});
