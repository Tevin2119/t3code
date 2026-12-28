import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

const PREVIEW_MS = 15 * 60 * 1_000;
const PREVIEWS_MAX = 100;

export const makeDeliveryPreviews = Effect.fn("DeliveryPreviews.make")(function* <A, E>(
  invalid: (message: string) => E,
) {
  const random = yield* SecureRandom.SecureRandom;
  const previews = new Map<string, { binding: string; snapshot: A; expires: number }>();

  const preview = Effect.fn("DeliveryPreviews.preview")(function* (binding: string, snapshot: A) {
    const token = `dry-${yield* random.uuidV4().pipe(Effect.orDie)}`;
    const now = yield* Clock.currentTimeMillis;
    for (const [id, held] of previews) if (held.expires <= now) previews.delete(id);
    while (previews.size >= PREVIEWS_MAX) previews.delete(previews.keys().next().value!);
    previews.set(token, { binding, snapshot, expires: now + PREVIEW_MS });
    return token;
  });

  const confirmed = Effect.fn("DeliveryPreviews.confirmed")(function* (
    token: string | undefined,
    binding: string,
  ) {
    if (token === undefined)
      return yield* Effect.fail(invalid("`confirm` needs the `dryRunToken` of this dry run."));
    const held = previews.get(token);
    previews.delete(token);
    if (held === undefined || held.expires <= (yield* Clock.currentTimeMillis))
      return yield* Effect.fail(
        invalid("This dry run is unknown or expired. Run it again without `confirm`."),
      );
    if (held.binding !== binding)
      return yield* Effect.fail(
        invalid(
          "This confirm differs from its dry run. Run the dry run again with the same fields.",
        ),
      );
    return held.snapshot;
  });

  const pending = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    return Array.from(previews, ([id, { snapshot, expires }]) => ({
      id,
      snapshot,
      expires,
    })).filter(({ expires }) => expires > now);
  });
  return { preview, confirmed, pending };
});

/**
 * The approving person named in `by`, collapsed to single spaces, or null when it names no
 * person: blank, a role, automation, or the engine, a seat, an agent or a model.
 */
export function approverName(by: string | undefined): string | null {
  const name = by?.replace(/\s+/g, " ").trim();
  if (
    !name ||
    /^(person|automation|full[ -]auto)$/i.test(name) ||
    /^(engine|seat|agent|model)(?!\p{L})/iu.test(name)
  )
    return null;
  return name;
}
