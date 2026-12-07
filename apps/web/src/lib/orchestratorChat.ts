import {
  DELIVERY_HARNESS_BY_DRIVER,
  type DeliveryLimitedSeatPolicy,
  type DeliveryOrchestrationConfig,
  type ModelSelection,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import {
  defaultModelOfProviderInstanceEntry,
  describeUnavailableProviderInstance,
  type ProviderInstanceEntry,
} from "../providerInstances";
import type { DeliveryTeam } from "@t3tools/client-runtime/delivery/delivery";
import type { ProviderProblem } from "./providerProblem";
import { REASONING_OPTION_BY_DRIVER } from "./deliverySeats";

export type OrchestratorParticipantAccess = NonNullable<
  DeliveryOrchestrationConfig["participants"][number]["access"]
>;

export interface OrchestratorParticipantChoice {
  readonly included?: boolean;
  readonly modelSelection?: ModelSelection;
  /** This seat's access for the conversation, over the team's and the conversation's. */
  readonly access?: OrchestratorParticipantAccess;
  /** The model was chosen by hand here, so a limit never swaps it without asking. */
  readonly picked?: boolean;
  /** What the person agreed the seat runs on while its own model is limited. */
  readonly substitute?: ModelSelection;
}

/** A participant added for one conversation: any provider and model, in one of the team's roles. */
export interface OrchestratorExtraParticipant {
  readonly id: string;
  readonly role: string;
  readonly modelSelection?: ModelSelection;
  readonly access?: OrchestratorParticipantAccess;
  readonly substitute?: ModelSelection;
}

export type OrchestratorCritique = NonNullable<DeliveryOrchestrationConfig["critique"]>;
export type OrchestratorAccess = NonNullable<DeliveryOrchestrationConfig["access"]>;
export type OrchestratorLimitedSeat = DeliveryLimitedSeatPolicy;

export function resolveOrchestratorRoster(input: {
  readonly team: DeliveryTeam | null;
  /** A conversation with no team behind it: its participants are all added by hand. */
  readonly teamless?: boolean | undefined;
  /** The team participants take their roles from, for a conversation bound to none. */
  readonly callsTeam?: string | undefined;
  readonly choices: Readonly<Record<string, OrchestratorParticipantChoice>> | undefined;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly critique?: OrchestratorCritique | undefined;
  readonly access?: OrchestratorAccess | undefined;
  /** What a person chose for a limited seat; absent, the team's profile decides, else swap. */
  readonly limitedSeat?: OrchestratorLimitedSeat | undefined;
  readonly extras?: ReadonlyArray<OrchestratorExtraParticipant> | undefined;
  /** The harness and role the orchestrator itself runs as, when known. */
  readonly orchestrator?: {
    readonly harness: string | null;
    readonly role: string | null;
    /** The seat the orchestrator holds, when it is known by its id, as a board task's lead is. */
    readonly seat?: string | undefined;
    /** What the orchestrator runs on, shown on the seat it holds. */
    readonly modelSelection?: ModelSelection | undefined;
  };
}) {
  const harnessOf = (seat: DeliveryTeam["seats"][number]) =>
    input.team?.settings.find((item) => item.seat === seat.seat)?.now.harness ?? seat.harness;
  // The orchestrator already speaks for the seat it holds, so that seat sits out unless asked in.
  const inRole = (input.team?.seats ?? []).filter((seat) => seat.role === input.orchestrator?.role);
  // An orchestrator moved to another harness still holds its role's seat when only one seat has it.
  const ownSeat =
    input.orchestrator?.seat ??
    (
      inRole.find((seat) => harnessOf(seat) === input.orchestrator?.harness) ??
      (inRole.length === 1 ? inRole[0] : undefined)
    )?.seat;
  const selectionProblem = (
    title: string,
    modelSelection: ModelSelection,
    access: OrchestratorParticipantAccess,
  ) => {
    // Read-only and "ask me" both run a participant in the mode that asks before a change.
    const asks = access !== "full-access";
    const entry = input.entries.find((item) => item.instanceId === modelSelection.instanceId);
    const wayOut = `Choose another provider for ${title}, or leave it out.`;
    const cannotAsk = asks
      ? entry?.snapshot.runtimeModes?.find(
          (mode) => mode.mode === "approval-required" && !mode.available,
        )
      : undefined;
    const unavailable = !entry
      ? `${title}'s provider is unavailable. ${wayOut}`
      : !entry.enabled || !entry.installed || !entry.isAvailable || entry.status !== "ready"
        ? `${title}'s provider is unavailable. ${
            entry.installed || !entry.enabled
              ? describeUnavailableProviderInstance(entry)
              : `${entry.displayName} is not installed.`
          } ${wayOut}`
        : null;
    if (unavailable) {
      const providerProblem: ProviderProblem = {
        provider: entry?.displayName ?? modelSelection.instanceId,
        instanceId: modelSelection.instanceId,
        version: entry?.snapshot.version,
        message: unavailable,
        blocks: title,
      };
      return { problem: unavailable, providerProblem };
    }
    const problem = !entry
      ? null
      : !DELIVERY_HARNESS_BY_DRIVER[entry.driverKind]
        ? `${entry.displayName} does not support team seats.`
        : !modelSelection.model.trim()
          ? `Choose a model for ${title}.`
          : cannotAsk
            ? `${entry.displayName} cannot be held to read-only${cannotAsk.reason ? `: ${cannotAsk.reason}` : "."} Leave ${title} out, or give ${title} full access.`
            : null;
    return { problem, providerProblem: null };
  };
  const dutyOf = (stages: ReadonlyArray<string>) =>
    stages.includes("qa")
      ? ("qa" as const)
      : stages.includes("build")
        ? ("build" as const)
        : undefined;
  const teamRow = (seat: DeliveryTeam["seats"][number]) => {
    const settings = input.team?.settings.find((item) => item.seat === seat.seat);
    const choice = input.choices?.[seat.seat];
    const included = choice?.included ?? (settings?.now.active !== "off" && seat.seat !== ownSeat);
    // A seat the team keeps read-only stays so, whatever the conversation gives the others.
    const own = choice?.access ?? (settings?.now.access === "read-only" ? "read-only" : undefined);
    const access = own ?? input.access ?? "read-only";
    const harness = harnessOf(seat);
    const candidates = input.entries.filter(
      (entry) => DELIVERY_HARNESS_BY_DRIVER[entry.driverKind] === harness && entry.enabled,
    );
    const configured = candidates.length === 1 ? candidates[0] : undefined;
    const seatModel = settings?.now.model ?? seat.model;
    // A seat with no model of its own runs on its provider's default.
    const model =
      seatModel ?? (configured ? defaultModelOfProviderInstanceEntry(configured) : undefined);
    const option = configured ? REASONING_OPTION_BY_DRIVER[configured.driverKind] : undefined;
    const modelSelection =
      (seat.seat === ownSeat ? input.orchestrator?.modelSelection : undefined) ??
      choice?.modelSelection ??
      (configured && model
        ? createModelSelection(
            configured.instanceId,
            model,
            option && settings?.now.reasoning
              ? [{ id: option, value: settings.now.reasoning }]
              : undefined,
          )
        : null);
    const noProvider =
      !modelSelection && candidates.length === 0
        ? `No enabled provider runs ${harness}, which ${seat.title} is set to. Choose another provider for ${seat.title}, or leave it out.`
        : null;
    const { problem, providerProblem } = modelSelection
      ? selectionProblem(seat.title, modelSelection, access)
      : noProvider
        ? {
            problem: noProvider,
            providerProblem: { provider: harness, message: noProvider, blocks: seat.title },
          }
        : {
            problem:
              candidates.length > 1
                ? `More than one provider runs ${harness}. Choose the one ${seat.title} uses.`
                : `Choose a model for ${seat.title}.`,
            providerProblem: null,
          };
    return {
      seat: seat.seat,
      title: seat.title,
      role: seat.role,
      included,
      modelSelection,
      access,
      /** Set when the seat's access is its own and not the conversation's. */
      ownAccess: own,
      picked: choice?.picked === true && choice.modelSelection !== undefined,
      substitute: choice?.substitute,
      duty: dutyOf(seat.stages),
      /** The seat the orchestrator itself holds. */
      orchestrator: seat.seat === ownSeat,
      extra: false,
      problem,
      /** Set when the problem is the provider's own, so an agent can be asked to fix it. */
      providerProblem,
    };
  };
  const teamRows = (input.team?.seats ?? []).map(teamRow);
  const rows = [
    ...teamRows,
    ...(input.extras ?? []).map((extra, index) => {
      const title = `Extra participant ${index + 1}`;
      const { problem, providerProblem } =
        input.team && !input.team.roles.some((role) => role.role === extra.role)
          ? { problem: `Choose a role for ${title}.`, providerProblem: null }
          : !extra.modelSelection
            ? { problem: `Choose a provider and model for ${title}.`, providerProblem: null }
            : selectionProblem(
                title,
                extra.modelSelection,
                extra.access ?? input.access ?? "read-only",
              );
      return {
        seat: extra.id,
        title,
        role: extra.role,
        included: true,
        modelSelection: extra.modelSelection ?? null,
        access: extra.access ?? input.access ?? ("read-only" as const),
        ownAccess: extra.access,
        // An added participant's model is always a person's own choice.
        picked: extra.modelSelection !== undefined,
        substitute: extra.substitute,
        duty: dutyOf(
          (input.team?.seats ?? [])
            .filter((seat) => seat.role === extra.role)
            .flatMap((seat) => seat.stages),
        ),
        orchestrator: false,
        extra: true,
        problem,
        providerProblem,
      };
    }),
  ];
  const selected = rows.filter((row) => row.included);
  const stale = Object.keys(input.choices ?? {}).some(
    (seat) => !teamRows.some((row) => row.seat === seat),
  );
  const problem =
    !input.team && !input.teamless
      ? "Choose a team for this conversation."
      : stale
        ? "The team's seats changed. Use Reset to team to refresh its participants."
        : selected.length < 2 || selected.length > 12
          ? "Choose between 2 and 12 participants."
          : (selected.find((row) => row.problem)?.problem ?? null);
  const limitedSeat = input.limitedSeat ?? input.team?.whenSeatLimited ?? "swap";
  const configuration: DeliveryOrchestrationConfig | null = problem
    ? null
    : {
        ...(input.critique && input.critique !== "first" ? { critique: input.critique } : {}),
        ...(limitedSeat !== "swap" ? { limitedSeat } : {}),
        ...(input.access ? { access: input.access } : {}),
        ...(input.callsTeam ? { team: input.callsTeam } : {}),
        participants: selected.flatMap((row) =>
          row.modelSelection
            ? [
                {
                  seat: row.seat,
                  role: row.role,
                  modelSelection: row.modelSelection,
                  ...(row.ownAccess ? { access: row.ownAccess } : {}),
                  ...(row.picked ? { picked: true } : {}),
                  ...(row.duty ? { duty: row.duty } : {}),
                  ...(row.substitute ? { substitute: row.substitute } : {}),
                },
              ]
            : [],
        ),
      };
  return { rows, configuration, problem, limitedSeat };
}

/**
 * Who receives the next message. A saved lineup is authoritative for a started
 * conversation; the draft and a held setup configure the first message only.
 */
export function decideOrchestrationForSend(input: {
  /**
   * The roster resolved from the persisted composer draft: `undefined` with no
   * draft, `null` for a draft whose roster has a problem and so makes no team.
   */
  readonly draftConfiguration: DeliveryOrchestrationConfig | null | undefined;
  /** What the held setup recorded when its attempt failed. */
  readonly heldOrchestration: DeliveryOrchestrationConfig | undefined;
  /** Who joins the conversation now, as saved on the server. */
  readonly lineup: DeliveryOrchestrationConfig | undefined;
}): {
  readonly source: "draft" | "held" | "lineup" | null;
  readonly orchestration: DeliveryOrchestrationConfig | null;
} {
  if (input.lineup !== undefined) return { orchestration: input.lineup, source: "lineup" };
  if (input.heldOrchestration !== undefined) {
    return { orchestration: input.heldOrchestration, source: "held" };
  }
  return {
    orchestration: input.draftConfiguration ?? null,
    // A draft with a problem is still the draft's to answer for: the send stops on it.
    source: input.draftConfiguration !== undefined ? "draft" : null,
  };
}

/**
 * What the model picker's Orchestrator entry stands for. A draft can start as a team chat. A
 * started conversation shows its team only while it has one: a single-model thread is not
 * turned into a team from the picker, so it shows its own provider and model.
 */
export function composerOrchestratorOffer(input: {
  readonly deliveryEnabled: boolean;
  readonly draft: boolean;
  /** Who joins the started conversation now, as the server reads it. */
  readonly startedLineup: unknown;
}): "draft-setup" | "started-lineup" | null {
  if (!input.deliveryEnabled) return null;
  if (input.draft) return "draft-setup";
  return input.startedLineup !== undefined ? "started-lineup" : null;
}
