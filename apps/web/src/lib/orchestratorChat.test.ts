import { type DeliveryOrchestrationConfig } from "@t3tools/contracts/delivery";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ServerProvider } from "@t3tools/contracts/server";
import { createModelSelection } from "@t3tools/shared/model";
import { expect, it } from "vite-plus/test";
import { deriveProviderInstanceEntries } from "../providerInstances";
import { parseTeams } from "@t3tools/client-runtime/delivery/delivery";
import {
  composerOrchestratorOffer,
  decideOrchestrationForSend,
  resolveOrchestratorRoster,
} from "./orchestratorChat";

function provider(driver: string, instanceId = driver): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
}

function setup() {
  const team = parseTeams([
    {
      team: "research",
      available: true,
      seats: [
        {
          seat: "scout",
          title: "Scout",
          role: "researcher",
          harness: "claude",
          model: "custom-claude",
          available: true,
        },
        {
          seat: "critic",
          title: "Critic",
          role: "reviewer",
          harness: "codex",
          model: "custom-codex",
          available: true,
        },
      ],
      settings: [
        {
          seat: "critic",
          harness: "codex",
          now: { model: "custom-codex", reasoning: "high", active: "on" },
        },
      ],
    },
  ])[0]!;
  const entries = deriveProviderInstanceEntries([provider("claudeAgent"), provider("codex")]);
  return { team, entries, choices: undefined };
}

it("retains configured models and reasoning across different harnesses before their catalogs load", () => {
  const result = resolveOrchestratorRoster(setup());
  expect(result.problem).toBeNull();
  expect(result.configuration).not.toHaveProperty("critique");
  expect(resolveOrchestratorRoster({ ...setup(), critique: "never" }).configuration?.critique).toBe(
    "never",
  );
  expect(result.configuration?.participants).toEqual([
    {
      seat: "scout",
      role: "researcher",
      modelSelection: { instanceId: "claudeAgent", model: "custom-claude" },
    },
    {
      seat: "critic",
      role: "reviewer",
      modelSelection: {
        instanceId: "codex",
        model: "custom-codex",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
    },
  ]);
});

it("requires an explicit instance when the team's harness identifies two enabled providers", () => {
  const input = setup();
  const entries = [
    ...input.entries,
    ...deriveProviderInstanceEntries([provider("claudeAgent", "claude-work")]),
  ];
  expect(resolveOrchestratorRoster({ ...input, entries }).configuration).toBeNull();
  const result = resolveOrchestratorRoster({
    ...input,
    entries,
    choices: {
      scout: {
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claude-work"),
          "chosen-claude",
        ),
      },
    },
  });
  expect(result.problem).toBeNull();
  expect(result.configuration?.participants[0]?.modelSelection).toEqual({
    instanceId: "claude-work",
    model: "chosen-claude",
  });
});

it("does not substitute another provider when the explicitly selected instance becomes unavailable", () => {
  const input = setup();
  const chosen = createModelSelection(ProviderInstanceId.make("claude-work"), "chosen-claude");
  const entries = [
    ...input.entries,
    ...deriveProviderInstanceEntries([
      { ...provider("claudeAgent", "claude-work"), enabled: false },
    ]),
  ];
  const result = resolveOrchestratorRoster({
    ...input,
    entries,
    choices: { scout: { modelSelection: chosen } },
  });
  expect(result.configuration).toBeNull();
  expect(result.rows[0]?.modelSelection).toEqual(chosen);
  expect(result.rows[0]?.problem).toMatch(/unavailable/);
  // The provider's own problem, so a Fix can ask an agent about it.
  expect(result.rows[0]?.providerProblem).toMatchObject({
    instanceId: "claude-work",
    message: result.rows[0]?.problem,
    blocks: "Scout",
  });
});

