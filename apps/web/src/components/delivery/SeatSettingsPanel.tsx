import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { buildProviderOptionSelectionsFromDescriptors } from "@t3tools/shared/model";
import { T } from "gt-react";
import { RotateCcwIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import {
  moveSeat,
  seatIsOn,
  seatSources,
  seatOfferFor,
  type SeatChoice,
  type SeatSettings,
} from "@t3tools/client-runtime/delivery/delivery";
import {
  entriesForSeat,
  entryForHarness,
  harnessLabel,
  harnessOfDriver,
  seatValues,
  modelsForSeat,
  seatReasoningPicked,
  HARNESS_DEFAULT_MODEL,
  REASONING_OPTION_BY_DRIVER,
} from "../../lib/deliverySeats";
import { cn } from "../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  defaultModelOfProviderInstanceEntry,
  deriveProviderInstanceEntries,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { HarnessTile } from "./OrchestratorSeatGlyphs";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { getTraitsSectionVisibility, TraitsPicker } from "../chat/TraitsPicker";
import type { ModelEsque } from "../chat/providerIconUtils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const TEAM_DEFAULT = "__team__";

/** A setting that cannot be changed for this seat, with the reason on hover. */
function Fixed(props: { readonly value: string; readonly why: string }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="text-xs text-muted-foreground" tabIndex={0} />}>
        {props.value}
      </TooltipTrigger>
      <TooltipPopup side="top">{props.why}</TooltipPopup>
    </Tooltip>
  );
}

