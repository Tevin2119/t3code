import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type DeliveryOrchestrationConfig } from "@t3tools/contracts/delivery";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { parseTask } from "@t3tools/client-runtime/delivery/delivery";
import { BoardTaskContext, type BoardTask } from "./BoardTaskContext";
import { OrchestratorLineup } from "./OrchestratorLineup";
import { modelFamily } from "./OrchestratorSeatGlyphs";

const testState = vi.hoisted(() => ({
  threadState: { data: null } as { data: unknown },
  /** The teams the engine serves; null serves `TEAMS`. */
  teams: null as unknown,
  // Like the server: a saved lineup is what the next render reads.
  setLineup: vi.fn(async (input: { input: { orchestration: unknown } }) => {
    testState.threadState.data = {
      ...(testState.threadState.data as object),
      lineup: input.input.orchestration,
    };
    return { _tag: "Success" };
  }),
}));

vi.mock("../../state/delivery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/delivery")>()),
  useDeliveryEnabled: () => true,
  useDeliveryRead: (_environmentId: string | null, path: string) => ({
    body: path === "/api/teams" ? (testState.teams ?? TEAMS) : null,
    readAt: null,
    isPending: false,
    error: null,
    refresh: () => {},
  }),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: testState.threadState.data,
    error: null,
    refresh: () => {},
  }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => testState.setLineup,
}));

const seat = (name: string, role: string, harness: string, title: string) => ({
  seat: name,
  role,
  harness,
  title,
  model: `${harness}-model`,
  available: true,
  why: null,
});
const setting = (name: string, role: string, harness: string) => ({
  seat: name,
  harness,
  now: { model: `${harness}-model`, reasoning: null, access: "full" },
  may: { model: true, reasoning: [], access: ["full"] },
  why: { model: null, reasoning: null, access: null },
});
const TEAMS = [
  {
    team: "research",
    purpose: "Research.",
    available: true,
    seats: [
      seat("scout", "researcher", "claude", "Scout"),
      seat("critic", "reviewer", "codex", "Critic"),
      seat("analyst", "analyzer", "codex", "Analyst"),
    ],
    settings: [
      setting("scout", "researcher", "claude"),
      setting("critic", "reviewer", "codex"),
      setting("analyst", "analyzer", "codex"),
    ],
  },
];

const ENTRIES = deriveProviderInstanceEntries(
  (["claudeAgent", "codex"] as const).map((driver) => ({
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  })),
);
const MODELS = new Map(ENTRIES.map((entry) => [entry.instanceId, entry.models]));

const LINEUP: DeliveryOrchestrationConfig = {
  participants: [
    {
      seat: "scout",
      role: "researcher",
      modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-model" },
    },
    {
      seat: "critic",
      role: "reviewer",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "codex-model" },
    },
  ],
};

const LINEUP_OF_THREE: DeliveryOrchestrationConfig = {
  participants: [
    ...LINEUP.participants,
    {
      seat: "analyst",
      role: "analyzer",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "codex-model" },
    },
  ],
};

const RESEARCH_BINDING = {
  threadId: "t1",
  session: "session-1",
  team: "research",
  role: "reviewer",
  seat: "critic",
  harness: "codex",
  driver: "codex",
  workspace: "/repo",
  configuration: "research@1#digest",
  requestedModel: null,
  memoryScope: "conversation",
  tools: [],
  project: "project-1",
  boundAt: "2026-01-01T00:00:00.000Z",
};

