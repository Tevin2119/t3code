import { DeliveryActInput } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  fullAutoAttribution,
  deliveryRequestBody,
  environmentForBranch,
  readsRefreshedBy,
  parseRunExecution,
  parseRepositories,
  parseSeatLive,
  waitingWords,
  chosenTeamUnavailable,
  deliveryEnvironmentChoice,
  decideTeamForSend,
  deliveryFailureText,
  describeBinding,
  isStaleReading,
  deliveryFailureProblems,
  moveSeat,
  parseBoard,
  draftAgainstRead,
  crewLine,
  nowLine,
  parseBoardSeats,
  parseBriefing,
  repeatKeys,
  parseCards,
  parseSeatSettings,
  parseTask,
  stepsCutByT3,
  parseTeamDefaults,
  parseTeamProfile,
  parseTeams,
  parseTrackRecord,
  resolveDraftTeam,
  resolveInheritedTeam,
  resolveTeamChoice,
  rolesForHarness,
  seatOfferFor,
  seatSettingsToSend,
  seatSources,
  selectableTeams,
  teamListStatus,
  teamTaskBlock,
  withFallbacks,
} from "./delivery.ts";

const seat = (overrides: Record<string, unknown>) => ({
  seat: "developer",
  role: "lead-developer",
  harness: "claude",
  model: "claude-fable-5-1",
  provider: "anthropic",
  required: true,
  available: true,
  why: null,
  tools: ["delivery"],
  ...overrides,
});
const teams = parseTeams([
  {
    team: "development",
    purpose: "Build.",
    configuration: "development@2#abc",
    available: true,
    why: null,
    seats: [
      seat({}),
      seat({ seat: "lead", role: "team-lead", harness: "codex" }),
      seat({
        seat: "support",
        role: "maintainer",
        harness: "hermes",
        available: false,
        why: "hermes is not installed or not on the path",
      }),
    ],
    specialists: ["backend"],
    roles: [
      {
        role: "lead-developer",
        title: "Lead developer",
        summary: "Builds.",
        harnesses: ["claude"],
      },
      { role: "maintainer", title: "Maintainer", summary: "Keeps.", harnesses: ["hermes"] },
      { role: "qa-attack", title: "QA, attacking", summary: "Breaks.", harnesses: ["opencode"] },
      { role: "team-lead", title: "Team lead", summary: "Leads.", harnesses: ["codex"] },
    ],
    settings: [
      {
        seat: "developer",
        harness: "claude",
        now: { model: "claude-fable-5-1", reasoning: null, access: "full" },
        may: { model: true, reasoning: ["low", "high"], access: ["full", "read-only"] },
        why: { model: null, reasoning: null, access: null },
      },
      {
        seat: "support",
        harness: "hermes",
        now: { model: null, reasoning: null, access: "full" },
        may: { model: false, reasoning: [], access: ["full"] },
        why: { model: "set in hermes itself", reasoning: "none", access: "full only" },
      },
    ],
    workflows: [
      {
        id: "standard",
        title: "Standard flow",
        stages: ["triage", "plan"],
        stop: "a person decides",
      },
    ],
  },
  {
    team: "rnd",
    purpose: "Research.",
    configuration: "rnd@2#def",
    available: true,
    seats: [
      seat({ seat: "challenger", role: "challenger", harness: "kimi" }),
      seat({ seat: "scout", role: "scout", harness: "kimi" }),
    ],
  },
  { purpose: "no name, so it is dropped" },
  "not a team",
]);

describe("resolveTeamChoice", () => {
  it("is manual when no team is chosen", () => {
    expect(resolveTeamChoice({ teams, team: null, role: null, driver: "claudeAgent" })).toEqual({
      state: "manual",
    });
  });

  it("finds the one role a harness has in a team", () => {
    expect(
      resolveTeamChoice({ teams, team: "development", role: null, driver: "claudeAgent" }),
    ).toEqual({ state: "ready", team: "development", role: "lead-developer" });
    expect(resolveTeamChoice({ teams, team: "development", role: null, driver: "codex" })).toEqual({
      state: "ready",
      team: "development",
      role: "team-lead",
    });
  });

  it("asks for a role when the harness can take several, and takes a valid one", () => {
    expect(resolveTeamChoice({ teams, team: "rnd", role: null, driver: "kimi" })).toEqual({
      state: "choose-role",
      team: "rnd",
      roles: ["challenger", "scout"],
    });
    expect(resolveTeamChoice({ teams, team: "rnd", role: "scout", driver: "kimi" })).toEqual({
      state: "ready",
      team: "rnd",
      role: "scout",
    });
    // A role left over from another team is not taken for a choice.
    expect(
      resolveTeamChoice({ teams, team: "rnd", role: "lead-developer", driver: "kimi" }).state,
    ).toBe("choose-role");
  });

  it("lets any role of the team be chosen, with the harness's own role first", () => {
    const development = teams.find((team) => team.team === "development")!;
    expect(rolesForHarness(development, "claude")).toMatchObject({
      held: "lead-developer",
      roles: [
        { role: "lead-developer" },
        { role: "maintainer" },
        { role: "qa-attack" },
        { role: "team-lead" },
      ],
    });
    expect(
      resolveTeamChoice({ teams, team: "development", role: "qa-attack", driver: "claudeAgent" }),
    ).toEqual({ state: "ready", team: "development", role: "qa-attack" });
    // A harness with no seat in the team can still take a role, once one is chosen.
    expect(resolveTeamChoice({ teams, team: "rnd", role: null, driver: "claudeAgent" })).toEqual({
      state: "choose-role",
      team: "rnd",
      roles: ["challenger", "scout"],
    });
    expect(resolveTeamChoice({ teams, team: "rnd", role: "scout", driver: "claudeAgent" })).toEqual(
      { state: "ready", team: "rnd", role: "scout" },
    );
  });

  it("blocks the send when the team cannot serve this harness", () => {
    expect(
      resolveTeamChoice({ teams, team: "development", role: null, driver: "cursor" }),
    ).toMatchObject({ state: "blocked" });
    expect(resolveTeamChoice({ teams, team: "development", role: null, driver: "hermes" })).toEqual(
      {
        state: "blocked",
        team: "development",
        why: "hermes is not installed or not on the path",
      },
    );
    expect(
      resolveTeamChoice({ teams, team: "sales", role: null, driver: "claudeAgent" }),
    ).toMatchObject({
      state: "blocked",
      why: "This team is not set up. Choose another team, or No team.",
    });
  });
});

describe("settled team availability", () => {
  it.each([
    { name: "retained offered team", body: [{ team: "rnd" }], unavailable: false },
    { name: "retained missing team", body: [{ team: "alpha" }], unavailable: true },
    { name: "retained empty list", body: [], unavailable: true },
    { name: "retained malformed body", body: {}, unavailable: true },
    { name: "no body", body: null, unavailable: false },
    { name: "undefined body", body: undefined, unavailable: false },
  ])("uses $name after a failed reading", ({ body, unavailable }) => {
    expect(chosenTeamUnavailable({ body, error: "offline" }, { team: "rnd" })).toBe(unavailable);
  });

  it("does not rule out a choice still awaiting teams", () => {
    expect(
      chosenTeamUnavailable(
        { body: [{ team: "alpha" }], error: "offline" },
        { team: "rnd", awaitingTeams: true },
      ),
    ).toBe(false);
  });

  it("clears unavailability when a successful reading offers the choice again", () => {
    const draft = { team: "rnd" };
    expect(chosenTeamUnavailable({ body: [], error: "offline" }, draft)).toBe(true);
    expect(chosenTeamUnavailable({ body: [{ team: "rnd" }], error: null }, draft)).toBe(false);
  });
});