it("holds a changed roster instead of sending stale seats or a single remaining participant", () => {
  const input = setup();
  expect(
    resolveOrchestratorRoster({ ...input, choices: { removed: { included: false } } })
      .configuration,
  ).toBeNull();
  expect(
    resolveOrchestratorRoster({ ...input, choices: { scout: { included: false } } }).configuration,
  ).toBeNull();
  // Two seats on the same provider and model are two roles of one team, and may both join.
  const duplicate = createModelSelection(ProviderInstanceId.make("codex"), "custom-codex");
  expect(
    resolveOrchestratorRoster({ ...input, choices: { scout: { modelSelection: duplicate } } })
      .configuration?.participants,
  ).toHaveLength(2);
});

it("gives a seat with no model its provider's default, and leaves out the orchestrator's own seat", () => {
  const input = setup();
  const team = parseTeams([
    {
      team: "research",
      available: true,
      seats: [
        ...input.team.seats,
        { seat: "checker", title: "Checker", role: "checker", harness: "kimi", available: true },
      ],
      settings: input.team.settings,
    },
  ])[0]!;
  const entries = [
    ...input.entries,
    ...deriveProviderInstanceEntries([
      {
        ...provider("kimi"),
        models: [
          { slug: "kimi-other", name: "Other", isCustom: false, capabilities: null },
          { slug: "kimi-main", name: "Main", isCustom: false, isDefault: true, capabilities: null },
        ],
      },
    ]),
  ];
  const result = resolveOrchestratorRoster({
    team,
    entries,
    choices: undefined,
    orchestrator: { harness: "codex", role: "reviewer" },
  });
  expect(result.problem).toBeNull();
  expect(result.configuration?.participants.map((seat) => seat.seat)).toEqual(["scout", "checker"]);
  expect(result.rows.filter((row) => row.orchestrator).map((row) => row.seat)).toEqual(["critic"]);
  expect(result.configuration?.participants[1]?.modelSelection).toEqual({
    instanceId: "kimi",
    model: "kimi-main",
  });
  // Asked back in, the orchestrator's seat takes part again.
  expect(
    resolveOrchestratorRoster({
      team,
      entries,
      choices: { critic: { included: true } },
      orchestrator: { harness: "codex", role: "reviewer" },
    }).configuration?.participants,
  ).toHaveLength(3);
  // Moved to another harness, the orchestrator keeps its role's only seat and shows its own model.
  const moved = resolveOrchestratorRoster({
    team,
    entries,
    choices: {
      critic: { modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "stale" } },
    },
    orchestrator: {
      harness: "claude",
      role: "reviewer",
      modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "lead-model" },
    },
  });
  expect(moved.rows.filter((row) => row.orchestrator).map((row) => row.seat)).toEqual(["critic"]);
  expect(moved.rows.find((row) => row.seat === "critic")?.modelSelection?.model).toBe("lead-model");
  expect(moved.configuration?.participants.map((seat) => seat.seat)).toEqual(["scout", "checker"]);
});

it("says why a seat's provider cannot be used and what to do about it", () => {
  const input = setup();
  const entries = deriveProviderInstanceEntries([
    { ...provider("claudeAgent"), status: "warning", message: "It did not list any models yet." },
    provider("codex"),
  ]);
  const problem = resolveOrchestratorRoster({ ...input, entries }).rows[0]?.problem;
  expect(problem).toContain("It did not list any models yet.");
  expect(problem).toContain("leave it out");
  expect(
    resolveOrchestratorRoster({ ...input, entries: input.entries.slice(1) }).rows[0]?.problem,
  ).toContain("No enabled provider runs claude");
});

it("gives each seat its own access: the team's read-only seat stays read-only until it is changed here", () => {
  const input = setup();
  const team = {
    ...input.team,
    settings: input.team.settings.map((item) => ({
      ...item,
      now: { ...item.now, access: "read-only" },
    })),
  };
  const teamHeld = resolveOrchestratorRoster({ ...input, team, access: "full-access" });
  expect(teamHeld.rows.map((row) => row.access)).toEqual(["full-access", "read-only"]);
  expect(teamHeld.configuration?.participants.map((item) => item.access)).toEqual([
    undefined,
    "read-only",
  ]);

  const chosen = resolveOrchestratorRoster({
    ...input,
    team,
    choices: { scout: { access: "read-only" }, critic: { access: "full-access" } },
  });
  expect(chosen.configuration?.participants.map((item) => item.access)).toEqual([
    "read-only",
    "full-access",
  ]);
});