it("applies a member toggle as it is made, with no apply button", async () => {
  const onLeaveToSingle = vi.fn();
  testState.threadState = {
    data: { binding: RESEARCH_BINDING, lineup: LINEUP_OF_THREE, pending: null },
  };
  testState.setLineup.mockClear();
  await using _screen = await render(
    <OrchestratorLineup
      environmentId={"env-a" as never}
      threadId={"t1" as never}
      driver={ProviderDriverKind.make("codex")}
      entries={ENTRIES}
      models={MODELS}
      onLeaveToSingle={onLeaveToSingle}
    />,
  );

  expect(page.getByRole("button", { name: "Use from the next message" })).not.toBeInTheDocument();
  await page.getByRole("checkbox", { name: "Include Scout" }).click();
  await vi.waitFor(() => {
    expect(testState.setLineup).toHaveBeenCalledWith({
      environmentId: "env-a",
      input: {
        threadId: "t1",
        orchestration: {
          participants: LINEUP_OF_THREE.participants.filter(
            (participant) => participant.seat !== "scout",
          ),
        },
      },
    });
  });

  // A change that would stop being a team stays visible, unsaved, with its reason.
  await page.getByRole("checkbox", { name: "Include Critic" }).click();
  expect(testState.setLineup).toHaveBeenCalledTimes(1);
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Choose between 2 and 12 participants.");

  // Leaving for ordinary chat is the composer's path, so the team is remembered.
  await page.getByRole("button", { name: "Use ordinary chat" }).click();
  expect(onLeaveToSingle).toHaveBeenCalled();
  expect(testState.setLineup).toHaveBeenCalledTimes(1);
});

it("starts a 1:1 chat from a participant without touching the team's lineup", async () => {
  const onFocusChat = vi.fn();
  testState.threadState = {
    data: {
      binding: {
        threadId: "t1",
        session: "session-1",
        team: "research",
        role: "reviewer",
        seat: "critic",
        harness: "codex",
        driver: "codex",
        workspace: "/repo",
        configuration: "research@1#digest",
        requestedModel: null,
        memoryScope: "conversation",
        tools: [],
        project: "project-1",
        boundAt: "2026-01-01T00:00:00.000Z",
      },
      lineup: LINEUP,
      pending: null,
    },
  };
  testState.setLineup.mockClear();
  await using _screen = await render(
    <OrchestratorLineup
      environmentId={"env-a" as never}
      threadId={"t1" as never}
      driver={ProviderDriverKind.make("codex")}
      entries={ENTRIES}
      models={MODELS}
      onFocusChat={onFocusChat}
    />,
  );

  // The orchestrator's own seat is this conversation: no 1:1 for it.
  await expect
    .element(page.getByRole("button", { name: "Chat 1:1 with Critic" }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "Chat 1:1 with Scout" }).click();
  expect(onFocusChat).toHaveBeenCalledWith({
    role: "researcher",
    modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-model" },
  });
  // Focusing one member changes nothing for the team conversation.
  expect(testState.setLineup).not.toHaveBeenCalled();
});

it("offers a 1:1 chat with a teamless participant's harness and model", async () => {
  const onFocusChat = vi.fn();
  testState.threadState = {
    data: { binding: null, lineup: LINEUP, pending: null },
  };
  await using _screen = await render(
    <OrchestratorLineup
      environmentId={"env-a" as never}
      threadId={"t1" as never}
      driver={ProviderDriverKind.make("codex")}
      entries={ENTRIES}
      models={MODELS}
      onFocusChat={onFocusChat}
    />,
  );

  await page.getByRole("button", { name: "Chat 1:1 with Extra participant 2" }).click();
  expect(onFocusChat).toHaveBeenCalledWith({
    role: "reviewer",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "codex-model" },
  });
});