describe("the team a draft starts from", () => {
  const offered = selectableTeams([
    { team: "development", seats: [seat({})] },
    { team: "rnd", seats: [seat({ seat: "scout", role: "scout", harness: "kimi" })] },
    { team: "triage", seats: [seat({})] },
  ]);
  const inherited = (team: string | null) => ({ team, role: null });

  it("offers every team but triage", () => {
    expect(offered.map((team) => team.team)).toEqual(["development", "rnd"]);
    expect(selectableTeams(null)).toEqual([]);
  });

  it("tells teams not read yet from a reading that failed and from a list, even an empty one", () => {
    expect(teamListStatus({ body: null, error: null })).toBe("pending");
    expect(teamListStatus({ body: null, error: "No answer." })).toBe("failed");
    expect(teamListStatus({ body: [{ team: "rnd" }], error: "No answer." })).toBe("failed");
    expect(teamListStatus({ body: [], error: null })).toBe("loaded");
  });

  it("falls back to No team for a thread and to development for Orchestrator mode", () => {
    const start = (remembered: string | null | undefined, mode: "plain" | "orchestrator") =>
      resolveInheritedTeam({ remembered, teams: offered, status: "loaded", mode });
    // Nothing remembered: the two fallbacks, apart.
    expect(start(undefined, "plain")).toBeNull();
    expect(start(undefined, "orchestrator")).toBe("development");
    // No team remembered.
    expect(start(null, "plain")).toBeNull();
    expect(start(null, "orchestrator")).toBe("development");
    // A team that is offered.
    expect(start("rnd", "plain")).toBe("rnd");
    expect(start("rnd", "orchestrator")).toBe("rnd");
    expect(start("development", "plain")).toBe("development");
    // A team no longer offered, triage among them.
    expect(start("old", "plain")).toBeNull();
    expect(start("old", "orchestrator")).toBe("development");
    expect(start("triage", "plain")).toBeNull();
    expect(start("triage", "orchestrator")).toBe("development");
  });

  it("gives a remembered team up only when the teams were read", () => {
    for (const mode of ["plain", "orchestrator"] as const) {
      for (const status of ["pending", "failed"] as const) {
        expect(resolveInheritedTeam({ remembered: "old", teams: [], status, mode })).toBe("old");
      }
    }
    expect(
      resolveInheritedTeam({ remembered: "rnd", teams: [], status: "loaded", mode: "plain" }),
    ).toBeNull();
    expect(
      resolveInheritedTeam({
        remembered: "rnd",
        teams: [],
        status: "loaded",
        mode: "orchestrator",
      }),
    ).toBe("development");
  });

  it("shows and sends a remembered team that is gone as No team, and keeps a person's choice", () => {
    const stale = resolveDraftTeam({
      draft: inherited("old"),
      explicit: false,
      teams: offered,
      status: "loaded",
    });
    expect(stale).toEqual({ team: null, role: null });
    // The picker says nothing is wrong, and the send starts an ordinary thread.
    expect(resolveTeamChoice({ teams: offered, ...stale, driver: "claudeAgent" })).toEqual({
      state: "manual",
    });

    const listed = inherited("rnd");
    expect(
      resolveDraftTeam({ draft: listed, explicit: false, teams: offered, status: "loaded" }),
    ).toBe(listed);
    const waiting = inherited("old");
    for (const status of ["pending", "failed"] as const) {
      expect(resolveDraftTeam({ draft: waiting, explicit: false, teams: [], status })).toBe(
        waiting,
      );
    }
    // What the person chose for the thread is not replaced without a word.
    const chosen = { team: "old", role: "scout" };
    expect(
      resolveDraftTeam({ draft: chosen, explicit: true, teams: offered, status: "loaded" }),
    ).toBe(chosen);
    const none = inherited(null);
    expect(
      resolveDraftTeam({ draft: none, explicit: true, teams: offered, status: "loaded" }),
    ).toBe(none);
  });
});

describe("describeBinding", () => {
  it("never labels an unbound thread as a team's", () => {
    expect(describeBinding(null)).toMatchObject({ label: "Manual / legacy", managed: false });
    expect(describeBinding(undefined).managed).toBe(false);
  });

  it("shows the team, the role and the setup the thread started with", () => {
    const described = describeBinding({
      threadId: "thread-1" as never,
      session: "session-1" as never,
      team: "rnd" as never,
      role: "researcher" as never,
      seat: "researcher" as never,
      harness: "claude" as never,
      driver: "claudeAgent" as never,
      workspace: "C:/work" as never,
      configuration: "rnd@2#def" as never,
      requestedModel: null,
      memoryScope: "team:rnd" as never,
      tools: ["delivery"],
      project: "C:/work",
      boundAt: "2026-09-28T10:00:00.000Z",
    });
    expect(described.label).toBe("rnd · researcher");
    expect(described.detail).toContain("rnd@2#def");
    expect(described.managed).toBe(true);
  });
});

const card = (overrides: Record<string, unknown> = {}) => ({
  id: "task-1",
  number: 1001,
  title: "Add a file",
  team: "development",
  lane: "validation",
  state: "doing",
  revision: 2,
  origin: "person",
  owner: "Sam",
  priority: "high",
  priorityBy: "triage",
  tags: ["engine", 7],
  created: "2026-09-28T09:00:00Z",
  updated: "2026-09-28T10:00:00Z",
  submitted: "2026-09-28T09:01:00Z",
  held: false,
  parts: [{ id: "task-2", number: 1002, title: "Part", lane: "human-review", state: "doing" }],
  partsDelivered: 1,
  run: { id: "run-1", state: "running", stage: "qa", candidate: "abc", configuration: "c" },
  stage: "qa",
  workers: [
    { seat: "qa-attack", harness: "opencode", role: "qa-attack", stage: "qa" },
    {
      seat: "qa-validate",
      harness: "kimi",
      role: "qa-validate",
      stage: "qa",
      waiting: "memory headroom",
    },
  ],
  paused: null,
  qa: { votes: [{ seat: "qa-third", provider: "deepseek", verdict: "pass" }], needed: 2 },
  findings: { open: 1, all: 3 },
  approvals: [{ actor: "Sam", decision: "approve", stands: false }],
  questions: 1,
  unread: 2,
  unanswered: 1,
  files: 3,
  last: { at: "2026-09-28T10:00:00Z", by: "lead", from: "team", kind: "question", text: "Which?" },
  blocker: "Which folder?",
  waitingOn: "person",
  actions: ["stop", 7],
  ...overrides,
});

describe("parseBoard", () => {
  it("reads lanes and cards and drops what it cannot read", () => {
    const board = parseBoard({
      view: "development",
      views: [{ id: "development", title: "Development" }],
      teams: ["development", "rnd"],
      waiting: 1,
      lanes: [{ lane: "validation", title: "Testing", cards: [card(), "not a card"] }],
      notices: [{ key: "seat:x", kind: "credit", text: "Out of credit.", count: 2 }],
      note: null,
    });
    expect(board?.lanes[0]?.cards).toHaveLength(1);
    const read = board?.lanes[0]?.cards[0];
    expect(read?.findings).toEqual({ open: 1, all: 3 });
    expect(read?.actions).toEqual(["stop"]);
    expect(read?.approvals[0]?.stands).toBe(false);
    expect(read?.run?.stage).toBe("qa");
    expect(board?.notices[0]?.count).toBe(2);
    expect([board?.waiting, board?.teams]).toEqual([1, ["development", "rnd"]]);
  });

  it("reads what a card shows: its number, who holds it, and what waits", () => {
    const read = parseBoard({ lanes: [{ lane: "validation", title: "Testing", cards: [card()] }] })
      ?.lanes[0]?.cards[0];
    expect([read?.number, read?.priority, read?.priorityBy, read?.owner]).toEqual([
      1001,
      "high",
      "triage",
      "Sam",
    ]);
    expect(read?.tags).toEqual(["engine"]);
    expect(read?.workers).toEqual([
      {
        seat: "qa-attack",
        harness: "opencode",
        role: "qa-attack",
        stage: "qa",
        specialist: null,
        since: null,
        waiting: null,
        waitingWhy: null,
      },
      // One the engine holds is read as waiting, with what for.
      {
        seat: "qa-validate",
        harness: "kimi",
        role: "qa-validate",
        stage: "qa",
        specialist: null,
        since: null,
        waiting: "memory headroom",
        waitingWhy: null,
      },
    ]);
    expect([read?.questions, read?.unread, read?.unanswered, read?.files]).toEqual([1, 2, 1, 3]);
    expect([read?.waitingOn, read?.blocker]).toEqual(["person", "Which folder?"]);
    expect(read?.qa).toEqual({
      votes: [{ seat: "qa-third", provider: "deepseek", verdict: "pass" }],
      needed: 2,
    });
    expect([read?.parts[0]?.number, read?.partsDelivered]).toEqual([1002, 1]);
  });

  it("takes a priority it does not know for the usual one", () => {
    const read = parseBoard({
      lanes: [{ lane: "ready", title: "Ready", cards: [card({ priority: "whenever" })] }],
    })?.lanes[0]?.cards[0];
    expect(read?.priority).toBe("medium");
  });

  it("is null for an answer that is not a board", () => {
    expect(parseBoard({ error: "not found" })).toBeNull();
    expect(parseBoard(null)).toBeNull();
  });
});