it("adds participants for one conversation, in a role of the team, beside or instead of its seats", () => {
  const input = setup();
  const team = parseTeams([
    {
      team: "research",
      available: true,
      seats: input.team.seats,
      settings: input.team.settings,
      roles: [
        { role: "researcher", title: "Researcher" },
        { role: "reviewer", title: "Reviewer" },
      ],
    },
  ])[0]!;
  const extra = {
    id: "custom-1",
    role: "reviewer",
    modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "another-codex"),
  };
  const result = resolveOrchestratorRoster({
    ...input,
    team,
    choices: { critic: { included: false } },
    extras: [extra],
  });
  expect(result.problem).toBeNull();
  expect(result.rows.filter((row) => row.included).map((row) => row.access)).toEqual([
    "full-access",
    "full-access",
  ]);
  expect(result.configuration?.participants.map((seat) => [seat.seat, seat.role])).toEqual([
    ["scout", "researcher"],
    ["custom-1", "reviewer"],
  ]);
  expect(
    resolveOrchestratorRoster({ ...input, team, extras: [{ id: "custom-2", role: "reviewer" }] })
      .problem,
  ).toMatch(/Choose a provider and model for Extra participant 1/);
  expect(
    resolveOrchestratorRoster({ ...input, team, extras: [{ ...extra, role: "gone" }] }).problem,
  ).toMatch(/Choose a role/);

  // With no team the participants are all added by hand, in any role.
  const second = {
    id: "custom-2",
    role: "participant",
    modelSelection: createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-model"),
  };
  expect(resolveOrchestratorRoster({ ...input, team: null, extras: [extra, second] }).problem).toBe(
    "Choose a team for this conversation.",
  );
  const alone = resolveOrchestratorRoster({
    ...input,
    team: null,
    teamless: true,
    extras: [extra, second],
  });
  expect(alone.configuration?.participants.map((seat) => seat.seat)).toEqual([
    "custom-1",
    "custom-2",
  ]);
  expect(alone.configuration?.team).toBeUndefined();
  // A conversation bound to no team names the one its participants take their roles from.
  expect(
    resolveOrchestratorRoster({ ...input, team, callsTeam: "research" }).configuration?.team,
  ).toBe("research");
});

it("sends a later message to the saved lineup, not the draft it started with", () => {
  const input = setup();
  // The first send rode on the draft's choices.
  const firstSend = resolveOrchestratorRoster({
    ...input,
    choices: {
      critic: {
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "draft-codex"),
      },
    },
  });
  expect(firstSend.problem).toBeNull();
  const draftConfiguration = firstSend.configuration;
  expect(draftConfiguration?.participants.map((seat) => seat.modelSelection.model)).toEqual([
    "custom-claude",
    "draft-codex",
  ]);

  // A lineup saved after that first message, from the modal or another later change.
  const savedLineup: DeliveryOrchestrationConfig = {
    participants: [
      {
        seat: "scout",
        role: "researcher",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "custom-claude",
        ),
      },
      {
        seat: "critic",
        role: "reviewer",
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "saved-codex"),
      },
    ],
  };
  const later = decideOrchestrationForSend({
    draftConfiguration,
    lineup: savedLineup,
    heldOrchestration: undefined,
  });
  expect(later.source).toBe("lineup");
  expect(later.orchestration).toEqual(savedLineup);

  // No lineup saved yet: the first message takes the roster from the draft.
  expect(
    decideOrchestrationForSend({
      draftConfiguration,
      lineup: undefined,
      heldOrchestration: undefined,
    }),
  ).toEqual({ source: "draft", orchestration: draftConfiguration });

  // A draft whose roster has a problem is still the draft: the send stops on it
  // and never goes out as an ordinary chat.
  expect(
    decideOrchestrationForSend({
      draftConfiguration: null,
      lineup: undefined,
      heldOrchestration: undefined,
    }),
  ).toEqual({ source: "draft", orchestration: null });
  expect(
    decideOrchestrationForSend({
      draftConfiguration: undefined,
      lineup: undefined,
      heldOrchestration: undefined,
    }).source,
  ).toBeNull();
});

