import {
  Objective,
  type ObjectiveCreateInput,
  type ObjectiveId,
  ObjectivesError,
  type ObjectivesListInput,
  type ObjectivesListResult,
  type ObjectiveStatus,
  type ObjectiveUpdateInput,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";

/**
 * Product objectives, kept in `objectives.sqlite` beside the main database rather than in it: the
 * main database's migration ids follow upstream, and a fork migration there would collide with
 * the next upstream one. A failure here never reaches the board, tasks or threads.
 */
export class ObjectivesService extends Context.Service<
  ObjectivesService,
  {
    readonly list: (
      input: ObjectivesListInput,
    ) => Effect.Effect<ObjectivesListResult, ObjectivesError>;
    readonly get: (id: ObjectiveId) => Effect.Effect<Objective, ObjectivesError>;
    readonly create: (
      input: ObjectiveCreateInput,
      by: string,
    ) => Effect.Effect<Objective, ObjectivesError>;
    readonly update: (
      input: ObjectiveUpdateInput,
      by: string,
    ) => Effect.Effect<Objective, ObjectivesError>;
    readonly remove: (id: ObjectiveId) => Effect.Effect<void, ObjectivesError>;
  }
>()("t3/objectives/ObjectivesService") {}

const OBJECTIVES_DATABASE_FILE = "objectives.sqlite";
const LIST_LIMIT = 500;
const SCHEMA_VERSION = 1;

interface Row {
  readonly id: string;
  readonly product: string;
  readonly title: string;
  readonly description: string;
  readonly status: string;
  readonly progress: number;
  readonly task_ids_json: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly updated_by: string;
}

const decodeObjective = Schema.decodeUnknownEffect(Objective);
const encodeTaskIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

const parseTaskIds = (json: string): unknown => {
  try {
    return JSON.parse(json);
  } catch {
    return [];
  }
};

/** Done is all the way; not started is none of it. In progress keeps what it is given. */
const settleProgress = (status: ObjectiveStatus, progress: number): number =>
  status === "done" ? 100 : status === "not_started" ? 0 : progress;

const unavailable = (cause: unknown) =>
  new ObjectivesError({
    reason: "unavailable",
    message: "Objectives could not be read or saved. The board and tasks are not affected.",
    cause,
  });

const notFound = (id: string) =>
  new ObjectivesError({ reason: "not-found", message: `No objective has the id ${id}.` });

const ensureSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA busy_timeout = 5000;`;
  yield* sql`PRAGMA journal_mode = WAL;`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS objectives (
      id TEXT PRIMARY KEY,
      product TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('not_started', 'in_progress', 'done')),
      progress INTEGER NOT NULL CHECK (progress BETWEEN 0 AND 100),
      task_ids_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS objectives_product_idx ON objectives(product, updated_at)`;
  yield* sql.unsafe(`PRAGMA user_version = ${SCHEMA_VERSION};`);
});

