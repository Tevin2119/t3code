import type { DeliveryCard } from "@t3tools/client-runtime/delivery/delivery";

/**
 * A part is reviewed as a part only while its whole is on this engine (`partOf.here`, which the
 * engine works out). Elsewhere it is decided as a task of its own.
 */
export const reviewedAsPart = (card: Pick<DeliveryCard, "partOf"> | null) =>
  card?.partOf?.here === true;