describe("a run's recorded execution", () => {
  const runWith = (execution: unknown) =>
    parseCards([{ ...card(), run: { ...card().run, execution } }])[0]!.run!.execution;

  it("reads the mode the engine recorded and its fallback reason, never a guess", () => {
    expect(runWith({ mode: "lead", fallback: null })).toEqual({
      mode: "lead",
      fallbackReason: null,
    });
    expect(
      runWith({ mode: "engine", fallback: { from: "lead", reason: "Lead is unavailable." } }),
    ).toEqual({ mode: "engine", fallbackReason: "Lead is unavailable." });
    // An unknown recorded mode is shown as recorded.
    expect(runWith({ mode: "t3", fallback: { from: "lead", reason: "Odd." } })).toEqual({
      mode: "t3",
      fallbackReason: "Odd.",
    });
  });

  it("reports the engine fallback for a lead request on an unsubmitted task", () => {
    const reason = "An unsubmitted task cannot hold a lead lease.";
    const execution = { mode: "engine", fallback: { from: "lead", reason } };
    expect(parseRunExecution(execution)).toEqual({ mode: "engine", fallbackReason: reason });
    expect(runWith(execution)).toEqual({ mode: "engine", fallbackReason: reason });
  });

  it("reads nothing from legacy or damaged records", () => {
    expect(parseCards([card()])[0]!.run!.execution).toBeNull();
    for (const damaged of [null, "lead", { mode: 1 }, { mode: " " }, { fallback: null }])
      expect(runWith(damaged)).toBeNull();
    expect(runWith({ mode: "engine", fallback: { reason: 3 } })).toEqual({
      mode: "engine",
      fallbackReason: null,
    });
  });
});

describe("parseCards", () => {
  it("reads what a search answers with", () => {
    expect(parseCards([card(), { title: "no id" }, null]).map((item) => item.number)).toEqual([
      1001,
    ]);
    expect(parseCards({ error: "no" })).toEqual([]);
  });
});

const seatSetting = (overrides: Record<string, unknown> = {}) => ({
  seat: "lead",
  title: "Lead developer",
  role: "team-lead",
  harness: "codex",
  provider: "openai",
  defined: { harness: "codex", model: "gpt-6-astra", reasoning: null, access: "full" },
  now: { harness: "codex", model: "gpt-6-astra", reasoning: null, access: "full" },
  saved: {},
  models: ["gpt-6-astra", "gpt-6-sol"],
  may: {
    harness: ["claude", "codex", "kimi"],
    model: true,
    reasoning: ["low", "high"],
    access: ["full", "read-only"],
  },
  byHarness: {
    claude: { model: true, reasoning: ["low", "high", "max"], access: ["full", "workspace"] },
    codex: { model: true, reasoning: ["low", "high"], access: ["full", "read-only"] },
    kimi: { model: false, reasoning: [], access: ["full"] },
  },
  why: {},
  ...overrides,
});