it("sets a seat's access from its glyphs and names every icon-only control", async () => {
  testState.threadState = {
    data: { binding: RESEARCH_BINDING, lineup: LINEUP_OF_THREE, pending: null },
  };
  testState.setLineup.mockClear();
  await page.viewport(1024, 768);
  await using screen = await render(
    <OrchestratorLineup
      environmentId={"env-a" as never}
      threadId={"t1" as never}
      driver={ProviderDriverKind.make("codex")}
      entries={ENTRIES}
      models={MODELS}
      onFocusChat={() => {}}
    />,
  );

  // One row per seat: the harness logo, then the harness and configured model in words.
  const scout = screen.container.querySelector('[data-orchestrator-seat="scout"]');
  expect(scout?.querySelector('[data-orchestrator-seat-harness="claudeAgent"] svg')).not.toBeNull();
  await expect
    .element(page.getByRole("button", { name: "Choose provider and model for Scout" }))
    .toHaveTextContent("Claude · claude-model");
  // The orchestrator's seat is marked beside its name, not spelled out after a dash.
  await expect.element(page.getByText("Critic", { exact: true })).toBeVisible();
  expect(screen.container.textContent).not.toContain("\u2014");

  const access = page.getByRole("radiogroup", { name: "Access of Scout" });
  // A seat with no access of its own starts in full access.
  await expect.element(access.getByRole("radio", { name: "Full access" })).toBeChecked();
  await access.getByRole("radio", { name: "Read-only" }).click();
  await vi.waitFor(() => {
    expect(testState.setLineup).toHaveBeenCalledWith({
      environmentId: "env-a",
      input: {
        threadId: "t1",
        orchestration: {
          participants: LINEUP_OF_THREE.participants.map((participant) =>
            participant.seat === "scout" ? { ...participant, access: "read-only" } : participant,
          ),
        },
      },
    });
  });

  const participants = page.getByRole("combobox", { name: "Participants' access" });
  await expect.element(participants).toHaveTextContent("Full access");
  await participants.click();
  await page.getByRole("option", { name: "Read-only" }).click();
  await vi.waitFor(() => {
    expect(testState.threadState.data).toMatchObject({ lineup: { access: "read-only" } });
  });

  // The help that used to sit in the panel is one tap away.
  await page.getByRole("button", { name: "About participants" }).click();
  await expect.element(page.getByText(/A conversation keeps the team/)).toBeVisible();
});

it("collapses a seat's access to one glyph that opens the same choices on a narrow panel", async () => {
  testState.threadState = {
    data: { binding: RESEARCH_BINDING, lineup: LINEUP_OF_THREE, pending: null },
  };
  testState.setLineup.mockClear();
  await page.viewport(340, 700);
  await using _screen = await render(
    <OrchestratorLineup
      environmentId={"env-a" as never}
      threadId={"t1" as never}
      driver={ProviderDriverKind.make("codex")}
      entries={ENTRIES}
      models={MODELS}
    />,
  );

  await expect
    .element(page.getByRole("radiogroup", { name: "Access of Scout" }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "Access of Scout" }).click();
  await page.getByRole("menuitemradio", { name: "Ask me before changes" }).click();
  await vi.waitFor(() => {
    expect(testState.setLineup).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          orchestration: {
            participants: LINEUP_OF_THREE.participants.map((participant) =>
              participant.seat === "scout"
                ? { ...participant, access: "approval-required" }
                : participant,
            ),
          },
        }),
      }),
    );
  });
});

it("badges a harness with its model's family only when T3 has that family's logo", () => {
  const hermes = ProviderDriverKind.make("hermes");
  const claude = ProviderDriverKind.make("claudeAgent");
  const family = (harness: ProviderDriverKind, slug: string, name: string) =>
    modelFamily(harness, { slug, name })?.id ?? null;
  expect(family(hermes, "anthropic/claude-opus-5-5", "Opus 5.5")).toBe("claudeAgent");
  expect(family(claude, "claude-fable-5-1", "Fable 5.1")).toBeNull();
  // GLM is no harness of its own; its badge is the Z.AI mark the usage panel already shows.
  expect(family(hermes, "glm-5.3", "GLM-5.3")).toBe("glm");
  expect(family(hermes, "mystery-1", "Mystery 1")).toBeNull();
});

