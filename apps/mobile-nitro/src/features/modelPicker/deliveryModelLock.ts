import { useAtomValue } from "@effect/atom-react";
import { deliveryModelDisabledReason } from "@t3tools/client-runtime/delivery-model-lock";
import type { DeliveryThreadBinding, EnvironmentId, ThreadId } from "@t3tools/contracts";

import { deliveryEnvironment, emptyDeliveryBindingAtom } from "../../state/delivery.ts";
import type { ModelOption } from "./modelOptions.ts";

/** The team a thread belongs to, once the server confirms it; null for every other thread. */
export function useDeliveryModelBinding(
  ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null,
): DeliveryThreadBinding | null {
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