describe("parseTask", () => {
  const task = parseTask({
    id: "task-1",
    number: 1001,
    title: "Add a file",
    body: "Add one file.",
    requirements: ["No new dependency"],
    acceptance: ["The file is there"],
    revision: 2,
    state: "needs-decision",
    lane: "needs-decision",
    team: "development",
    priority: "urgent",
    priorityBy: "person",
    tags: ["engine"],
    owner: "Sam",
    origin: "person",
    created: "2026-09-28T09:00:00Z",
    updated: "2026-09-28T10:00:00Z",
    submitted: "2026-09-28T09:01:00Z",
    card: card({ lane: "needs-decision" }),
    actions: ["retry", "retriage"],
    timeline: [
      {
        id: "e4",
        at: "2026-09-28T09:01:00Z",
        source: "event",
        kind: "task.submitted",
        by: "Sam",
        text: "Submitted to team development.",
        icon: "submitted",
        detail: false,
      },
      {
        id: "e9",
        at: "2026-09-28T09:02:00Z",
        source: "event",
        kind: "attempt.started",
        by: "classifier on claude",
        text: "Started triage.",
        icon: "work",
        detail: true,
      },
      {
        id: "m3",
        seq: 3,
        at: "2026-09-28T09:30:00Z",
        source: "message",
        kind: "question",
        by: "lead",
        sender: "team",
        text: "Which folder?",
        state: "open",
        replyTo: null,
        files: [],
      },
      {
        id: "m4",
        seq: 4,
        at: "2026-09-28T09:40:00Z",
        source: "message",
        kind: "answer",
        by: "Sam",
        sender: "person",
        text: "The docs folder.",
        state: "applied",
        replyTo: 3,
        revision: 2,
        files: [
          {
            id: "file-1",
            name: "screenshot.png",
            type: "image/png",
            size: 2048,
            by: "Sam",
            at: "2026-09-28T09:39:00Z",
            message: 4,
            path: "C:/engine/files/task-1/file-1-screenshot.png",
          },
        ],
      },
      {
        id: "m5",
        seq: 5,
        at: "2026-09-28T09:45:00Z",
        source: "message",
        kind: "proposal",
        by: "coordinator",
        sender: "coordinator",
        text: "I read this as a change.",
        state: "open",
        change: { text: "Also add a test." },
      },
    ],
    questions: [{ seq: 3, at: "2026-09-28T09:30:00Z", by: "lead", text: "Which folder?" }],
    proposals: [
      {
        seq: 5,
        at: "2026-09-28T09:45:00Z",
        by: "coordinator",
        text: "I read this as a change.",
        change: { text: "Also add a test." },
      },
    ],
    files: [],
    links: [
      {
        id: "task-9",
        number: 1009,
        title: "Other",
        state: "ready",
        lane: "ready",
        kind: "depends-on",
        direction: "out",
      },
      { kind: "related" },
    ],
    revisions: [{ revision: 1, notes: null, created: "2026-09-28T09:00:00Z", body: "Add." }],
    settings: [
      {
        ...seatSetting(),
        set: { harness: "claude", model: "claude-opus-5-5", reasoning: "" },
        effective: {
          harness: "claude",
          model: "claude-opus-5-5",
          reasoning: null,
          access: "full",
          provider: "anthropic",
        },
      },
    ],
    defaults: 3,
    working: true,
    council: {
      run: "run-1",
      state: "running",
      stage: "qa",
      configuration: "development@4#abc",
      seats: [
        {
          seat: "lead",
          role: "team-lead",
          harness: "claude",
          provider: "anthropic",
          required: true,
          requestedModel: "claude-opus-5-5",
          actualModel: null,
          activity: "queued",
          blockedBy: "global limit",
          attempts: [{}, {}],
        },
      ],
      votes: [{ seat: "qa-third", provider: "deepseek", verdict: "fail", reason: "wrong" }],
      findings: [],
      concurrency: { active: 4, waiting: 1, global: 4 },
    },
    pendingFromPerson: 0,
    kind: "orchestrator",
  });

  it("reads one history of what was said and what happened, in the order given", () => {
    expect(task?.timeline.map((entry) => [entry.id, entry.source, entry.detail])).toEqual([
      ["e4", "event", false],
      ["e9", "event", true],
      ["m3", "message", false],
      ["m4", "message", false],
      ["m5", "message", false],
    ]);
    const answer = task?.timeline[3];
    expect([answer?.sender, answer?.state, answer?.replyTo, answer?.revision]).toEqual([
      "person",
      "applied",
      3,
      2,
    ]);
    expect(answer?.files.map((file) => [file.name, file.size, file.message])).toEqual([
      ["screenshot.png", 2048, 4],
    ]);
    expect(task?.timeline[4]?.change).toBe("Also add a test.");
  });

  it("keeps private seat entries out of public task history on older engines", () => {
    const event = { source: "event", kind: "run.paused", text: "seat words" };
    const task = parseTask({
      id: "t1",
      card: { id: "t1" },
      timeline: [
        { ...event, id: "a", private: true },
        { ...event, id: "b", visibility: "seat" },
        { ...event, id: "c", visibility: "public", text: "Paused" },
        { ...event, id: "d", text: "Resumed" },
      ],
    });
    expect(task?.timeline.map((entry) => entry.id)).toEqual(["c", "d"]);
  });

  it("tells a missing timeline from an empty one, and keeps the timeline an array for both", () => {
    const base = { id: "t1", card: { id: "t1" } };
    const read = (extra: Record<string, unknown>) => parseTask({ ...base, ...extra });
    expect(task?.timelineServed).toBe(true);
    expect([read({})?.timelineServed, read({})?.timeline]).toEqual([false, []]);
    expect([read({ timeline: null })?.timelineServed, read({ timeline: null })?.timeline]).toEqual([
      false,
      [],
    ]);
    expect(read({ timeline: "e4" })?.timelineServed).toBe(false);
    expect([read({ timeline: [] })?.timelineServed, read({ timeline: [] })?.timeline]).toEqual([
      true,
      [],
    ]);
  });

  it("reads what waits for a person", () => {
    expect(task?.questions.map((question) => question.seq)).toEqual([3]);
    expect(task?.proposals[0]?.change).toBe("Also add a test.");
    expect([task?.number, task?.isDraft, task?.priority, task?.working]).toEqual([
      1001,
      false,
      "urgent",
      true,
    ]);
    expect(task?.links).toHaveLength(2);
    expect([task?.links[0]?.kind, task?.links[0]?.direction]).toEqual(["depends-on", "out"]);
  });

  it("keeps a model for each seat and never invents the one a harness used", () => {
    const lead = task?.council?.seats[0];
    expect([lead?.requestedModel, lead?.actualModel, lead?.activity, lead?.blockedBy]).toEqual([
      "claude-opus-5-5",
      null,
      "queued",
      "global limit",
    ]);
    expect(lead?.attempts).toBe(2);
    expect(task?.council?.concurrency).toEqual({ active: 4, waiting: 1, global: 4 });
    expect(task?.settings[0]?.set).toEqual({ harness: "claude", model: "claude-opus-5-5" });
    expect(task?.settings[0]?.effective.harness).toBe("claude");
    expect(task?.defaults).toBe(3);
  });

  it("keeps the thread the engine names on a seat, and none when it is absent, null or blank", () => {
    const seats = parseTask({
      id: "task-3",
      card: card({}),
      council: {
        seats: [
          {
            seat: "builder",
            threadId: "thread-builder",
            seatThread: { environmentId: " remote ", threadId: " thread-builder " },
          },
          { seat: "qa", threadId: null, seatThread: { environmentId: " ", threadId: "qa" } },
          {
            seat: "reviewer",
            threadId: "  ",
            seatThread: { environmentId: "remote", threadId: " " },
          },
          { seat: "lead" },
        ],
      },
    })?.council?.seats;
    expect(seats?.map((seat) => seat.threadId)).toEqual(["thread-builder", null, null, null]);
    expect(seats?.map((seat) => seat.seatThread)).toEqual([
      { environmentId: "remote", threadId: "thread-builder", setBy: "", setAt: "" },
      null,
      null,
      null,
    ]);
  });

  it("keeps a step T3's restart cut short as needing a person until a run of it ends", () => {
    const cut = {
      stage: "build",
      state: "stopped",
      reason: "interrupted: T3 restarted and cut this step short",
      ended: "2026-11-27T10:00:00Z",
    };
    const ended = (stage: string) => ({ stage, state: "done", ended: "2026-11-27T11:00:00Z" });
    const task = parseTask({
      id: "task-5",
      card: card({}),
      council: {
        seats: [
          // Cut, and nothing since.
          { seat: "builder", activity: "stopped", attempts: [cut] },
          // The engine's one re-run, still going, looks running but is still owed.
          {
            seat: "qa",
            activity: "active",
            attempts: [
              { ...cut, stage: "qa" },
              { stage: "qa", state: "running", ended: null },
            ],
          },
          // A run of another stage since does not settle it.
          { seat: "lead", attempts: [cut, ended("review")] },
          // A re-run that ended does.
          { seat: "reviewer", attempts: [cut, ended("build")] },
          // An engine stop is not T3's restart.
          { seat: "checks", attempts: [{ ...cut, reason: "stopped on request" }] },
        ],
      },
    });
    expect(task?.council?.seats.map((seat) => seat.cutByT3)).toEqual([
      "build",
      "qa",
      "build",
      null,
      null,
    ]);
    expect(stepsCutByT3(task)).toEqual([
      { seat: "builder", stage: "build" },
      { seat: "qa", stage: "qa" },
      { seat: "lead", stage: "build" },
    ]);
    // A finished task asks nothing of anyone.
    expect(stepsCutByT3(task && { ...task, lane: "completed" })).toEqual([]);
    expect(stepsCutByT3(task && { ...task, state: "closed" })).toEqual([]);
  });

  it("keeps hand-off, receipt, and model facts from the engine", () => {
    const task = parseTask({
      id: "task-a0b1c2",
      acceptance: ["First check", "Second check", "Third check"],
      card: { qaReceipts: { count: 2, pass: 1, fail: 1, blocked: 0 } },
      council: {
        seats: [
          {
            seat: "qa",
            harness: "claude",
            threadId: "seat-thread",
            seatThread: { environmentId: "remote", threadId: "seat-thread" },
            currentModel: { model: "gpt-6.2-sol", harness: "codex", source: "attested" },
          },
        ],
      },
      handoffs: [
        { stage: "review", seat: "reviewer", state: "fallen-back", reason: "seat-failed" },
        { stage: "review", seat: "reviewer", state: "handed" },
        { stage: "build", seat: "builder", state: "delivered" },
        { stage: "qa", seat: "qa", state: "unexpected" },
      ],
      qaReceipts: [
        {
          seat: "qa",
          acceptance: { index: 0, hash: "abc" },
          verdict: "pass",
          modelSource: "attested",
          model: "gpt-6.2-sol",
          independenceChecked: true,
        },
        {
          seat: "qa",
          acceptance: { index: 1 },
          verdict: "fail",
          modelSource: "picked",
          independenceChecked: false,
          evidence: ["report.log", "https://example.com/evidence", {}],
        },
        { seat: "qa", acceptance: { index: 0, hash: "old" }, verdict: "fail" },
        { seat: "qa", acceptance: { index: -1 }, verdict: "fail" },
        { seat: "qa", acceptance: {}, verdict: "blocked" },
      ],
    });

    expect(task?.council?.seats[0]).toMatchObject({
      threadId: "seat-thread",
      seatThread: { environmentId: "remote", threadId: "seat-thread" },
      attestedModel: { harness: "codex", model: "gpt-6.2-sol" },
    });
    expect(task?.handoffs).toEqual([
      { stage: "review", seat: "reviewer", state: "fallen-back", reason: "seat-failed" },
      { stage: "build", seat: "builder", state: "delivered", reason: null },
    ]);
    expect(task?.qaReceipts).toEqual([
      {
        seat: "qa",
        acceptance: { index: 0, hash: "abc" },
        verdict: "pass",
        model: "gpt-6.2-sol",
        modelSource: "attested",
        independenceChecked: true,
        evidence: [],
      },
      {
        seat: "qa",
        acceptance: { index: 1, hash: null },
        verdict: "fail",
        model: null,
        modelSource: "picked",
        independenceChecked: false,
        evidence: ["report.log", "https://example.com/evidence"],
      },
    ]);
    expect(task?.card.qaReceipts).toEqual({ count: 2, pass: 1, fail: 1, blocked: 0 });
  });

  it("distinguishes an older engine from a checklist with no receipts yet", () => {
    const task = { id: "task-a0b1c2", card: {}, acceptance: ["First check"] };
    expect(parseTask(task)).toMatchObject({
      acceptance: ["First check"],
      handoffs: [],
      qaReceipts: null,
      card: { qaReceipts: null },
    });
    expect(parseTask({ ...task, qaReceipts: [] })?.qaReceipts).toEqual([]);
  });

  it("names the one mirrored environment only on an engine that is not source-scoped", () => {
    const conversation = { count: 2, latest: [{ seq: 7, setBy: "env-b" }] };
    const mirrored = (value: unknown) =>
      parseTask({ id: "task-4", card: card({}), conversation: value })
        ?.conversationMirrorEnvironment;
    const scoped = { ...conversation, sourceScoped: true, sourceFloors: { "env-b": 7 } };
    expect(mirrored(conversation)).toBe("env-b");
    expect(mirrored(scoped)).toBeNull();
  });

  it("knows a draft, and is null for what is not a task", () => {
    expect(
      parseTask({ id: "task-2", state: "draft", card: card({ lane: "draft" }) })?.isDraft,
    ).toBe(true);
    expect(parseTask({ id: "task-2" })).toBeNull();
    expect(parseTask({ error: "no task" })).toBeNull();
  });
});