/** The service over an already-open SQL client; tests pass an in-memory one. */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  yield* ensureSchema;

  const toObjective = (row: Row) =>
    decodeObjective({
      id: row.id,
      product: row.product,
      title: row.title,
      description: row.description,
      status: row.status,
      progress: row.progress,
      taskIds: parseTaskIds(row.task_ids_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
    });

  const read = (id: string) =>
    sql<Row>`SELECT * FROM objectives WHERE id = ${id}`.pipe(
      Effect.mapError(unavailable),
      Effect.flatMap((rows) =>
        rows[0] === undefined
          ? Effect.fail(notFound(id))
          : toObjective(rows[0]).pipe(Effect.mapError(unavailable)),
      ),
    );

  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const taskIdsJson = (taskIds: ReadonlyArray<string>) =>
    encodeTaskIds(taskIds).pipe(Effect.mapError(unavailable));

  return ObjectivesService.of({
    list: Effect.fn("Objectives.list")(function* (input) {
      const rows = yield* (
        input.product === undefined
          ? sql<Row>`SELECT * FROM objectives ORDER BY updated_at DESC LIMIT ${LIST_LIMIT}`
          : sql<Row>`
              SELECT * FROM objectives WHERE product = ${input.product}
              ORDER BY updated_at DESC LIMIT ${LIST_LIMIT}
            `
      ).pipe(Effect.mapError(unavailable));
      // One bad row is left out rather than hiding every objective.
      const objectives = yield* Effect.forEach(rows, (row) => toObjective(row).pipe(Effect.option));
      return {
        objectives: objectives.flatMap((objective) =>
          objective._tag === "Some" ? [objective.value] : [],
        ),
      };
    }),

    get: Effect.fn("Objectives.get")(function* (id) {
      return yield* read(id);
    }),

    create: Effect.fn("Objectives.create")(function* (input, by) {
      const id = `obj-${yield* random.uuidV4().pipe(Effect.mapError(unavailable))}`;
      const taskIds = yield* taskIdsJson(input.taskIds ?? []);
      const at = yield* now;
      const status = input.status ?? "not_started";
      const progress = settleProgress(status, input.progress ?? 0);
      yield* sql`
        INSERT INTO objectives (
          id, product, title, description, status, progress, task_ids_json,
          created_at, updated_at, updated_by
        ) VALUES (
          ${id}, ${input.product}, ${input.title}, ${input.description ?? ""}, ${status},
          ${progress}, ${taskIds}, ${at}, ${at}, ${by}
        )
      `.pipe(Effect.mapError(unavailable));
      return yield* read(id);
    }),

    update: Effect.fn("Objectives.update")(function* (input, by) {
      const current = yield* read(input.id);
      const status = input.status ?? current.status;
      const progress = settleProgress(status, input.progress ?? current.progress);
      const at = yield* now;
      const taskIds = yield* taskIdsJson(input.taskIds ?? current.taskIds);
      yield* sql`
        UPDATE objectives SET
          product = ${input.product ?? current.product},
          title = ${input.title ?? current.title},
          description = ${input.description ?? current.description},
          status = ${status},
          progress = ${progress},
          task_ids_json = ${taskIds},
          updated_at = ${at},
          updated_by = ${by}
        WHERE id = ${input.id}
      `.pipe(Effect.mapError(unavailable));
      return yield* read(input.id);
    }),

    remove: Effect.fn("Objectives.remove")(function* (id) {
      yield* read(id);
      yield* sql`DELETE FROM objectives WHERE id = ${id}`.pipe(Effect.mapError(unavailable));
    }),
  });
});

/** Every call fails with `unavailable`: what the server runs with when the file cannot open. */
const unavailableService = (cause: unknown) => {
  const fail = () => Effect.fail(unavailable(cause));
  return ObjectivesService.of({ list: fail, get: fail, create: fail, update: fail, remove: fail });
};

/**
 * The service where the server provides it, or one that answers `unavailable`. Transport and tool
 * handlers read it this way, so a server or test assembled without objectives still runs.
 */
export const optional = Effect.serviceOption(ObjectivesService).pipe(
  Effect.map((service) =>
    service._tag === "Some"
      ? service.value
      : unavailableService("Objectives are not part of this server."),
  ),
);

export const layer = Layer.effect(
  ObjectivesService,
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const filename = path.join(stateDir, OBJECTIVES_DATABASE_FILE);
    // Built in the layer's scope, so the connection lives as long as the server.
    return yield* Layer.build(NodeSqliteClient.layer({ filename })).pipe(
      Effect.flatMap((context) => make.pipe(Effect.provide(context))),
      // The server starts without objectives rather than not at all.
      Effect.catchCause((cause) =>
        Effect.logWarning("Objectives are unavailable: their database did not open.", {
          filename,
          cause,
        }).pipe(Effect.as(unavailableService(cause))),
      ),
    );
  }),
);