it("does not put a started teamless conversation back on its stale draft", () => {
  const input = setup();
  const draftConfiguration = resolveOrchestratorRoster({
    ...input,
    team: null,
    teamless: true,
    extras: [
      {
        id: "extra-1",
        role: "researcher",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "draft-claude",
        ),
      },
      {
        id: "extra-2",
        role: "reviewer",
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "draft-codex"),
      },
    ],
  }).configuration;
  expect(draftConfiguration?.participants.map((seat) => seat.seat)).toEqual(["extra-1", "extra-2"]);

  // The lineup modal saved a different pairing after the conversation started.
  const savedLineup: DeliveryOrchestrationConfig = {
    participants: [
      {
        seat: "extra-1",
        role: "researcher",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "modal-claude",
        ),
      },
      {
        seat: "extra-3",
        role: "reviewer",
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "modal-codex"),
      },
    ],
  };
  const decision = decideOrchestrationForSend({
    draftConfiguration,
    lineup: savedLineup,
    heldOrchestration: undefined,
  });
  expect(decision.source).toBe("lineup");
  expect(decision.orchestration).toEqual(savedLineup);
});

it("does not put a held retry back on the roster it failed with once a newer lineup is saved", () => {
  const input = setup();
  const draftConfiguration = resolveOrchestratorRoster({
    ...input,
    choices: {
      critic: {
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "draft-codex"),
      },
    },
  }).configuration;
  // What the failed setup recorded when it was held, older than the lineup saved afterwards.
  const heldOrchestration: DeliveryOrchestrationConfig = {
    participants: [
      {
        seat: "scout",
        role: "researcher",
        modelSelection: createModelSelection(ProviderInstanceId.make("claudeAgent"), "held-claude"),
      },
      {
        seat: "critic",
        role: "reviewer",
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "held-codex"),
      },
    ],
  };
  const savedLineup: DeliveryOrchestrationConfig = {
    participants: [
      {
        seat: "scout",
        role: "researcher",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "saved-claude",
        ),
      },
      {
        seat: "critic",
        role: "reviewer",
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "saved-codex"),
      },
    ],
  };
  const decision = decideOrchestrationForSend({
    draftConfiguration,
    lineup: savedLineup,
    heldOrchestration,
  });
  expect(decision.source).toBe("lineup");
  expect(decision.orchestration).toEqual(savedLineup);

  // No lineup saved since the failure: the retry rides on what the setup held.
  expect(
    decideOrchestrationForSend({
      draftConfiguration,
      lineup: undefined,
      heldOrchestration,
    }),
  ).toEqual({ source: "held", orchestration: heldOrchestration });
});

it("takes what a limited seat does from the person, then the team's profile, then swaps", () => {
  const { team, entries } = setup();
  const resolve = (
    forTeam: typeof team,
    limitedSeat?: "swap" | "ask" | "skip",
  ): DeliveryOrchestrationConfig | null =>
    resolveOrchestratorRoster({ team: forTeam, choices: undefined, entries, limitedSeat })
      .configuration;

  // Swap automatically is the default, and the default is not written down.
  expect(resolve(team)).not.toHaveProperty("limitedSeat");
  const asks = { ...team, whenSeatLimited: "ask" as const };
  expect(resolve(asks)?.limitedSeat).toBe("ask");
  expect(resolve(asks, "skip")?.limitedSeat).toBe("skip");
  // A person's own "swap" stands against a team that asks.
  expect(resolve(asks, "swap")).not.toHaveProperty("limitedSeat");
});