describe("seat settings", () => {
  const lead = parseSeatSettings(seatSetting());
  const support = parseSeatSettings(
    seatSetting({
      seat: "support",
      title: "Maintainer",
      harness: "kimi",
      defined: { harness: "kimi", model: null, reasoning: null, access: "full" },
      now: { harness: "kimi", model: null, reasoning: null, access: "full" },
      may: { harness: ["claude", "codex", "kimi"], model: false, reasoning: [], access: ["full"] },
    }),
  );

  it("sends only what differs from the team default", () => {
    expect(
      seatSettingsToSend([lead, support], {
        lead: { model: "gpt-6-astra", reasoning: "high", access: " full " },
        support: { model: "" },
        nobody: { reasoning: "high" },
      }),
    ).toEqual({ lead: { reasoning: "high" } });
    expect(seatSettingsToSend([lead, support], {})).toEqual({});
    // The harness a seat already runs on is no change.
    expect(seatSettingsToSend([lead], { lead: { harness: "codex", model: "gpt-6-sol" } })).toEqual({
      lead: { model: "gpt-6-sol" },
    });
  });

  it("sends a seat that was moved with its model, even one named like the default", () => {
    expect(
      seatSettingsToSend([lead], { lead: { harness: "claude", model: "gpt-6-astra" } }),
    ).toEqual({ lead: { harness: "claude", model: "gpt-6-astra" } });
  });

  it("lays defaults over the definition and a task over the defaults", () => {
    const saved = parseSeatSettings(
      seatSetting({
        now: { harness: "codex", model: "gpt-6-sol", reasoning: "high", access: "full" },
        saved: { model: "gpt-6-sol", reasoning: "high" },
      }),
    );
    expect(saved.saved).toEqual({ model: "gpt-6-sol", reasoning: "high" });
    // For a task, what is already the team default is not sent again.
    expect(seatSettingsToSend([saved], { lead: { model: "gpt-6-sol" } })).toEqual({});
    // For the defaults themselves, it is what differs from the definition that is saved.
    expect(seatSettingsToSend([saved], { lead: { model: "gpt-6-sol" } }, "defined")).toEqual({
      lead: { model: "gpt-6-sol" },
    });
    expect(seatSettingsToSend([saved], { lead: { model: "gpt-6-astra" } }, "defined")).toEqual({});
  });

  it("offers what the harness a seat is moved to takes", () => {
    expect(seatOfferFor(lead, {}).reasoning).toEqual(["low", "high"]);
    expect(seatOfferFor(lead, { harness: "claude" })).toEqual({
      model: true,
      reasoning: ["low", "high", "max"],
      access: ["full", "workspace"],
    });
    expect(seatOfferFor(lead, { harness: "kimi" }).model).toBe(false);
    expect(seatOfferFor(lead, { harness: "abacus" })).toEqual({
      model: false,
      reasoning: [],
      access: [],
    });
  });

  it("keeps of a seat's choices only what the harness it moves to takes too", () => {
    const chosen = { reasoning: "high", access: "read-only" };
    expect(moveSeat(lead, chosen, { harness: "claude", model: "claude-opus-5-5" })).toEqual({
      harness: "claude",
      model: "claude-opus-5-5",
      reasoning: "high",
    });
    // A harness that keeps its own model is not given one.
    expect(moveSeat(lead, chosen, { harness: "kimi", model: "k3" })).toEqual({ harness: "kimi" });
  });
});

describe("teamTaskBlock", () => {
  it("lets a task be given only to a team that has a flow and can work", () => {
    const [development, rnd] = parseTeams([
      { team: "development", available: true, takesTasks: true },
      {
        team: "rnd",
        available: true,
        takesTasks: false,
        whyNoTasks: "team rnd works in sessions a person opens.",
      },
    ]);
    expect(teamTaskBlock(development!)).toBeNull();
    expect(teamTaskBlock(rnd!)).toBe("team rnd works in sessions a person opens.");
    expect(
      teamTaskBlock({ ...development!, available: false, why: "codex is not installed" }),
    ).toBe("codex is not installed");
    // An engine from before teams were told apart says nothing, and is taken at its word.
    expect(parseTeams([{ team: "development", available: true }])[0]?.takesTasks).toBe(true);
  });
});

describe("parseTeamDefaults", () => {
  it("reads the defaults, the shares of the builds, and every saving", () => {
    const read = parseTeamDefaults({
      team: "development",
      purpose: "Build.",
      configuration: "development@4#abc",
      available: true,
      seats: [seat({ title: "Senior developer 1", stages: ["plan", "build"], inGate: false })],
      settings: [seatSetting()],
      gates: { qa: { seats: ["qa-attack", "qa-third"], minimumPassingProviders: 2 } },
      defaults: { revision: 2, by: "Sam", at: "2026-09-28T10:00:00Z", problems: [] },
      workload: {
        build: { developer: 1, "developer-2": 1 },
        defined: { developer: 3, "developer-2": 1 },
      },
      history: [
        {
          revision: 2,
          by: "Sam",
          at: "2026-09-28T10:00:00Z",
          note: "Opus this week",
          seats: { developer: { model: "claude-opus-5-5", reasoning: "" } },
          workload: { build: { developer: 1, "developer-2": 1 } },
        },
      ],
      note: "The defaults apply to runs admitted from now on.",
    });
    expect(read?.team.defaults.revision).toBe(2);
    expect(read?.team.workload).toEqual({
      build: { developer: 1, "developer-2": 1 },
      defined: { developer: 3, "developer-2": 1 },
    });
    expect(read?.team.qaGate).toEqual({ seats: ["qa-attack", "qa-third"], minimum: 2 });
    expect(read?.team.seats[0]?.stages).toEqual(["plan", "build"]);
    expect(read?.history[0]?.seats).toEqual({ developer: { model: "claude-opus-5-5" } });
    expect(read?.history[0]?.workload).toEqual({ developer: 1, "developer-2": 1 });
    expect(parseTeamDefaults({ error: "no team" })).toBeNull();
  });
});

describe("deliveryFailureProblems", () => {
  it("lists what the engine said is wrong, one entry for each", () => {
    expect(
      deliveryFailureProblems({
        _tag: "DeliveryError",
        reason: "refused",
        detail: "the seat settings cannot be used",
        body: { error: "x", problems: ["lead: needs a model", 4] },
      }),
    ).toEqual(["lead: needs a model"]);
    expect(deliveryFailureProblems(new Error("down"))).toEqual([]);
  });
});

describe("parseTeamProfile", () => {
  it("reads the layers in order, and keeps a layer that has no text", () => {
    const profile = parseTeamProfile({
      team: "development",
      configuration: "development@3#abc",
      role: "qa-attack",
      harness: "claude",
      heldByASeat: false,
      layers: [
        { name: "company", source: "AGENTS.md", text: null },
        { name: "team", source: "teams/development/TEAM.md", text: "Team rules." },
      ],
      tools: [{ server: "delivery", offers: ["task_get"], runsAs: "a program", route: "MCP" }],
      specialists: [{ name: "backend", text: "You know the backend." }],
      gates: { qa: { seats: ["a", "b", "c"], minimumPassingProviders: 2 } },
    });
    expect(profile?.layers.map((layer) => [layer.name, layer.text])).toEqual([
      ["company", null],
      ["team", "Team rules."],
    ]);
    expect(profile?.qaGate).toEqual({ seats: ["a", "b", "c"], minimum: 2 });
    expect(parseTeamProfile({ error: "no team" })).toBeNull();
  });
});

describe("deliveryFailureText", () => {
  it("says when the engine is not reachable, and passes on the engine's own reason", () => {
    expect(
      deliveryFailureText({ _tag: "DeliveryError", reason: "unreachable", detail: "No answer." }),
    ).toBe("Delivery engine not reachable. No answer.");
    expect(
      deliveryFailureText({
        _tag: "DeliveryError",
        reason: "refused",
        detail: "this cannot be approved: the evidence changed",
      }),
    ).toBe("this cannot be approved: the evidence changed");
    expect(deliveryFailureText({ _tag: "DeliveryError", reason: "disabled", detail: "x" })).toBe(
      "Delivery is turned off in settings.",
    );
  });
});