it("saves reasoning and context window together in the participant model selection", async () => {
  testState.threadState = {
    data: { binding: RESEARCH_BINDING, lineup: LINEUP_OF_THREE, pending: null },
  };
  testState.setLineup.mockClear();
  const entries = ENTRIES.map((entry) => ({
    ...entry,
    models: [
      {
        slug: `${entry.driverKind === "claudeAgent" ? "claude" : "codex"}-model`,
        name: "Test model",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Reasoning",
              type: "select" as const,
              currentValue: "high",
              options: [
                { id: "high", label: "High", isDefault: true },
                { id: "max", label: "Maximum" },
              ],
            },
            {
              id: "contextWindow",
              label: "Context window",
              type: "select" as const,
              currentValue: "200k",
              options: [
                { id: "200k", label: "200k", isDefault: true },
                { id: "1m", label: "1M" },
              ],
            },
          ],
        },
      },
    ],
  }));
  await using screen = await render(
    <OrchestratorLineup
      environmentId={"env-a" as never}
      threadId={"t1" as never}
      driver={ProviderDriverKind.make("codex")}
      entries={entries}
      models={new Map(entries.map((entry) => [entry.instanceId, entry.models]))}
      onLeaveToSingle={() => {}}
    />,
  );
  const scout = page.getByRole("group", { name: "Settings for Scout", exact: true });
  await scout.getByRole("button", { name: /High/ }).click();
  await page.getByRole("menuitemradio", { name: "1M", exact: true }).click();
  await vi.waitFor(() => expect(testState.setLineup).toHaveBeenCalled());
  await scout.getByRole("button", { name: /High/ }).click();
  await page.getByRole("menuitemradio", { name: "Maximum", exact: true }).click();
  await vi.waitFor(() => {
    const last = testState.setLineup.mock.calls.at(-1)?.[0].input
      .orchestration as DeliveryOrchestrationConfig;
    expect(last.participants.find((p) => p.seat === "scout")?.modelSelection.options).toEqual(
      expect.arrayContaining([
        { id: "contextWindow", value: "1m" },
        { id: "effort", value: "max" },
      ]),
    );
  });
  const saved = testState.threadState.data as { lineup: DeliveryOrchestrationConfig };
  expect(saved.lineup.participants.find((p) => p.seat === "scout")?.modelSelection.options).toEqual(
    expect.arrayContaining([
      { id: "contextWindow", value: "1m" },
      { id: "effort", value: "max" },
    ]),
  );
  await screen.rerender(
    <OrchestratorLineup
      key="reloaded"
      environmentId={"env-a" as never}
      threadId={"t1" as never}
      driver={ProviderDriverKind.make("codex")}
      entries={entries}
      models={new Map(entries.map((entry) => [entry.instanceId, entry.models]))}
      onLeaveToSingle={() => {}}
    />,
  );
  await expect.element(scout.getByRole("button", { name: /Maximum/ })).toBeVisible();
});

it("saves what a limited seat does from the footer, and leaves the control off a board task", async () => {
  testState.threadState = {
    data: { binding: RESEARCH_BINDING, lineup: LINEUP_OF_THREE, pending: null },
  };
  testState.setLineup.mockClear();
  await using screen = await render(
    <OrchestratorLineup
      environmentId={"env-a" as never}
      threadId={"t1" as never}
      driver={ProviderDriverKind.make("codex")}
      entries={ENTRIES}
      models={MODELS}
    />,
  );

  const control = page.getByRole("combobox", { name: "When a seat is limited" });
  await expect.element(control).toHaveTextContent("Swap automatically");
  await control.click();
  await page.getByRole("option", { name: "Ask me" }).click();
  await vi.waitFor(() => {
    expect(testState.setLineup).toHaveBeenCalledWith({
      environmentId: "env-a",
      input: { threadId: "t1", orchestration: { ...LINEUP_OF_THREE, limitedSeat: "ask" } },
    });
  });
  await expect.element(control).toHaveTextContent("Ask me");

  await screen.rerender(
    <OrchestratorLineup
      environmentId={"env-a" as never}
      threadId={"t1" as never}
      driver={ProviderDriverKind.make("codex")}
      entries={ENTRIES}
      models={MODELS}
      boardOwned
    />,
  );
  await expect.element(control).not.toBeInTheDocument();
  await expect.element(page.getByRole("combobox", { name: "Critique round" })).toBeInTheDocument();
});

