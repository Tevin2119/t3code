import { describe, expect, it } from "@effect/vitest";
import { DeliveryError } from "@t3tools/contracts/delivery";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { filterPeerThreadRows } from "./linkedThreadAccess.ts";
import * as DeliveryService from "./DeliveryService.ts";

const scope = {
  environmentId: EnvironmentId.make("receiver"),
  capabilities: new Set<never>(),
  issuedAt: 0,
  requestNamespace: "peer",
  thread: undefined,
  client: { sessionId: "peer", label: "Peer", access: "full-access", linked: true },
} as const;

const shellAt = (id: ThreadId, createdAt: string) => ({
  id,
  deletedAt: null,
  createdAt: DateTime.makeUnsafe(createdAt),
  creationSource: "mcp" as const,
  lineage: {
    rootThreadId: id,
    parentThreadId: null,
    relationshipToParent: null,
    launchedFromThreadId: null,
  },
});

it.effect("reads each thread in a launch chain once per linked list", () =>
  Effect.gen(function* () {
    const ids = Array.from({ length: 60 }, (_, index) => ThreadId.make(`launch:${index}`));
    const shells = new Map(
      ids.map((id, index) => [
        id,
        {
          id,
          deletedAt: null,
          createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
          creationSource: "mcp" as const,
          lineage: {
            rootThreadId: id,
            parentThreadId: null,
            relationshipToParent: null,
            launchedFromThreadId: ids[index - 1] ?? null,
          },
        },
      ]),
    );
    let shellReads = 0;
    let bindingReads = 0;
    const threads = {
      getLegacyLaunchAncestor: () => Effect.succeed(null),
      getThreadShell: (id: ThreadId) =>
        Effect.sync(() => {
          shellReads++;
          return shells.get(id) ?? null;
        }),
    };
    const service = yield* DeliveryService.DeliveryService;
    const visible = yield* filterPeerThreadRows(scope, ids.toReversed(), (id) => id, threads, {
      ...service,
      threadHasDeliveryBinding: () =>
        Effect.sync(() => {
          bindingReads++;
          return false;
        }),
    });
    expect(visible).toEqual(ids.toReversed());
    expect(bindingReads).toBe(ids.length);
    expect(shellReads).toBe(ids.length);
  }).pipe(Effect.provide(DeliveryService.layerTestWithThreadIndex({}))),
);

describe("while the owner's engine cannot answer", () => {
  const plain = ThreadId.make("plain");
  const hidden = ThreadId.make("hidden-task");
  const shells = new Map([
    [plain, shellAt(plain, "2026-01-01T00:00:00.000Z")],
    [hidden, shellAt(hidden, "2026-01-01T00:00:00.000Z")],
  ]);
  const threads = {
    getLegacyLaunchAncestor: () => Effect.succeed(null),
    getThreadShell: (id: ThreadId) => Effect.succeed(shells.get(id) ?? null),
  };
  const list = (
    ids: ReadonlyArray<ThreadId>,
    index: DeliveryService.DeliveryService["Service"]["ownerTiedThreads"],
  ) =>
    DeliveryService.DeliveryService.pipe(
      Effect.flatMap((service) =>
        filterPeerThreadRows(scope, ids, (id) => id, threads, {
          ...service,
          ownerTiedThreads: index,
        }),
      ),
      Effect.provide(DeliveryService.layerTestWithThreadIndex({})),
    );
  const down = () =>
    Effect.fail(new DeliveryError({ reason: "unreachable", detail: "Restarting." }));

  // An empty list too, or it would tell a project with hidden threads from an empty one.
  it.effect.each([
    { name: "a list of threads", ids: [plain] },
    { name: "an empty list", ids: [] },
  ])("answers $name with a retryable error rather than an empty list", ({ ids }) =>
    Effect.gen(function* () {
      const failure = yield* list(ids, down).pipe(Effect.flip);
      expect(failure).toMatchObject({ code: "peer_visibility_unavailable" });
    }),
  );

  it.effect("hides a thread the current index says is hidden, once the engine answers", () =>
    Effect.gen(function* () {
      const current = () =>
        Effect.succeed(DeliveryService.ownerThreadIndexFixture(new Map([[hidden, false]])));
      expect(yield* list([plain, hidden], current)).toEqual([plain]);
    }),
  );
});