describe("isStaleReading", () => {
  it("marks a reading stale after twenty seconds, and an unreadable time as stale", () => {
    const at = Date.parse("2026-09-28T10:00:00.000Z");
    expect(isStaleReading("2026-09-28T10:00:00.000Z", at + 5_000)).toBe(false);
    expect(isStaleReading("2026-09-28T10:00:00.000Z", at + 21_000)).toBe(true);
    expect(isStaleReading(null, at)).toBe(true);
    expect(isStaleReading("soon", at)).toBe(true);
  });
});

describe("decideTeamForSend", () => {
  const base = {
    enabled: true,
    isServerThread: false,
    bound: false,
    held: null,
    stateError: null,
    // The person chose development for this thread.
    draft: { team: "development", role: null },
    draftIsExplicit: true,
    teams,
    teamsError: null,
    driver: "claudeAgent",
  };
  /** The send's own input: what is stored for the thread, held against the teams. */
  const sendOf = (
    stored: { team: string | null; role: string | null },
    explicit: boolean,
    status: "pending" | "failed" | "loaded" = "loaded",
  ) => ({
    ...base,
    teams: status === "loaded" ? teams : [],
    teamsError: status === "failed" ? "No answer." : null,
    teamsPending: status === "pending",
    draft: resolveDraftTeam({
      draft: stored,
      explicit,
      teams: status === "loaded" ? teams : [],
      status,
    }),
    draftIsExplicit: explicit,
  });

  it("starts an ordinary thread when no team was chosen or remembered", () => {
    expect(decideTeamForSend(sendOf({ team: null, role: null }, false))).toEqual({
      action: "none",
    });
    expect(decideTeamForSend(sendOf({ team: null, role: null }, true))).toEqual({
      action: "none",
    });
    // Whatever the teams' reading has come to: No team needs no team.
    expect(decideTeamForSend(sendOf({ team: null, role: null }, false, "pending"))).toEqual({
      action: "none",
    });
    expect(decideTeamForSend(sendOf({ team: null, role: null }, false, "failed"))).toEqual({
      action: "none",
    });
  });

  it("starts an ordinary thread when the remembered team is gone, and binds to one that is there", () => {
    expect(decideTeamForSend(sendOf({ team: "sales", role: null }, false))).toEqual({
      action: "none",
    });
    expect(decideTeamForSend(sendOf({ team: "development", role: null }, false))).toEqual({
      action: "bind",
      team: "development",
      role: "lead-developer",
    });
    // A team the person chose for the thread, and that is gone, stops the send.
    expect(decideTeamForSend(sendOf({ team: "sales", role: null }, true))).toEqual({
      action: "blocked",
      why: "This team is not set up. Choose another team, or No team.",
    });
  });

  it("stops the send, with a reason, while a remembered team cannot be held against the teams", () => {
    const pending = decideTeamForSend(
      sendOf({ team: "development", role: null }, false, "pending"),
    );
    expect(pending).toMatchObject({ action: "blocked" });
    expect(pending).toHaveProperty("why", expect.stringContaining("still loading"));
    const failed = decideTeamForSend(sendOf({ team: "development", role: null }, false, "failed"));
    expect(failed).toHaveProperty("why", expect.stringContaining("not reachable"));
  });

  it("stops the send, with a reason, when the harness has no seat in the remembered team", () => {
    const noSeat = decideTeamForSend({
      ...sendOf({ team: "development", role: null }, false),
      driver: "cursor",
    });
    expect(noSeat).toEqual({
      action: "blocked",
      why: "Teams are not set up for this harness. Choose another harness, or No team.",
    });
    const noRole = decideTeamForSend({
      ...sendOf({ team: "rnd", role: null }, false),
      driver: "claudeAgent",
    });
    expect(noRole).toEqual({
      action: "blocked",
      why: "Choose a role in team rnd: challenger, scout.",
    });
  });

  it("retries a held team before a remembered one, and before a remembered No team", () => {
    const held = { team: "rnd", role: "scout" };
    expect(
      decideTeamForSend({
        ...sendOf({ team: "development", role: null }, false),
        held,
        driver: "kimi",
      }),
    ).toEqual({ action: "bind", team: "rnd", role: "scout" });
    expect(
      decideTeamForSend({ ...sendOf({ team: null, role: null }, false), held, driver: "kimi" }),
    ).toEqual({ action: "bind", team: "rnd", role: "scout" });
    // The person chose again, in the picker or with the footer's way out.
    expect(
      decideTeamForSend({ ...sendOf({ team: null, role: null }, true), held, driver: "kimi" }),
    ).toEqual({ action: "release" });
    expect(
      decideTeamForSend({ ...sendOf({ team: "development", role: null }, true), held }),
    ).toEqual({ action: "bind", team: "development", role: "lead-developer" });
  });

  it("never sets up a team for a board task's thread, whatever was held or chosen there", () => {
    const held = { team: "rnd", role: "scout" };
    for (const explicit of [false, true])
      expect(
        decideTeamForSend({
          ...sendOf({ team: "development", role: null }, explicit),
          isServerThread: true,
          boardOwned: true,
          held,
          driver: "kimi",
        }),
      ).toEqual({ action: "none" });
  });

  it("binds a new thread to its team before the first turn", () => {
    expect(decideTeamForSend(base)).toEqual({
      action: "bind",
      team: "development",
      role: "lead-developer",
    });
    expect(decideTeamForSend({ ...base, draft: { team: null, role: null } })).toEqual({
      action: "none",
    });
    expect(decideTeamForSend({ ...base, enabled: false })).toEqual({ action: "none" });
  });

  it("leaves a bound thread and an old thread without a team alone", () => {
    expect(decideTeamForSend({ ...base, isServerThread: true, bound: true })).toEqual({
      action: "none",
    });
    expect(decideTeamForSend({ ...base, isServerThread: true })).toEqual({ action: "none" });
  });

  it("sets the team up again when the first send failed, draft or not", () => {
    const held = { team: "rnd", role: "scout" };
    // The thread was never created: still a draft, and the choice is still there.
    expect(decideTeamForSend({ ...base, draftIsExplicit: false, held, driver: "kimi" })).toEqual({
      action: "bind",
      team: "rnd",
      role: "scout",
    });
    // The thread was created and its turn failed: a server thread, held on the server.
    // The draft's choice is gone by then, and the held one is used.
    expect(
      decideTeamForSend({
        ...base,
        isServerThread: true,
        held,
        draft: { team: "development", role: null },
        draftIsExplicit: false,
        driver: "kimi",
      }),
    ).toEqual({ action: "bind", team: "rnd", role: "scout" });
  });

  it("starts a held thread without a team only when the person chose that", () => {
    const held = { team: "rnd", role: null };
    expect(
      decideTeamForSend({
        ...base,
        held,
        draft: { team: null, role: null },
        draftIsExplicit: true,
      }),
    ).toEqual({ action: "release" });
    // A draft store that merely has no entry is not a choice of "No team".
    expect(
      decideTeamForSend({
        ...base,
        held,
        draft: { team: null, role: null },
        draftIsExplicit: false,
        driver: "kimi",
      }).action,
    ).toBe("blocked");
    expect(
      decideTeamForSend({
        ...base,
        held: { team: "rnd", role: "scout" },
        draft: { team: null, role: null },
        draftIsExplicit: false,
        driver: "kimi",
      }),
    ).toEqual({ action: "bind", team: "rnd", role: "scout" });
  });

  it("stops the send when the team cannot be set up, and never falls back to no team", () => {
    expect(decideTeamForSend({ ...base, teamsError: "No answer." })).toMatchObject({
      action: "blocked",
    });
    expect(decideTeamForSend({ ...base, stateError: "The record is damaged." })).toMatchObject({
      action: "blocked",
    });
    expect(
      decideTeamForSend({ ...base, isServerThread: true, stateError: "The record is damaged." })
        .action,
    ).toBe("blocked");
    expect(decideTeamForSend({ ...base, driver: "cursor" }).action).toBe("blocked");
    expect(
      decideTeamForSend({ ...base, draft: { team: "rnd", role: null }, driver: "kimi" }),
    ).toEqual({ action: "blocked", why: "Choose a role in team rnd: challenger, scout." });
  });
});

