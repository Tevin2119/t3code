import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as Objectives from "./ObjectivesService.ts";

const inMemory = Layer.effect(Objectives.ObjectivesService, Objectives.make).pipe(
  Layer.provideMerge(
    Layer.merge(NodeSqliteClient.layer({ filename: ":memory:" }), NodeCrypto.layer),
  ),
);

describe("ObjectivesService", () => {
  it.layer(inMemory)("over its own database", (it) => {
    it.effect("creates, lists, updates and removes an objective", () =>
      Effect.gen(function* () {
        const service = yield* Objectives.ObjectivesService;
        const created = yield* service.create(
          { product: "PolyMania", title: "Launch beta", taskIds: ["task-1", "task-2"] },
          "person",
        );
        assert.strictEqual(created.status, "not_started");
        assert.strictEqual(created.progress, 0);
        assert.deepStrictEqual(created.taskIds, ["task-1", "task-2"]);
        assert.match(created.id, /^obj-/);

        const moved = yield* service.update(
          { id: created.id, status: "in_progress", progress: 40 },
          "agent:thread-1",
        );
        assert.strictEqual(moved.status, "in_progress");
        assert.strictEqual(moved.progress, 40);
        assert.strictEqual(moved.title, "Launch beta");
        assert.strictEqual(moved.updatedBy, "agent:thread-1");

        const listed = yield* service.list({ product: "PolyMania" });
        assert.deepStrictEqual(
          listed.objectives.map((objective) => objective.id),
          [created.id],
        );
        assert.strictEqual((yield* service.list({ product: "Other" })).objectives.length, 0);

        yield* service.remove(created.id);
        const gone = yield* service.get(created.id).pipe(Effect.flip);
        assert.strictEqual(gone.reason, "not-found");
      }),
    );

    it.effect("done is 100% and not started is 0%, whatever progress is sent", () =>
      Effect.gen(function* () {
        const service = yield* Objectives.ObjectivesService;
        const objective = yield* service.create(
          { product: "PolyMania", title: "Ship", status: "in_progress", progress: 70 },
          "person",
        );
        const done = yield* service.update({ id: objective.id, status: "done", progress: 10 }, "x");
        assert.strictEqual(done.progress, 100);
        const reopened = yield* service.update({ id: objective.id, status: "not_started" }, "x");
        assert.strictEqual(reopened.progress, 0);
      }),
    );

    it.effect("an unknown id is not found, and nothing is written", () =>
      Effect.gen(function* () {
        const service = yield* Objectives.ObjectivesService;
        const before = (yield* service.list({})).objectives.length;
        const error = yield* service
          .update({ id: "obj-missing", status: "done" }, "x")
          .pipe(Effect.flip);
        assert.strictEqual(error.reason, "not-found");
        assert.strictEqual((yield* service.list({})).objectives.length, before);
      }),
    );

    it.effect("a damaged row is left out of the list instead of hiding the rest", () =>
      Effect.gen(function* () {
        const service = yield* Objectives.ObjectivesService;
        const sql = yield* SqlClient.SqlClient;
        const good = yield* service.create({ product: "Damaged", title: "Fine" }, "person");
        yield* sql`
          INSERT INTO objectives VALUES (
            'not-an-objective-id', 'Damaged', 'Bad', '', 'done', 100, 'not json', 'x', 'x', 'x'
          )
        `;
        const listed = yield* service.list({ product: "Damaged" });
        assert.deepStrictEqual(
          listed.objectives.map((objective) => objective.id),
          [good.id],
        );
      }),
    );
  });

  it.effect("keeps objectives in objectives.sqlite and leaves the main database alone", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* Effect.gen(function* () {
        const service = yield* Objectives.ObjectivesService;
        yield* service.create({ product: "PolyMania", title: "Persisted" }, "person");
      }).pipe(Effect.provide(Objectives.layer));
      assert.isTrue(yield* fs.exists(path.join(config.stateDir, "objectives.sqlite")));
      assert.isFalse(yield* fs.exists(config.dbPath));

      // A second start reads what the first saved.
      const again = yield* Effect.gen(function* () {
        const service = yield* Objectives.ObjectivesService;
        return yield* service.list({});
      }).pipe(Effect.provide(Objectives.layer));
      assert.deepStrictEqual(
        again.objectives.map((objective) => objective.title),
        ["Persisted"],
      );
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-objectives-test-" }).pipe(
          Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("starts without objectives when their database cannot open", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // A folder where the file should be: SQLite cannot open it.
      yield* fs.makeDirectory(path.join(config.stateDir, "objectives.sqlite"), {
        recursive: true,
      });
      const error = yield* Effect.gen(function* () {
        const service = yield* Objectives.ObjectivesService;
        return yield* service.list({}).pipe(Effect.flip);
      }).pipe(Effect.provide(Objectives.layer));
      assert.strictEqual(error.reason, "unavailable");
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-objectives-broken-test-" }).pipe(
          Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
});
