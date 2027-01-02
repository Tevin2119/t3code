import type { DeliveryResponse } from "@t3tools/contracts/delivery";
import * as AsyncResult from "effect/reactivity/AsyncResult";

/** A delivery read's answer: its body and when the server read the engine. */
export function deliveryReadValue<E>(result: AsyncResult.AsyncResult<DeliveryResponse, E>): {
  readonly body: unknown;
  readonly readAt: string | null;
} {
  const value = AsyncResult.getOrElse(result, () => null);
  return { body: value?.body ?? null, readAt: value?.readAt ?? null };
}
