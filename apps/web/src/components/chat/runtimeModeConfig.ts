import { type ServerProvider } from "@t3tools/contracts/server";
import { providerDefaultRuntimeMode } from "@t3tools/contracts/server";
import { providerRuntimeModeSupport } from "@t3tools/contracts/server";
import {
  managedRuntimeModeDenial,
  providerRuntimeModeLimitMessage,
} from "@t3tools/client-runtime/contract-labels";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ProviderRuntimeModeLimit } from "@t3tools/contracts/server";
import { mSource, msg, type Msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import {
  type LucideIcon,
  LockIcon,
  PenLineIcon,
  ShieldCheckIcon,
  ShieldOffIcon,
} from "lucide-react";

export const runtimeModeConfig: Record<
  RuntimeMode,
  { label: string | Msg; description: string; icon: LucideIcon }
> = {
  "approval-required": {
    label: msg({ context: "permission mode, agent asks before acting" })`Supervised`,
    description: msg("Ask before anything is written or changed. What only reads may run."),
    icon: LockIcon,
  },
  "auto-accept-edits": {
    label: msg("Auto-accept edits"),
    description: msg("Auto-approve edits, ask before other actions."),
    icon: PenLineIcon,
  },
  auto: {
    label: msg({ context: "permission mode, provider approves routine actions" })`Auto`,
    description: msg("Supported providers approve routine actions; others still ask."),
    icon: ShieldCheckIcon,
  },
  "full-access": {
    label: msg("Full access"),
    description: msg("Allow commands and edits without prompts."),
    // An open lock reads like a closed one at small sizes; a crossed shield does not.
    icon: ShieldOffIcon,
  },
};

export const runtimeModeOptions = Object.keys(runtimeModeConfig) as RuntimeMode[];

export type RuntimeModeSupport = ServerProvider["runtimeModes"];

/** What was seen of a mode that is offered on the chosen provider, where there is something to say. */
export function runtimeModeNote(
  support: RuntimeModeSupport,
  mode: RuntimeMode,
): string | undefined {
  const entry = support?.find((item) => item.mode === mode);
  return entry?.available ? entry.note : undefined;
}

/** Why the chosen provider cannot run in this mode, or undefined when it can. */
export function runtimeModeUnavailableReason(
  support: RuntimeModeSupport,
  mode: RuntimeMode,
): string | undefined {
  const entry = support?.find((item) => item.mode === mode);
  return entry && !entry.available
    ? (entry.reason ?? "This provider cannot run in this mode.")
    : undefined;
}

/**
 * The mode a thread or draft runs in. Only a single-model draft with no mode chosen takes a
 * single-mode provider's one mode: a mode the person chose, or a started thread's, is never
 * changed for them. It is refused instead, with `providerRuntimeModeRefusal`.
 */
export function providerThreadRuntimeMode(input: {
  readonly mode: RuntimeMode;
  readonly chosen: boolean;
  readonly provider: RuntimeModeReport | null | undefined;
  readonly multipleModelSelections: ReadonlyArray<unknown> | null;
}): RuntimeMode {
  return input.chosen ||
    (input.multipleModelSelections !== null && input.multipleModelSelections.length > 0)
    ? input.mode
    : providerDefaultRuntimeMode(input.mode, input.provider ?? undefined);
}

/**
 * Why the provider refuses `mode`, and the one mode it runs in when that is the way out. The turn
 * is refused; switching is the person's action.
 */
export function providerRuntimeModeRefusal(
  mode: RuntimeMode,
  provider: RuntimeModeReport | null | undefined,
): { readonly reason: string; readonly switchTo: RuntimeMode | undefined } | undefined {
  const entry = providerRuntimeModeSupport(provider ?? undefined).find(
    (item) => item.mode === mode,
  );
  if (entry === undefined || entry.available || entry.reason === undefined) return undefined;
  const only = providerDefaultRuntimeMode(mode, provider ?? undefined);
  return { reason: entry.reason, switchTo: only === mode ? undefined : only };
}

type RuntimeModeReport = Pick<ServerProvider, "runtimeModes" | "supportedRuntimeModes">;

/** The modes a provider supports (all when it reports none) and the mode a thread really runs in. */
export function resolveCompatibleRuntimeMode(
  runtimeMode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
) {
  const modes =
    supportedRuntimeModes && supportedRuntimeModes.length > 0
      ? runtimeModeOptions.filter((mode) => supportedRuntimeModes.includes(mode))
      : runtimeModeOptions;
  return { modes, mode: modes.includes(runtimeMode) ? runtimeMode : (modes[0] ?? runtimeMode) };
}

/**
 * The modes a draft's send can run in. A multi-model send gives every thread the draft's mode
 * and only that thread's provider narrows it, so the composer offers what any of them supports.
 */
export function draftSupportedRuntimeModes(
  activeProviderModes: ReadonlyArray<RuntimeMode> | undefined,
  multipleModelSelections: ReadonlyArray<{ readonly instanceId: string }> | null,
  providers: ReadonlyArray<{
    readonly instanceId: string;
    readonly supportedRuntimeModes?: ReadonlyArray<RuntimeMode> | undefined;
  }>,
) {
  if (multipleModelSelections === null || multipleModelSelections.length === 0) {
    return activeProviderModes;
  }
  const supported = multipleModelSelections.map(
    (selection) =>
      providers.find((provider) => provider.instanceId === selection.instanceId)
        ?.supportedRuntimeModes ?? [],
  );
  // A provider that reports no modes supports them all.
  if (supported.some((modes) => modes.length === 0)) return undefined;
  return runtimeModeOptions.filter((mode) => supported.some((modes) => modes.includes(mode)));
}

/**
 * The provider whose folder limits a draft's send is under: the one every thread it starts will
 * use. Selected models on different providers share none, so no one provider's limits apply.
 */
export function draftRuntimeModeLimitsInstance<InstanceId extends string>(
  activeInstanceId: InstanceId | undefined,
  multipleModelSelections: ReadonlyArray<{ readonly instanceId: InstanceId }> | null,
): InstanceId | undefined {
  const first = multipleModelSelections?.[0];
  if (multipleModelSelections === null || first === undefined) return activeInstanceId;
  return multipleModelSelections.every((selection) => selection.instanceId === first.instanceId)
    ? first.instanceId
    : undefined;
}

export function resolveRuntimeModeOption(
  mode: RuntimeMode,
  resolve: MessageResolver = mSource,
): {
  mode: RuntimeMode;
  label: string;
  description: string;
  icon: LucideIcon;
  disabledReason?: string;
} {
  const config = runtimeModeConfig[mode];
  return {
    mode,
    ...config,
    label: resolve(config.label),
    description: resolve(config.description),
  };
}

/** Why `mode` is unavailable under `managedPolicy`, or undefined when it is allowed. */
export function runtimeModeDenial(
  managedPolicy: ManagedPolicySummary | undefined,
  mode: RuntimeMode,
  resolve: MessageResolver = mSource,
) {
  const ceiling = managedPolicy?.limits?.maxRuntimeMode;
  if (ceiling === undefined || managedRuntimeModeDenial(managedPolicy, mode) === undefined) {
    return undefined;
  }
  return resolve(
    msg`${{ organization: managedPolicy!.organization }} limits threads to ${{ mode: resolve(runtimeModeConfig[ceiling].label) }}.`,
  );
}

/**
 * `limits` are modes the provider cannot run in the current folder. They stay listed, disabled
 * with the reason; a thread already in one keeps it and shows that reason as its description.
 */
export function resolveRuntimeModeOptions(
  modes: ReadonlyArray<RuntimeMode>,
  managedPolicy: ManagedPolicySummary | undefined,
  resolve: MessageResolver = mSource,
  limits?: ReadonlyArray<ProviderRuntimeModeLimit>,
) {
  return modes.map((mode) => {
    const option = resolveRuntimeModeOption(mode, resolve);
    const disabledReason =
      runtimeModeDenial(managedPolicy, mode, resolve) ??
      providerRuntimeModeLimitMessage(limits, mode, resolve);
    return disabledReason === undefined ? option : { ...option, disabledReason };
  });
}