describe("seat layers and fallbacks", () => {
  it("names the layers a seat's default comes from, other than its definition", () => {
    const item = parseSeatSettings(
      seatSetting({
        source: { harness: "team definition", model: "board Pilot", access: "team defaults" },
      }),
    );
    expect(seatSources(item)).toEqual(["board Pilot", "team defaults"]);
    expect(seatSources(parseSeatSettings(seatSetting()))).toEqual([]);
  });

  it("tells fallbacks a layer names apart from none named", () => {
    const named = parseSeatSettings(
      seatSetting({
        saved: {
          model: "gpt-6-sol",
          fallbacks: [{ harness: "kimi" }, { harness: "claude", model: "claude-opus-5-5" }],
        },
        board: {},
        fallbacks: [{ harness: "kimi" }],
        fallbacksAllowed: true,
      }),
    );
    expect(named.saved).toEqual({ model: "gpt-6-sol" });
    expect(named.savedFallbacks).toEqual([
      { harness: "kimi", model: null },
      { harness: "claude", model: "claude-opus-5-5" },
    ]);
    expect(named.boardFallbacks).toBeNull();
    expect(named.fallbacksAllowed).toBe(true);
  });

  it("sends fallbacks for the seats that name some or none, with a model only where one is given", () => {
    expect(
      withFallbacks(
        { lead: { model: "gpt-6-sol" } },
        {
          lead: [{ harness: "kimi", model: null }],
          reviewer: null,
          tester: [],
        },
      ),
    ).toEqual({
      lead: { model: "gpt-6-sol", fallbacks: [{ harness: "kimi" }] },
      tester: { fallbacks: [] },
    });
  });

  it("reads a board's seats as the engine lists them and as it answers a saving", () => {
    const listed = [
      { team: "development", seats: [seatSetting({ board: { model: "gpt-6-sol" } })] },
    ];
    expect(parseBoardSeats(listed)[0]?.settings[0]?.board).toEqual({ model: "gpt-6-sol" });
    expect(parseBoardSeats({ teams: listed, note: "Saved." })).toHaveLength(1);
  });

  it("reads the track record and drops counts that are not numbers", () => {
    const [row] = parseTrackRecord({
      since: null,
      rows: [
        {
          team: "triage",
          stage: "triage",
          harness: "kimi",
          model: null,
          attempts: 4,
          answered: 3,
          answeredShare: 75,
          medianSeconds: 41,
          notAnswered: { "rate-limit": 1, odd: "x" },
          decisions: { build: 2, decide: 1 },
          verdicts: {},
          steppedIn: 1,
        },
      ],
    });
    expect(row).toMatchObject({
      harness: "kimi",
      model: null,
      answered: 3,
      answeredShare: 75,
      notAnswered: { "rate-limit": 1 },
      decisions: { build: 2, decide: 1 },
      steppedIn: 1,
    });
    expect(parseTrackRecord(null)).toEqual([]);
  });
});

describe("seats at work and seats held", () => {
  const worker = (seat: string, waiting: string | null = null) => ({
    seat,
    harness: null,
    role: null,
    stage: "qa",
    specialist: null,
    since: null,
    waiting,
    waitingWhy: null,
  });
  it("says working while any seat works, and waiting, for what, while every seat is held", () => {
    expect(
      nowLine({
        workers: [worker("qa-attack"), worker("qa-validate", "memory headroom")],
        stage: "qa",
      }),
    ).toBe("Working: qa");
    expect(nowLine({ workers: [worker("qa-validate", "memory headroom")], stage: "qa" })).toBe(
      "Waits for memory: qa",
    );
    expect(
      nowLine({
        workers: [worker("a", "memory headroom"), worker("b", "a free slot")],
        stage: "qa",
      }),
    ).toBe("Waiting: qa");
    expect(nowLine({ workers: [], stage: "qa" })).toBeNull();
  });
  it("names every seat once, each held one with its own reason", () => {
    expect(
      crewLine({
        workers: [
          worker("qa-attack"),
          worker("qa-validate", "memory headroom"),
          worker("qa-third", "a free slot"),
        ],
      }),
    ).toBe("qa-attack working; qa-validate waits for memory; qa-third waits for a free slot");
  });
  it("reads a board's seats revision, and the defined chain falls back for an older engine", () => {
    expect(parseBoardSeats([{ team: "development", revision: 3, seats: [] }])[0]?.revision).toBe(3);
    const older = parseSeatSettings(
      seatSetting({ fallbackChain: [{ harness: "claude", model: "claude-opus-5-5" }] }),
    );
    expect(older.definedFallbackChain).toEqual([{ harness: "claude", model: "claude-opus-5-5" }]);
  });
});

describe("draftAgainstRead", () => {
  it("lets an older reading pass, and takes a reading only over the form's own saved answer", () => {
    expect(draftAgainstRead({ base: null, readRevision: 4, asSaved: false })).toBe("none");
    expect(draftAgainstRead({ base: 3, readRevision: 2, asSaved: true })).toBe("keep");
    expect(draftAgainstRead({ base: 3, readRevision: 3, asSaved: true })).toBe("take-read");
    expect(draftAgainstRead({ base: 3, readRevision: 4, asSaved: true })).toBe("take-read");
  });
  it("keeps a change with the revision it was made against, through every reading after", () => {
    // Saved as revision 3 while the person went on changing: the reading of 3 keeps the change...
    expect(draftAgainstRead({ base: 3, readRevision: 3, asSaved: false })).toBe("keep");
    // ...and when another window saves 4, the change is behind: saving it would be refused.
    expect(draftAgainstRead({ base: 3, readRevision: 4, asSaved: false })).toBe("behind");
    // A change begun on a reading, with no save of the form's own, is behind a newer one too.
    expect(draftAgainstRead({ base: 7, readRevision: 8, asSaved: false })).toBe("behind");
  });
  it("says no stage when none is known", () => {
    const worker = {
      seat: "a",
      harness: null,
      role: null,
      stage: "",
      specialist: null,
      since: null,
      waiting: "memory headroom",
      waitingWhy: null,
    };
    expect(nowLine({ workers: [worker], stage: null })).toBe("Waits for memory");
  });
});

describe("parseBriefing", () => {
  it("reads a brief, and none when there is no headline", () => {
    const brief = parseBriefing({
      headline:
        "The reviewer turned the build down 3 times, so the engine stopped and waits for your call.",
      what: "Keep the base branch fresh. Fetch it before a run.",
      happened: [
        "Built by developer (Kimi); checks: 3 of 3 passed.",
        "Round 1, lead (Claude) asked for changes: never force.",
      ],
      why: "The engine allows 3 build rounds, and none was approved.",
      options: [
        {
          action: "retry",
          label: "Try again",
          does: "The stopped step runs again as it is.",
          recommended: true,
        },
        { action: "close", label: "Close", does: "Nothing more is done." },
      ],
      reply: "Or write to the team.",
      where: "board Engine self-fix",
      since: "2026-10-02T02:40:56.193Z",
    });
    expect(brief?.options.map((option) => [option.action, option.recommended])).toEqual([
      ["retry", true],
      ["close", false],
    ]);
    expect(brief?.happened).toHaveLength(2);
    expect(parseBriefing({ what: "no headline" })).toBeNull();
    expect(parseBriefing(null)).toBeNull();
  });
});

describe("repeatKeys", () => {
  it("gives every value its own key, even one that looks like a repeat of another", () => {
    const keys = repeatKeys(["x", "x", "x#2", "2:x", ""]);
    expect(new Set(keys).size).toBe(5);
    expect(keys).toEqual(["1:x", "2:x", "1:x#2", "1:2:x", "1:"]);
  });
});

describe("deliveryRequestBody", () => {
  // What the request becomes on the wire, or the error that stops it being sent.
  const send = Schema.encodeUnknownSync(Schema.toCodecJson(DeliveryActInput));

  it("lets an engine request with an option nobody chose be sent", () => {
    const body = { key: "secret phrase", commit: "e9408df", channel: undefined };
    expect(() => send({ path: "/api/engine/update", body })).toThrow(/Expected JSON value/);
    expect(send({ path: "/api/engine/update", body: deliveryRequestBody(body) })).toEqual({
      path: "/api/engine/update",
      body: { key: "secret phrase", commit: "e9408df" },
    });
  });

  it("keeps every value that was given, nested ones and empty ones included", () => {
    const body = { note: "", count: 0, held: false, by: null, parts: [{ id: 1, skip: undefined }] };
    expect(deliveryRequestBody(body)).toEqual({
      note: "",
      count: 0,
      held: false,
      by: null,
      parts: [{ id: 1 }],
    });
    expect(deliveryRequestBody(undefined)).toBeUndefined();
  });
});

