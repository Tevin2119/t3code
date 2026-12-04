import {
  ProviderDriverKind,
  type ProviderApprovalOption,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { ProviderAdapterRuntimeModeUnsupportedError } from "@t3tools/provider-core/server/ProviderAdapter";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Options,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { applyAcpSessionOption } from "./acp/AcpSessionOption.ts";
import { resolveHermesAcpModelId } from "./acp/HermesAcpSupport.ts";
import { resolveKimiAcpModelId } from "./acp/KimiAcpSupport.ts";
import {
  DEEPSEEK_DEFAULT_REASONING,
  DEEPSEEK_MODEL_CONFIG_ID,
  resolveDeepSeekAcpModelId,
} from "./acp/DeepSeekAcpSupport.ts";
import {
  HERMES_RUNTIME_MODES,
  KIMI_RUNTIME_MODES,
  DEEPSEEK_RUNTIME_MODES,
  runtimeModeProblem,
} from "@t3tools/provider-core/server/runtimeModeSupport";

export interface ForkAcpAdapterOptions extends Omit<AcpAdapterV2Options, "flavor"> {
  readonly instanceId: ProviderInstanceId;
  readonly makeRuntime: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly turnEnd?: (
    sessionId: string,
    before: number,
  ) => Effect.Effect<{ readonly endedWell: boolean; readonly why: string | undefined }>;
  readonly countTurnEnds?: (sessionId: string) => Effect.Effect<number>;
}

export function withNativeTurnReceipt(
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  options: Pick<ForkAcpAdapterOptions, "turnEnd" | "countTurnEnds">,
): AcpSessionRuntime.AcpSessionRuntime["Service"] {
  if (!options.turnEnd) return runtime;
  let sessionId: string | undefined;
  return {
    ...runtime,
    start: () =>
      runtime.start().pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            sessionId = result.sessionId;
          }),
        ),
      ),
    prompt: Effect.fn("prompt")(function* (payload, promptOptions) {
      const before =
        sessionId && options.countTurnEnds ? yield* options.countTurnEnds(sessionId) : 0;
      const result = yield* runtime.prompt(payload, promptOptions);
      if (result.stopReason === "end_turn" && sessionId && options.turnEnd) {
        const end = yield* options.turnEnd(sessionId, before);
        if (!end.endedWell)
          return yield* new EffectAcpErrors.AcpTransportError({
            detail: "The harness reported no successful native turn receipt.",
            cause: end,
          });
      }
      return result;
    }),
  };
}

function forkApprovalOptions(
  request: EffectAcpSchema.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> {
  const has = (kind: EffectAcpSchema.PermissionOption["kind"]) =>
    request.options.some((option) => option.kind === kind && option.optionId.trim());
  return [
    ...(has("allow_once") ? [{ decision: "accept" as const, label: "Allow once" }] : []),
    ...(has("allow_always")
      ? [{ decision: "acceptForSession" as const, label: "Allow for this thread" }]
      : []),
    ...(has("reject_once") ? [{ decision: "decline" as const, label: "Deny" }] : []),
    { decision: "cancel", label: "Cancel" },
  ];
}

type ForkModelSelectionInput = Parameters<
  NonNullable<Parameters<typeof makeAcpAdapterV2>[0]["flavor"]["applyModelSelection"]>
>[0];

/** Sets the picked model and reasoning option on a fork harness's session. */
export const forkModelSelection = (kind: "hermes" | "kimi" | "deepseek") =>
  Effect.fn("applyModelSelection")(function* (input: ForkModelSelectionInput) {
    const selected =
      kind === "hermes"
        ? resolveHermesAcpModelId(input.modelSelection.model)
        : kind === "kimi"
          ? resolveKimiAcpModelId(input.modelSelection.model)
          : resolveDeepSeekAcpModelId(input.modelSelection.model);
    if (selected) {
      if (kind === "deepseek")
        yield* input.runtime.setConfigOption(DEEPSEEK_MODEL_CONFIG_ID, selected);
      // A session already on the model is left alone: Hermes refuses to switch to some names
      // it starts on itself, and that refusal would keep the session from opening.
      else if (input.startResult.sessionSetupResult.models?.currentModelId !== selected)
        yield* input.runtime.setSessionModel(selected);
    }
    // Hermes and DeepSeek both name the option `reasoning_effort`.
    const option = kind === "kimi" ? "thinking" : "reasoning_effort";
    const picked = getModelSelectionStringOptionValue(input.modelSelection, option);
    // A level nobody picked is asked for, not required: a model may not offer it.
    const chosen = picked ?? (kind === "deepseek" ? DEEPSEEK_DEFAULT_REASONING : undefined);
    const result = yield* applyAcpSessionOption(input.runtime, option, chosen);
    // Kimi 2.7 replaced its On switch with levels and always thinks, so a saved On that
    // the session no longer offers asks for the harness default.
    const retiredOn = kind === "kimi" && chosen === "on" && !result.offered.includes("on");
    if (picked && picked !== "harness-default" && !result.applied && !retiredOn)
      return yield* new EffectAcpErrors.AcpTransportError({
        detail: "The harness did not apply the requested reasoning option.",
        cause: result,
      });
    return selected;
  });

/** Keep native failure receipts and permission limits while sharing the V2 ACP lifecycle. */
export function makeForkAcpAdapter(
  kind: "hermes" | "kimi" | "deepseek",
  options: ForkAcpAdapterOptions,
) {
  const support =
    kind === "hermes"
      ? HERMES_RUNTIME_MODES
      : kind === "kimi"
        ? KIMI_RUNTIME_MODES
        : DEEPSEEK_RUNTIME_MODES;
  return makeAcpAdapterV2({
    ...options,
    flavor: {
      driver: ProviderDriverKind.make(kind),
      capabilities: {
        ...AcpProviderCapabilitiesV2,
        sessions: { ...AcpProviderCapabilitiesV2.sessions, supportsModelSwitchInSession: true },
        threads: { ...AcpProviderCapabilitiesV2.threads, canRollbackThread: false },
        tools: { ...AcpProviderCapabilitiesV2.tools, supportsMcpTools: true },
      },
      approvalOptions: forkApprovalOptions,
      resolveModelId: (selection) =>
        kind === "hermes"
          ? resolveHermesAcpModelId(selection.model)
          : kind === "kimi"
            ? resolveKimiAcpModelId(selection.model)
            : resolveDeepSeekAcpModelId(selection.model),
      applyModelSelection: forkModelSelection(kind),
      makeRuntime: Effect.fn("makeRuntime")(function* (input) {
        const problem = runtimeModeProblem(support, input.runtimePolicy.runtimeMode);
        if (problem)
          return yield* new ProviderAdapterRuntimeModeUnsupportedError({
            driver: ProviderDriverKind.make(kind),
            runtimeMode: input.runtimePolicy.runtimeMode,
            reason: problem,
          });
        const runtime = yield* options.makeRuntime(input);
        return withNativeTurnReceipt(runtime, options);
      }),
    },
  });
}