// The model picker is 360px wide; its provider rail and border leave the team panel 315px, and a
// classic scrollbar takes 15px more.
it.each([315, 300])(
  "fits the footer's three selects in a %ipx panel, with nothing cut off",
  async (width) => {
    testState.threadState = {
      data: {
        binding: RESEARCH_BINDING,
        lineup: { ...LINEUP_OF_THREE, access: "approval-required", critique: "first" },
        pending: null,
      },
    };
    await page.viewport(1024, 768);
    await using _screen = await render(
      <div data-popover-panel style={{ width, overflow: "hidden" }}>
        <OrchestratorLineup
          environmentId={"env-a" as never}
          threadId={"t1" as never}
          driver={ProviderDriverKind.make("codex")}
          entries={ENTRIES}
          models={MODELS}
          onLeaveToSingle={() => {}}
        />
      </div>,
    );
    const panel = document.querySelector("[data-popover-panel]")!.getBoundingClientRect();
    for (const name of ["Critique round", "Participants' access", "When a seat is limited"]) {
      const trigger = page.getByRole("combobox", { name });
      await expect.element(trigger).toBeVisible();
      const element = trigger.element();
      const box = element.getBoundingClientRect();
      expect(box.left, name).toBeGreaterThanOrEqual(panel.left);
      expect(box.right, name).toBeLessThanOrEqual(panel.right);
      // Neither the trigger nor the value inside it is cut short.
      for (const part of [element, element.firstElementChild!])
        expect(part.scrollWidth, name).toBeLessThanOrEqual(part.clientWidth + 1);
    }
  },
);