describe("deliveryEnvironmentChoice", () => {
  it("waits for Connections before falling back from a remembered environment", () => {
    const selection = {
      fromConversation: null,
      chosen: "windows",
      primary: "mac",
    };
    expect(deliveryEnvironmentChoice({ ...selection, connected: [], isReady: false })).toBeNull();
    expect(
      deliveryEnvironmentChoice({ ...selection, connected: ["mac", "windows"], isReady: true }),
    ).toBe("windows");
  });
  const connected = ["mac", "windows"] as const;
  it("takes the conversation's environment for a task made from it, even when the window's own is another", () => {
    expect(
      deliveryEnvironmentChoice({
        fromConversation: "windows/thread-1",
        chosen: null,
        connected,
        primary: "mac",
      }),
    ).toBe("windows");
  });
  it("keeps the person's choice and uses the window's environment when the choice was removed", () => {
    expect(
      deliveryEnvironmentChoice({
        fromConversation: null,
        chosen: "windows",
        connected,
        primary: "mac",
      }),
    ).toBe("windows");
    expect(
      deliveryEnvironmentChoice({
        fromConversation: null,
        chosen: "windows",
        connected,
        primary: "mac",
      }),
    ).toBe("windows");
    expect(
      deliveryEnvironmentChoice({
        fromConversation: null,
        chosen: "gone",
        connected,
        primary: "mac",
      }),
    ).toBe("mac");
  });
  it("keeps a conversation pinned to its own environment", () => {
    expect(
      deliveryEnvironmentChoice({
        fromConversation: "windows/t",
        chosen: null,
        connected,
        primary: "mac",
      }),
    ).toBe("windows");
  });
  it("pins task URLs to their named environment instead of the remembered selection", () => {
    expect(
      deliveryEnvironmentChoice({
        fromConversation: null,
        requested: "windows",
        chosen: "mac",
        connected,
        primary: "mac",
      }),
    ).toBe("windows");
  });
  it("does not open local tasks when the environment of a URL or conversation is missing", () => {
    expect(
      deliveryEnvironmentChoice({
        fromConversation: null,
        requested: "removed",
        chosen: "mac",
        connected,
        primary: "mac",
      }),
    ).toBeNull();
    expect(
      deliveryEnvironmentChoice({
        fromConversation: "removed/thread",
        chosen: "mac",
        connected,
        primary: "mac",
      }),
    ).toBeNull();
  });
  it("uses the conversation's environment when creating its task", () => {
    expect(
      deliveryEnvironmentChoice({
        fromConversation: "windows/thread",
        requested: "mac",
        chosen: "mac",
        connected,
        primary: "mac",
      }),
    ).toBe("windows");
  });
});

describe("the run panel's readings", () => {
  it("reads what a seat at work last did, and nothing that is not tool, said or log", () => {
    expect(
      parseSeatLive({
        started: "2026-10-04T09:00:00Z",
        updated: "2026-10-04T09:01:00Z",
        items: [
          { kind: "tool", text: "Read: src/calc.mjs" },
          { kind: "said", text: "Reading the calculator." },
          { kind: "other", text: "x" },
        ],
      }),
    ).toEqual({
      started: "2026-10-04T09:00:00Z",
      updated: "2026-10-04T09:01:00Z",
      items: [
        { kind: "tool", text: "Read: src/calc.mjs" },
        { kind: "said", text: "Reading the calculator." },
      ],
    });
    expect(parseSeatLive(null)).toBeNull();
  });
  it("keeps only the last few short lines of a large reading", () => {
    const live = parseSeatLive({
      items: Array.from({ length: 500 }, (_, index) => ({
        kind: "log",
        text: `${index} ${"x".repeat(1000)}`,
      })),
    });
    expect(live?.items).toHaveLength(8);
    expect(live?.items[0]?.text.startsWith("492 ")).toBe(true);
    expect(live?.items.every((item) => item.text.length <= 300)).toBe(true);
  });
  it("says a wait for a slot plainly", () => {
    expect(waitingWords("global limit")).toBe("waits for a free slot");
    expect(waitingWords("memory headroom")).toBe("waits for memory");
  });
});

describe("repository delivery metadata", () => {
  it("reads delivery and resolved fetch metadata defensively", () => {
    const entries = parseRepositories([
      {
        id: "a",
        delivery: { remote: "/bare/repo", mode: "publish" },
        fetch: { remote: "delivery-123" },
      },
      { id: "b" },
      { id: "c", delivery: 42, fetch: { remote: 42 } },
      { id: "d", delivery: { remote: 42, mode: false }, fetch: null },
    ]);
    expect(entries.map((e) => [e.delivery, e.fetch])).toEqual([
      [{ remote: "/bare/repo", mode: "publish" }, { remote: "delivery-123" }],
      [null, null],
      [null, { remote: null }],
      [{ remote: null, mode: null }, null],
    ]);
  });
});

it("reads full auto history attribution without inventing it from grantedBy", () => {
  const task = parseTask({
    id: "auto-task",
    card: card({}),
    timeline: [
      { by: "full auto", fullAuto: { by: "Sam", since: "2026-10-19T10:00:00Z" } },
      { by: "full auto", grantedBy: "Not attribution" },
      { by: "Sam", fullAuto: { by: 42, since: null } },
    ],
  });
  expect(task?.timeline.map((entry) => entry.fullAuto)).toEqual([
    { by: "Sam", since: "2026-10-19T10:00:00Z" },
    null,
    null,
  ]);
});

it("attributes the engine actor string and prefers structured full auto data", () => {
  const by = "full auto, turned on by Alex at 2026-10-19T10:00:00Z";
  expect(fullAutoAttribution({ by, fullAuto: null })).toEqual({
    by: "Alex",
    since: "2026-10-19T10:00:00Z",
  });
  const fullAuto = { by: "Sam", since: "2026-10-19T11:00:00Z" };
  expect(fullAutoAttribution({ by, fullAuto })).toEqual(fullAuto);
  expect(
    fullAutoAttribution({ by: "full auto, turned on by Alex at oops", fullAuto: null }),
  ).toEqual({ by: "Alex", since: null });
  expect(fullAutoAttribution({ by: "full auto", fullAuto: null })).toEqual({
    by: null,
    since: null,
  });
  expect(fullAutoAttribution({ by: "Sam", fullAuto: null })).toBeNull();
});

describe("readsRefreshedBy", () => {
  it("invalidates shared delivery evidence after deployment mode, discovery and retry writes", () => {
    for (const path of [
      "/api/deployments/projects",
      "/api/deployments/projects/release/discover",
      "/api/deployments/candidates/candidate/retry",
    ])
      expect(readsRefreshedBy(path)).toEqual(["/api/deployments", "/api/delivery"]);
  });
  it("names the boards catalogue for a board made, edited or removed", () => {
    expect(readsRefreshedBy("/api/boards")).toEqual(["/api/boards"]);
    expect(readsRefreshedBy("/api/boards/dev-1/edit")).toEqual(["/api/boards"]);
    expect(readsRefreshedBy("/api/boards/dev-1/remove")).toEqual(["/api/boards"]);
  });

  it("names the repositories catalogue for a repository added or changed", () => {
    expect(readsRefreshedBy("/api/repositories")).toEqual(["/api/repositories"]);
    expect(readsRefreshedBy("/api/repositories/t3/delivery")).toEqual(["/api/repositories"]);
  });

  it("names the views catalogue for a view, and nothing for other writes", () => {
    expect(readsRefreshedBy("/api/views/v1/edit")).toEqual(["/api/views"]);
    expect(readsRefreshedBy("/api/tasks/t1/board")).toEqual([]);
    expect(readsRefreshedBy("/api/tasks")).toEqual([]);
    expect(readsRefreshedBy("/api/boardsx")).toEqual([]);
  });
});

describe("environmentForBranch", () => {
  it("keeps a plain branch name as the environment", () => {
    expect(environmentForBranch("qa")).toBe("qa");
    expect(environmentForBranch("develop")).toBe("develop");
    expect(environmentForBranch("release-2.4")).toBe("release-2.4");
  });

  it("writes a branch the engine would refuse as a name it accepts", () => {
    expect(environmentForBranch("feature/QA Fix")).toBe("feature-qa-fix");
    expect(environmentForBranch("  /Hotfix//")).toBe("hotfix");
    expect(environmentForBranch("x".repeat(60))).toHaveLength(40);
  });

  it("falls back to production for an empty branch", () => {
    expect(environmentForBranch("")).toBe("production");
    expect(environmentForBranch("///")).toBe("production");
  });
});
