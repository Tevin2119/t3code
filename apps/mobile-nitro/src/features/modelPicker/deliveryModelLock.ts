import { useAtomValue } from "@effect/atom-react";
import {
  confirmedDeliveryBinding,
  deliveryModelDisabledReason,
} from "@t3tools/client-runtime/delivery-model-lock";
import type { DeliveryThreadBinding, DeliveryThreadState } from "@t3tools/contracts/delivery";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import { type M, msg } from "gt-i18n";

import { deliveryEnvironment, emptyDeliveryBindingAtom } from "../../state/delivery.ts";
import type { ModelOption } from "./modelOptions.ts";

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/** The thread's team binding query; the picker reads it again when a model is picked. */
export function deliveryBindingQuery(ref: ThreadRef | null) {
  return ref
    ? deliveryEnvironment.threadBinding({
        environmentId: ref.environmentId,
        input: { threadId: ref.threadId },
      })
    : null;
}

/**
 * Why a pick on `driver` is refused, from the binding as the server reports it now. Before the
 * first answer the thread may be a team's, so the pick waits; a failed read (an older server)
 * locks nothing, as apps/mobile's confirmed binding does.
 */
export function deliveryPickRefusal<E>(
  result: AsyncResult.AsyncResult<DeliveryThreadState, E>,
  threadId: ThreadId,
  driver: string,
  resolve: M,
): string | null {
  if (result._tag === "Initial") return resolve(msg("Try again in a moment."));
  return deliveryModelDisabledReason(confirmedDeliveryBinding(result, threadId), driver);
}

/** The team a thread belongs to, once the server confirms it; null for every other thread. */
export function useDeliveryModelBinding(ref: ThreadRef | null): DeliveryThreadBinding | null {
  return useAtomValue(
    ref
      ? deliveryEnvironment.modelBinding({
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId },
        })
      : emptyDeliveryBindingAtom,
  );
}

// Options arrays are cached per config, so the locked copy is cached per array and binding.
const lockedOptionsCache = new WeakMap<
  ReadonlyArray<ModelOption>,
  Map<string, ReadonlyArray<ModelOption>>
>();

/**
 * apps/mobile's team model lock: in a team thread, every harness other than the seat's own is
 * listed, with the reason it cannot be picked. Other threads get `options` unchanged.
 */
export function withDeliveryModelLock(
  options: ReadonlyArray<ModelOption>,
  binding: DeliveryThreadBinding | null,
): ReadonlyArray<ModelOption> {
  if (binding === null) return options;
  let byBinding = lockedOptionsCache.get(options);
  if (!byBinding) {
    byBinding = new Map();
    lockedOptionsCache.set(options, byBinding);
  }
  const key = JSON.stringify(binding);
  let locked = byBinding.get(key);
  if (!locked) {
    locked = options.map((option) => {
      const disabledReason = deliveryModelDisabledReason(binding, option.driver);
      return disabledReason ? { ...option, disabledReason } : option;
    });
    byBinding.set(key, locked);
  }
  return locked;
}