it("reads the team profile's default for a limited seat, and ignores a value it does not know", () => {
  const teamOf = (whenSeatLimited: unknown) =>
    parseTeams([{ team: "research", available: true, seats: [], whenSeatLimited }])[0]!;
  expect(teamOf("skip").whenSeatLimited).toBe("skip");
  expect(teamOf("later").whenSeatLimited).toBeNull();
  expect(teamOf(undefined).whenSeatLimited).toBeNull();
});

it("marks a model chosen by hand, a seat's duty and an agreed substitute for the limited-seat rule", () => {
  const { entries } = setup();
  const team = parseTeams([
    {
      team: "development",
      available: true,
      roles: [{ role: "developer" }, { role: "qa" }],
      seats: [
        {
          seat: "developer",
          title: "Developer",
          role: "developer",
          harness: "claude",
          model: "a",
          stages: ["plan", "build"],
          available: true,
        },
        {
          seat: "qa",
          title: "QA",
          role: "qa",
          harness: "codex",
          model: "b",
          stages: ["qa"],
          available: true,
        },
      ],
    },
  ])[0]!;
  const chosen = createModelSelection(ProviderInstanceId.make("codex"), "c");
  const first = resolveOrchestratorRoster({ team, choices: undefined, entries });
  expect(first.problem).toBeNull();
  const untouched = first.configuration;
  expect(untouched?.participants).toEqual([
    expect.objectContaining({ seat: "developer", duty: "build" }),
    expect.objectContaining({ seat: "qa", duty: "qa" }),
  ]);
  expect(untouched?.participants[1]).not.toHaveProperty("picked");

  const picked = resolveOrchestratorRoster({
    team,
    entries,
    // A saved lineup round-trips every seat's model; only a hand pick carries the mark.
    choices: {
      developer: { included: true, modelSelection: chosen },
      qa: { included: true, modelSelection: chosen, picked: true, substitute: chosen },
    },
    extras: [{ id: "custom-1", role: "qa", modelSelection: chosen }],
  }).configuration;
  expect(picked?.participants[0]).not.toHaveProperty("picked");
  expect(picked?.participants[1]).toMatchObject({ picked: true, substitute: chosen });
  // An added participant is a person's own choice, and takes the duty of its role.
  expect(picked?.participants[2]).toMatchObject({ seat: "custom-1", picked: true, duty: "qa" });
});

it("holds the orchestrator to the seat named by its id over others in its role and harness", () => {
  const input = setup();
  const team = parseTeams([
    {
      team: "research",
      available: true,
      seats: [
        { seat: "first", title: "First", role: "reviewer", harness: "codex", available: true },
        ...input.team.seats,
      ],
      settings: input.team.settings,
    },
  ])[0]!;
  const lead = { instanceId: ProviderInstanceId.make("codex"), model: "successor-model" };
  const result = resolveOrchestratorRoster({
    ...input,
    team,
    choices: undefined,
    orchestrator: { harness: "codex", role: "reviewer", seat: "critic", modelSelection: lead },
  });
  expect(result.rows.filter((row) => row.orchestrator).map((row) => row.seat)).toEqual(["critic"]);
  expect(result.rows.find((row) => row.seat === "critic")?.modelSelection).toEqual(lead);
});

it("offers a started conversation's team only when it has one", () => {
  const lineup = {
    participants: [
      {
        seat: "lead",
        role: "team-lead",
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5"),
      },
    ],
  };
  // A single-model thread launched over MCP: the server reads it with no lineup.
  expect(
    composerOrchestratorOffer({ deliveryEnabled: true, draft: false, startedLineup: undefined }),
  ).toBeNull();
  expect(
    composerOrchestratorOffer({ deliveryEnabled: true, draft: false, startedLineup: lineup }),
  ).toBe("started-lineup");
  expect(
    composerOrchestratorOffer({ deliveryEnabled: true, draft: true, startedLineup: undefined }),
  ).toBe("draft-setup");
  expect(
    composerOrchestratorOffer({ deliveryEnabled: false, draft: true, startedLineup: lineup }),
  ).toBeNull();
});