function Choice(props: {
  readonly label: string;
  readonly value: string | null;
  readonly baseValue: string | null;
  readonly baseLabel: string;
  readonly options: ReadonlyArray<string>;
  readonly why: string | null;
  readonly kind: "Reasoning" | "Access";
  readonly onChange: (value: string) => void;
}) {
  if (props.options.length <= 1) {
    return (
      <Fixed
        value={`${props.kind}: ${props.value ?? props.baseValue ?? props.options[0] ?? "managed by harness"}`}
        why={props.why ?? "This harness takes one setting only."}
      />
    );
  }
  return (
    <Select
      items={[
        {
          value: TEAM_DEFAULT,
          label: `${props.baseLabel}${props.baseValue ? `: ${props.baseValue}` : ""}`,
        },
        ...props.options.map((option) => ({ value: option, label: option })),
      ]}
      value={props.value ?? TEAM_DEFAULT}
      onValueChange={(value) => props.onChange(value === TEAM_DEFAULT ? "" : String(value))}
    >
      <SelectTrigger aria-label={props.label} size="compact" variant="ghost" className="w-auto">
        <SelectValue>
          {props.kind}:{" "}
          {props.value ?? (
            <span className="text-muted-foreground">
              {props.baseLabel}
              {props.baseValue ? `: ${props.baseValue}` : ""}
            </span>
          )}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        <SelectItem value={TEAM_DEFAULT}>
          {props.baseLabel}
          {props.baseValue ? `: ${props.baseValue}` : ""}
        </SelectItem>
        {props.options.map((option) => (
          <SelectItem key={option} value={option}>
            {option}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/** The harnesses and models of this environment, as the composer's own picker has them. */
export function useSeatCatalog(environmentId: EnvironmentId | null) {
  const providersByEnvironment = useEnvironmentProviders();
  const settings = useEnvironmentSettings((environmentId ?? "") as EnvironmentId);
  const providers =
    (environmentId === null ? undefined : providersByEnvironment.get(environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const entries = sortProviderInstanceEntries(
    applyProviderInstanceSettings(deriveProviderInstanceEntries(providers), settings, null),
  ).filter((entry) => harnessOfDriver(entry.driverKind) !== null);
  return { entries, providers, options: getCustomModelOptionsByInstance(settings, providers) };
}

/**
 * The seats of a team: which take part, and what each runs on. A seat keeps
 * its role. It is switched on or off, and the harness, the model, the
 * reasoning and the access it runs with are chosen. What is left alone runs
 * as the team default. A seat that is off keeps what is set for it.
 */
export function SeatSettingsPanel(props: {
  readonly environmentId: EnvironmentId | null;
  readonly settings: ReadonlyArray<SeatSettings>;
  readonly chosen: Readonly<Record<string, SeatChoice>>;
  /**
   * `task`: the choices are laid over the team default. `defaults`: they are
   * the team default, laid over what the team's definition says.
   */
  readonly over?: "task" | "defaults";
  /** Omitted once the workflow has started: the settings are then a record. */
  readonly onChange?: ((seat: string, choice: SeatChoice) => void) | undefined;
  /** Shares of the builds, shown beside the seats that build. */
  readonly shares?: Readonly<Record<string, number>> | undefined;
  /** Seats the chosen flow would use. The others are on, and the flow has no part for them. */
  readonly taking?: ReadonlyArray<string> | undefined;
  /** Only the switches: what each seat runs on is set somewhere else. */
  readonly switchesOnly?: boolean;
  /** More to set for a seat, shown under it: its fallbacks. */
  readonly renderExtra?: ((item: SeatSettings) => ReactNode) | undefined;
}) {
  const catalog = useSeatCatalog(props.environmentId);
  const locked = props.onChange === undefined;
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders);
  const refreshing = useRef(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const refreshModels = async () => {
    if (!props.environmentId || refreshing.current) return;
    refreshing.current = true;
    setIsRefreshing(true);
    await refreshProviders({
      environmentId: props.environmentId,
      input: { refreshModels: true },
    }).finally(() => {
      refreshing.current = false;
      setIsRefreshing(false);
    });
  };
  const over = props.over ?? "task";
  const base = over === "task" ? "now" : "defined";
  const baseLabel = over === "task" ? "Team default" : "As defined";
  const enabledSeats = props.settings.filter((item) =>
    locked ? item.effective.active !== "off" : seatIsOn(item, props.chosen[item.seat] ?? {}, base),
  );
  const usedByFlow = enabledSeats.filter((item) => props.taking?.includes(item.seat)).length;

  return (
    <div className="flex flex-col gap-1" data-delivery-seat-settings>
      <p className="text-2xs text-muted-foreground" data-delivery-seats-on>
        {enabledSeats.length} of {props.settings.length} seats enabled
        {props.taking ? ` · ${usedByFlow} used by this flow` : ""}
      </p>
      {!locked && !props.switchesOnly ? (
        <div className="self-start">
          <Button
            size="xs"
            variant="ghost"
            disabled={isRefreshing || !props.environmentId}
            onClick={() => void refreshModels()}
          >
            {isRefreshing ? "Refreshing models…" : "Refresh models"}
          </Button>
        </div>
      ) : null}
      {!props.switchesOnly && !locked ? (
        <p className="text-2xs text-muted-foreground" data-seat-engine-limits>
          <T>
            Each seat saves its model and reasoning level. The context window is shown from the
            model and is not saved: the engine's seat settings have no context-window field yet. A
            reasoning level the harness or model refuses is rejected when you save, with the
            engine's reason.
          </T>
        </p>
      ) : null}
      <div className="flex flex-col divide-y divide-border">
        {props.settings.map((item) => {
          const from = item[base];
          const chosen = locked ? {} : (props.chosen[item.seat] ?? {});
          const values = locked ? item.effective : seatValues(from, chosen);
          const isOn = values.active !== "off";
          const offer = locked ? item.may : seatOfferFor({ ...item, now: from }, chosen);
          const entries = entriesForSeat(catalog.entries, item);
          const entry = entryForHarness(catalog.entries, values.harness);
          // Whether the seat is on is not a setting of what it runs on.
          const { active: _active, ...runsOn } = chosen;
          const changed = Object.keys(runsOn).length > 0;
          const share = props.shares?.[item.seat];
          const idle = isOn && props.taking !== undefined && !props.taking.includes(item.seat);
          const options = new Map<ProviderInstanceId, ReadonlyArray<ModelEsque>>(
            entries.map((candidate) => {
              const listed = catalog.options.get(candidate.instanceId) ?? [];
              // The models the team names for the seat belong to the harness it is defined on.
              return [
                candidate.instanceId,
                modelsForSeat(
                  listed,
                  { ...item, now: from },
                  harnessOfDriver(candidate.driverKind)!,
                ),
              ];
            }),
          );
          const selectedModel =
            (entry ? options.get(entry.instanceId) : [])?.find(
              (model) => model.slug === values.model,
            ) ?? (values.model ? { slug: values.model, name: values.model } : null);
          const set = (choice: SeatChoice) => props.onChange?.(item.seat, choice);
          // Reasoning is picked from the model's own levels, as the team chat's participants do.
          // The engine saves the reasoning level only, under the option the harness reads it as.
          const reasoningOption = entry ? REASONING_OPTION_BY_DRIVER[entry.driverKind] : undefined;
          const traitsModel =
            values.model ?? (entry ? defaultModelOfProviderInstanceEntry(entry) : undefined);
          const traitsOptions =
            reasoningOption && values.reasoning
              ? [{ id: reasoningOption, value: values.reasoning }]
              : [];
          const traits =
            !locked && entry && reasoningOption && traitsModel && offer.reasoning.length > 0
              ? { entry, option: reasoningOption, model: traitsModel }
              : null;

          return (
            <div
              key={item.seat}
              className={cn("flex flex-col gap-1 py-2 first:pt-0 last:pb-0", !isOn && "opacity-60")}
              data-seat={item.seat}
              data-seat-on={isOn ? "true" : "false"}
            >
              <div className="flex items-center gap-2">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Switch
                        aria-label={`${item.title} takes part`}
                        checked={isOn}
                        disabled={locked}
                        onCheckedChange={(next) => {
                          const wanted = next ? "on" : "off";
                          // Back to what it is set to is no choice at all.
                          set({
                            ...chosen,
                            active: wanted === (from.active ?? "on") ? "" : wanted,
                          });
                        }}
                        data-seat-switch
                      />
                    }
                  />
                  <TooltipPopup side="top">
                    {isOn
                      ? `${item.title} is enabled. The selected flow decides whether it receives work. Switched off, its settings are retained.`
                      : `${item.title} is switched off. It keeps what is set for it and is asked nothing.`}
                  </TooltipPopup>
                </Tooltip>
                <HarnessTile entry={entry ?? null} model={selectedModel} />
                <span className="min-w-0 flex-1 text-xs">
                  <span className="font-medium">{item.title}</span>
                  <span className="text-muted-foreground">
                    {" "}
                    · {item.duties.length > 0 ? item.duties.join(", ") : item.role}
                    {share !== undefined ? ` · ${share}% of the builds` : ""}
                  </span>
                </span>
                {idle ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Badge size="sm" variant="outline" className="shrink-0" tabIndex={0} />
                      }
                    >
                      Enabled; unused in this flow
                    </TooltipTrigger>
                    <TooltipPopup side="top">
                      The flow that is chosen has no part for what this seat does. It is asked
                      nothing in it, on or off.
                    </TooltipPopup>
                  </Tooltip>
                ) : null}
                {props.switchesOnly ? null : locked ? null : changed ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={`Put ${item.title} back to ${baseLabel.toLowerCase()}`}
                          onClick={() => set(chosen.active ? { active: chosen.active } : {})}
                        />
                      }
                    >
                      <RotateCcwIcon />
                    </TooltipTrigger>
                    <TooltipPopup side="top">Back to {baseLabel.toLowerCase()}</TooltipPopup>
                  </Tooltip>
                ) : (
                  <Badge size="sm" variant="outline" className="shrink-0 ">
                    {baseLabel}
                  </Badge>
                )}
              </div>

              {props.switchesOnly ? (
                <p className="pl-10 text-2xs text-muted-foreground" data-seat-runs-on>
                  {harnessLabel(values.harness)}, {values.model ?? "its own model"}
                  {values.reasoning ? `, ${values.reasoning}` : ""}
                  {values.access && values.access !== "full" ? `, ${values.access}` : ""}
                </p>
              ) : (
                <div className="flex flex-wrap items-center gap-x-1 gap-y-1 pl-10">
                  {locked ? (
                    <span className="text-xs" data-seat-runs-on>
                      {harnessLabel(values.harness)}, {values.model ?? "its own model"}
                    </span>
                  ) : entry ? (
                    <ProviderModelPicker
                      environmentId={props.environmentId}
                      activeInstanceId={entry.instanceId}
                      model={offer.model ? (values.model ?? "") : HARNESS_DEFAULT_MODEL}
                      lockedProvider={null}
                      instanceEntries={entries}
                      modelOptionsByInstance={options}
                      size="xs"
                      triggerAriaLabel={`Harness and model for ${item.title}`}
                      {...(offer.model
                        ? {}
                        : { triggerLabel: `${harnessLabel(values.harness)}, its own model` })}
                      getModelDisabledReason={(instanceId, model) => {
                        const candidate = entries.find((entry) => entry.instanceId === instanceId);
                        const harness = candidate ? harnessOfDriver(candidate.driverKind) : null;
                        return harness &&
                          model !== HARNESS_DEFAULT_MODEL &&
                          !seatOfferFor({ ...item, now: from }, { harness }).model
                          ? "The delivery engine uses this harness's configured model. Model overrides are not supported here."
                          : null;
                      }}
                      onInstanceModelChange={(instanceId, model) => {
                        const picked = entries.find(
                          (candidate) => candidate.instanceId === instanceId,
                        );
                        const harness = picked ? harnessOfDriver(picked.driverKind) : null;
                        if (!harness) return;
                        // Picking what the seat already runs on by default is no choice at all.
                        if (harness === from.harness && model === from.model) {
                          const { harness: _harness, model: _model, ...rest } = chosen;
                          set(rest);
                          return;
                        }
                        set(
                          moveSeat({ ...item, now: from }, chosen, {
                            harness,
                            model: model === HARNESS_DEFAULT_MODEL ? null : model,
                          }),
                        );
                      }}
                    />
                  ) : (
                    <Fixed
                      value={`${harnessLabel(values.harness)}, ${values.model ?? "its own model"}`}
                      why="This harness is not set up in T3 Code on this environment, so it cannot be chosen from here. The engine still runs the seat on it."
                    />
                  )}

                  {traits ? (
                    <span className="flex" data-seat-traits={item.seat}>
                      <TraitsPicker
                        provider={traits.entry.driverKind}
                        instanceId={traits.entry.instanceId}
                        models={traits.entry.models}
                        model={traits.model}
                        modelOptions={traitsOptions}
                        allowPromptInjectedEffort={false}
                        disabled={!traits.entry.isAvailable}
                        size="xs"
                        onModelOptionsChange={(next) => {
                          const shown = buildProviderOptionSelectionsFromDescriptors(
                            getTraitsSectionVisibility({
                              provider: traits.entry.driverKind,
                              models: traits.entry.models,
                              model: traits.model,
                              modelOptions: traitsOptions,
                              allowPromptInjectedEffort: false,
                            }).descriptors,
                          );
                          const picked = seatReasoningPicked(traits.option, shown, next);
                          // A context window or another option is not saved for a seat.
                          if (picked === null) return;
                          const inherited = chosen.harness ? null : from.reasoning;
                          // Picking what the seat already runs on by default is no choice at all.
                          set({ ...chosen, reasoning: picked === inherited ? "" : picked });
                        }}
                      />
                    </span>
                  ) : (
                    <Choice
                      kind="Reasoning"
                      label={`Reasoning for ${item.title}`}
                      value={locked ? values.reasoning : (chosen.reasoning ?? null)}
                      baseValue={locked ? values.reasoning : chosen.harness ? null : from.reasoning}
                      baseLabel={locked ? "Reasoning" : baseLabel}
                      options={locked ? [] : offer.reasoning}
                      why={
                        locked
                          ? "Set when the workflow started."
                          : (item.why.reasoning ??
                            `${harnessLabel(values.harness)} takes no reasoning setting from outside.`)
                      }
                      onChange={(value) => set({ ...chosen, reasoning: value })}
                    />
                  )}
                  <Choice
                    kind="Access"
                    label={`Access for ${item.title}`}
                    value={locked ? values.access : (chosen.access ?? null)}
                    baseValue={
                      locked
                        ? values.access
                        : chosen.harness
                          ? (offer.access[0] ?? null)
                          : from.access
                    }
                    baseLabel={locked ? "Access" : baseLabel}
                    options={locked ? [] : offer.access}
                    why={
                      locked
                        ? "Set when the workflow started."
                        : (item.why.access ??
                          `${harnessLabel(values.harness)} runs with full access only.`)
                    }
                    onChange={(value) => set({ ...chosen, access: value })}
                  />
                </div>
              )}
              {!locked && !props.switchesOnly && values.reasoning ? (
                <p className="pl-10 text-xs text-warning" role="status">
                  If this seat runs as a native build, its reasoning level ({values.reasoning})
                  prevents it from starting, including when inherited from the team. Native builds
                  require no reasoning level, an explicit model and full access. Other execution
                  paths keep their harness-specific settings.
                </p>
              ) : null}
              {!locked &&
              !props.switchesOnly &&
              entry &&
              (!entry.enabled ||
                !entry.installed ||
                !entry.isAvailable ||
                selectedModel?.isUnavailable) ? (
                <p role="status" className="pl-10 text-xs text-warning">
                  {entry.displayName}:{" "}
                  {selectedModel?.isUnavailable
                    ? "the selected model is unavailable"
                    : "not ready in this environment"}
                  . Refresh models or choose an available provider before starting native work.
                </p>
              ) : null}
              {over === "task" && !locked && seatSources(item).length > 0 ? (
                <p className="pl-10 text-2xs text-muted-foreground" data-seat-source>
                  {baseLabel} set by {seatSources(item).join(" and ")}
                </p>
              ) : null}
              {props.renderExtra && !props.switchesOnly ? (
                <div className="pl-10">{props.renderExtra(item)}</div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
