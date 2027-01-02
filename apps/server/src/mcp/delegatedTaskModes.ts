import { type ServerProviderRuntimeModeSupport } from "@t3tools/contracts/server";
import { availableRuntimeModes } from "@t3tools/contracts/server";
import { providerDefaultRuntimeMode } from "@t3tools/contracts/server";
import { providerRuntimeModeSupport } from "@t3tools/contracts/server";
import type { ProviderOptionDescriptor, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpInteractionMode,
  type OrchestratorMcpRuntimeMode,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ACP_SESSION_MODE_OPTION_ID } from "@t3tools/provider-acp/server/sessionConfig";
import { SLASH_COMMAND_PATTERN } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";

/** How much a runtime mode allows, narrowest first. */
export function runtimeModeRank(mode: RuntimeMode): number {
  switch (mode) {
    case "approval-required":
      return 0;
    case "auto-accept-edits":
      return 1;
    case "auto":
      return 2;
    case "full-access":
      return 3;
  }
}

/** How much an interaction mode allows: plan, then default. */
export function interactionModeRank(mode: ProviderInteractionMode): number {
  return mode === "plan" ? 0 : 1;
}

/**
 * The mode a child runs at: the one asked for, never broader than `limit`, the caller's own.
 * An inherited mode the target provider cannot run steps down to the broadest one it can, or,
 * for a provider that runs in one mode only, takes that mode within `limit`. An explicitly
 * requested one is refused with the provider's reason instead.
 */
export function resolveRuntimeMode(
  parentMode: RuntimeMode,
  requested: OrchestratorMcpRuntimeMode | undefined,
  target?: {
    readonly modelSelection: ModelSelection;
    readonly supportedRuntimeModes?: ReadonlyArray<RuntimeMode> | undefined;
    readonly runtimeModes?: ReadonlyArray<ServerProviderRuntimeModeSupport> | undefined;
  },
  limit: RuntimeMode = parentMode,
): Effect.Effect<RuntimeMode, OrchestratorMcpFailure> {
  const inherited = requested === undefined || requested === "inherit";
  const resolved = inherited ? parentMode : requested;
  if (runtimeModeRank(resolved) > runtimeModeRank(limit)) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "runtime_mode_escalation_denied",
        message: `Child runtime mode ${resolved} is broader than parent mode ${limit}.`,
      }),
    );
  }
  if (target === undefined) return Effect.succeed(resolved);
  const support = providerRuntimeModeSupport(target);
  const available = availableRuntimeModes(target);
  if (available.includes(resolved)) return Effect.succeed(resolved);
  const provider = target.modelSelection.instanceId;
  if (!inherited) {
    const reason = support.find((item) => item.mode === resolved)?.reason;
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Provider ${provider} cannot run in runtime mode ${resolved}${reason ? `: ${reason}` : "."} ${available.length === 0 ? "It runs in no mode here; pick another provider." : `Use one of: ${available.join(", ")}.`}`,
      }),
    );
  }
  const steppedDown = available
    .filter((mode) => runtimeModeRank(mode) <= runtimeModeRank(resolved))
    .toSorted((left, right) => runtimeModeRank(right) - runtimeModeRank(left))[0];
  if (steppedDown !== undefined) return Effect.succeed(steppedDown);
  const only = providerDefaultRuntimeMode(resolved, target);
  if (only !== resolved && runtimeModeRank(only) <= runtimeModeRank(limit)) {
    return Effect.succeed(only);
  }
  return Effect.fail(
    available.length === 0
      ? new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Provider ${provider} cannot run in any runtime mode here. Pick another provider.`,
        })
      : new OrchestratorMcpFailure({
          code: "runtime_mode_escalation_denied",
          message: `Provider ${provider} runs only in ${available.join(", ")}, which is broader than your runtime mode ${limit}. Pick another provider, or ask the user to raise this thread's mode.`,
        }),
  );
}

/** The same, for interaction modes. */
export function resolveInteractionMode(
  parentMode: ProviderInteractionMode,
  requested: OrchestratorMcpInteractionMode | undefined,
): Effect.Effect<ProviderInteractionMode, OrchestratorMcpFailure> {
  const resolved = requested === undefined || requested === "inherit" ? parentMode : requested;
  return interactionModeRank(resolved) > interactionModeRank(parentMode)
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "interaction_mode_escalation_denied",
          message: `Child interaction mode ${resolved} is broader than parent mode ${parentMode}.`,
        }),
      )
    : Effect.succeed(resolved);
}

/** True for the option that sets an agent's own session mode. */
const isAgentModePick = (
  selection: ProviderOptionSelection,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
) =>
  // The adapter applies the synthetic mode id whether or not the probe advertised it.
  selection.id === ACP_SESSION_MODE_OPTION_ID ||
  descriptors.some((descriptor) => descriptor.id === selection.id && descriptor.role === "mode");

/**
 * An agent's own session mode can skip the approvals a runtime mode asks for, and T3 cannot rank
 * it against one. So only a full-access caller may pick one. `held` is the selection the caller
 * already runs with or the thread already has; repeating it grants nothing new.
 */
export function refuseAgentModePick(input: {
  readonly callerRuntimeMode: RuntimeMode;
  readonly picked: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly held: ReadonlyArray<ProviderOptionSelection> | undefined;
}): Effect.Effect<void, OrchestratorMcpFailure> {
  if (input.callerRuntimeMode === "full-access") return Effect.void;
  const pick = input.picked?.find(
    (selection) =>
      isAgentModePick(selection, input.descriptors) &&
      !input.held?.some((held) => held.id === selection.id && held.value === selection.value),
  );
  return pick === undefined
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "runtime_mode_escalation_denied",
          message: `Option ${pick.id} sets the agent's own mode, which T3 cannot hold to ${input.callerRuntimeMode}. Only a full-access caller may set it; leave it out.`,
        }),
      );
}

/** `options` without the agent's own mode, for work that starts where only full access may pick one. */
export const withoutAgentModePicks = (
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ProviderOptionSelection> | undefined =>
  options?.filter((selection) => !isAgentModePick(selection, descriptors));

/** Every option a provider instance advertises, across its models. */
export const providerOptionDescriptors = (
  provider:
    | {
        readonly models: ReadonlyArray<{
          readonly capabilities?:
            | { readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor> | undefined }
            | null
            | undefined;
        }>;
      }
    | undefined,
): ReadonlyArray<ProviderOptionDescriptor> =>
  provider?.models.flatMap((model) => model.capabilities?.optionDescriptors ?? []) ?? [];

/** The task as its child receives it, with the role the caller asked for. */
export function taskPrompt(input: OrchestratorMcpDelegateTaskInput): string {
  // Providers run a native slash command only when the prompt starts with one.
  return input.role === undefined ||
    input.role === "general" ||
    SLASH_COMMAND_PATTERN.test(input.task.trimStart())
    ? input.task
    : `Act as the ${input.role} sub-agent for this task.\n\n${input.task}`;
}

export function taskReplayConflict() {
  return new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "This clientRequestId was already used for a different task. Use a new clientRequestId.",
  });
}