it("shows a board task's team and models with no way to change them", async () => {
  testState.threadState = {
    data: { binding: null, lineup: { ...LINEUP, team: "research" }, pending: null },
  };
  testState.setLineup.mockClear();
  const onFocusChat = vi.fn();
  await using _screen = await render(
    <OrchestratorLineup
      environmentId={"env-a" as never}
      threadId={"t1" as never}
      driver={ProviderDriverKind.make("codex")}
      entries={ENTRIES}
      models={MODELS}
      boardOwned
      onFocusChat={onFocusChat}
      onLeaveToSingle={() => {}}
    />,
  );

  await expect.element(page.getByText("Team research")).toBeVisible();
  await expect.element(page.getByText(/The board picks this task's team and models/)).toBeVisible();
  const include = page.getByRole("checkbox", { name: "Include Scout" });
  await expect.element(include).toBeChecked();
  await expect.element(include).toBeDisabled();
  await expect
    .element(page.getByRole("button", { name: "Choose provider and model for Scout" }))
    .toBeDisabled();
  await expect.element(page.getByRole("combobox", { name: "Critique round" })).toBeDisabled();
  await expect.element(page.getByRole("combobox", { name: "Participants' access" })).toBeDisabled();
  for (const name of [
    "Reset to team",
    "Add participant",
    "Use ordinary chat",
    "Chat 1:1 with Scout",
  ])
    await expect.element(page.getByRole("button", { name })).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("combobox", { name: "Team to bring in" }))
    .not.toBeInTheDocument();
  await include.click({ force: true });
  expect(testState.setLineup).not.toHaveBeenCalled();
});

it("shows a board task's lead with the crown, on the model the lead runs now", async () => {
  testState.teams = [
    {
      ...TEAMS[0],
      team: "development",
      seats: [
        seat("lead", "team-lead", "claude", "Lead"),
        seat("critic", "reviewer", "codex", "Critic"),
      ],
      settings: [],
    },
  ];
  testState.threadState = {
    data: {
      binding: null,
      boardLineup: { team: "development", participants: [LINEUP.participants[1]!] },
      pending: null,
    },
  };
  await using _screen = await render(
    <OrchestratorLineup
      environmentId={"env-a" as never}
      threadId={"t1" as never}
      driver={ProviderDriverKind.make("codex")}
      entries={ENTRIES}
      models={MODELS}
      boardOwned
      // A hand-off moved the lead off its roster model.
      leadModelSelection={{
        instanceId: ProviderInstanceId.make("codex"),
        model: "codex-successor",
      }}
    />,
  );

  const lead = page.getByRole("group", { name: "Settings for Lead" });
  await expect.element(lead.getByText(", orchestrator")).toBeInTheDocument();
  await expect.element(lead.getByRole("checkbox")).not.toBeInTheDocument();
  await expect
    .element(lead.getByRole("button", { name: "Choose provider and model for Lead" }))
    .toHaveTextContent("Codex · codex-successor");
  // One seat besides the lead is still a team here: no "choose two" warning.
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  testState.teams = null;
});

it("shows a board task's team over a person's binding saved on its thread", async () => {
  testState.teams = [
    {
      ...TEAMS[0],
      team: "development",
      seats: [
        seat("lead", "team-lead", "claude", "Lead"),
        seat("critic", "reviewer", "codex", "Critic"),
      ],
      settings: [],
    },
    TEAMS[0],
  ];
  testState.threadState = {
    data: {
      // Saved by a person before the upgrade: never the board's team.
      binding: RESEARCH_BINDING,
      boardLineup: { team: "development", participants: [LINEUP.participants[1]!] },
      pending: null,
    },
  };
  await using _screen = await render(
    <OrchestratorLineup
      environmentId={"env-a" as never}
      threadId={"t1" as never}
      driver={ProviderDriverKind.make("codex")}
      entries={ENTRIES}
      models={MODELS}
      boardOwned
      leadModelSelection={{
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-model",
      }}
    />,
  );

  await expect.element(page.getByText("Team development")).toBeVisible();
  await expect.element(page.getByText("Team research")).not.toBeInTheDocument();
  const lead = page.getByRole("group", { name: "Settings for Lead" });
  await expect.element(lead.getByText(", orchestrator")).toBeInTheDocument();
  testState.teams = null;
});

it("crowns a board task's lead by its seat when another seat shares its role and harness", async () => {
  testState.teams = [
    {
      ...TEAMS[0],
      team: "development",
      seats: [
        seat("reviewer-a", "reviewer", "claude", "First reviewer"),
        seat("lead", "reviewer", "claude", "Lead"),
        seat("critic", "reviewer", "codex", "Critic"),
      ],
      settings: [],
    },
  ];
  testState.threadState = {
    data: {
      binding: null,
      boardLineup: { team: "development", participants: [LINEUP.participants[1]!] },
      pending: null,
    },
  };
  await using _screen = await render(
    <OrchestratorLineup
      environmentId={"env-a" as never}
      threadId={"t1" as never}
      driver={ProviderDriverKind.make("codex")}
      entries={ENTRIES}
      models={MODELS}
      boardOwned
      leadModelSelection={{
        instanceId: ProviderInstanceId.make("codex"),
        model: "codex-successor",
      }}
    />,
  );

  const lead = page.getByRole("group", { name: "Settings for Lead" });
  await expect.element(lead.getByText(", orchestrator")).toBeInTheDocument();
  await expect
    .element(lead.getByRole("button", { name: "Choose provider and model for Lead" }))
    .toHaveTextContent("Codex · codex-successor");
  const other = page.getByRole("group", { name: "Settings for First reviewer" });
  await expect.element(other.getByText(", orchestrator")).not.toBeInTheDocument();
  testState.teams = null;
});

it("edits task seats only from the matching board conversation", async () => {
  testState.threadState = {
    data: { binding: null, lineup: { ...LINEUP, team: "research" }, pending: null },
  };
  const task = parseTask({
    id: "t1",
    number: 1,
    title: "Review",
    state: "doing",
    team: "research",
    card: { id: "t1", number: 1, title: "Review", lane: "ready" },
    settings: [setting("scout", "reviewer", "codex")],
  });
  const value: BoardTask = {
    task,
    taskId: "t1",
    environmentId: "env-a" as never,
    thread: { environmentId: "env-a" as never, threadId: "board-thread" as never },
    stale: false,
    refresh: vi.fn(),
    openTab: vi.fn(),
    openTask: vi.fn(),
    seats: { thread: () => null, rows: [] },
    discuss: null,
    decisions: null,
  };
  const panel = (id: string) => (
    <BoardTaskContext value={value}>
      <OrchestratorLineup
        environmentId={"env-a" as never}
        threadId={id as never}
        driver={ProviderDriverKind.make("codex")}
        entries={ENTRIES}
        models={MODELS}
        boardOwned
      />
    </BoardTaskContext>
  );
  await using screen = await render(panel("other"));
  const edit = page.getByRole("button", { name: "Seat settings" });
  await expect.element(edit).not.toBeInTheDocument();
  await screen.rerender(panel("board-thread"));
  await edit.click();
  await expect.element(page.getByRole("switch", { name: "scout takes part" })).toBeEnabled();
});
