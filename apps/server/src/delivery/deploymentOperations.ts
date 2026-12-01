import {
  type DeploymentAgentReadInput,
  type DeploymentAgentReadResult,
  type DeploymentAgentWriteInput,
  type DeploymentAgentWriteResult,
  DeploymentCandidate,
  DeploymentCompare,
  DeploymentProject,
  DeploymentProjectInput,
  DeploymentsSnapshot,
  DeliveryError,
  type DeliveryResponse,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as Semaphore from "effect/Semaphore";

import { makeDeliveryPreviews } from "./deliveryPreviews.ts";

const PATH = "/api/deployments";
const LIMIT = 30;
const Repository = Schema.Struct({
  ...DeploymentsSnapshot.fields.repositories.value.fields,
  delivery: Schema.optional(
    Schema.NullOr(Schema.Struct({ host: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
});
const Project = Schema.Struct({
  ...DeploymentProject.fields,
  path: Schema.optional(Schema.String),
  updatedAt: Schema.optional(Schema.String),
});
const Candidate = Schema.Struct(
  Struct.pick(DeploymentCandidate.fields, [
    "id",
    "projectId",
    "commit",
    "state",
    "branch",
    "seq",
    "updatedAt",
    "evidence",
  ]),
);
const Snapshot = Schema.Struct({
  ...Struct.pick(DeploymentsSnapshot.fields, ["version", "problem"]),
  projects: Schema.Array(Project),
  candidates: Schema.Array(Candidate),
  repositories: Schema.Array(Repository),
});
const decodeBoards = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      target: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            repository: Schema.optional(Schema.NullOr(Schema.String)),
            base: Schema.optional(Schema.NullOr(Schema.String)),
          }),
        ),
      ),
      deploymentProjectId: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
);
const decodeRoutes = Schema.decodeUnknownEffect(
  Schema.Struct({
    routes: Schema.Array(Schema.Struct({ id: Schema.String, board: Schema.String })),
  }),
);
type Project = typeof Project.Type;
type Candidate = typeof Candidate.Type;
type Instance = DeploymentAgentReadResult["projects"][number];
type Preview = NonNullable<DeploymentAgentWriteResult["preview"]>;
type Commands = Project["commands"];

const invalid = (detail: string) => new DeliveryError({ reason: "invalid", detail });
const missing = (detail: string) => new DeliveryError({ reason: "refused", status: 404, detail });
const incompatible = () =>
  new DeliveryError({
    reason: "invalid",
    detail: "The engine's deployment response is incompatible.",
  });

const candidateSummary = ({ id, commit, state }: Candidate) => ({ id, commit, state });
const instanceSummary = (
  project: DeploymentProject,
  lastResult: Instance["lastResult"] = null,
): Instance => ({
  id: project.id,
  repository: project.repository,
  branch: project.branch,
  environment: project.environment,
  mode: project.mode,
  adapter: project.adapter,
  target: project.firebase ?? null,
  site: project.configuredSite ?? null,
  promotesTo: project.promotesTo ?? null,
  liveCommit: project.liveCommit,
  lastResult,
});

const decodeSite = Schema.decodeUnknownOption(Schema.Struct({ site: Schema.String }));
const siteOf = (candidate: Candidate) => {
  const evidence = decodeSite(candidate.evidence);
  return evidence._tag === "Some" ? evidence.value.site : null;
};
const projectState = (project: Project | undefined) =>
  project === undefined
    ? null
    : [
        instanceSummary(project),
        project.latestCommit,
        project.liveCandidate,
        project.liveAdoptedAt,
        project.commands,
        project.updatedAt,
        project.busy,
      ];

// The engine saves project paths through its canonicalPath: forward slashes, no trailing slash,
// and lower case on case-insensitive hosts (win32, darwin). The registry keeps the folder as typed.
const lexicalPath = (folder: string) => folder.replaceAll("\\", "/").replace(/\/+$/, "");
export const sameRepositoryFolder = (saved: string, registered: string) => {
  const folder = lexicalPath(registered);
  return lexicalPath(saved) === folder || saved === folder.toLowerCase();
};

const commandSteps = ["setup", "qualify", "deploy", "verify"] as const;
const commandsChanged = (previous: Commands, next: Commands) =>
  commandSteps.some((step) => {
    const before = previous?.[step];
    const after = next?.[step];
    return (
      before?.length !== after?.length ||
      before?.some((arg, index) => arg !== after?.[index]) === true
    );
  });

function commandPreview(argv: ReadonlyArray<string> | undefined, key: string | undefined) {
  if (!argv) return { argv: null, truncated: false };
  const maxArgs = 8;
  const maxChars = 100;
  const args = argv.slice(0, maxArgs).map((arg) => (key ? arg.replaceAll(key, "[redacted]") : arg));
  return {
    argv: args.map((arg) => arg.slice(0, maxChars)),
    truncated: argv.length > maxArgs || args.some((arg) => arg.length > maxChars),
  };
}

const previewCommands = (commands: Commands, key: string | undefined): Preview["commands"] => ({
  setup: commandPreview(commands?.setup, key),
  qualify: commandPreview(commands?.qualify, key),
  deploy: commandPreview(commands?.deploy, key),
  verify: commandPreview(commands?.verify, key),
});

const decodeSnapshot = Schema.decodeUnknownEffect(Snapshot);
const encodePreviewState = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeCompare = Schema.decodeUnknownEffect(
  Schema.Struct(
    Struct.pick(DeploymentCompare.fields, ["from", "to", "points", "promote", "problem"]),
  ),
);
const decodeProjectInput = Schema.decodeUnknownEffect(DeploymentProjectInput);
const decodeReceipt = Schema.decodeUnknownOption(
  Schema.Struct(Struct.pick(DeploymentProject.fields, ["id"])),
);
const projectReceiptId = /^deploy-[a-f0-9]{16}$/;
const candidateReceiptId = /^cand-[a-f0-9]{12}$/;
const receiptIdByAction = {
  create_project: projectReceiptId,
  configure_instance: projectReceiptId,
  discover: null,
  link_board: null,
  unlink_board: null,
  save_route: /^[\w-]{1,80}$/,
  qualify: candidateReceiptId,
  adopt: candidateReceiptId,
  deploy: candidateReceiptId,
  promote: /^promo-[a-f0-9]{12}$/,
};

type PlannedPreview = Omit<Preview, "commands"> & { readonly commands: Commands };

const noPreview: PlannedPreview = {
  instance: null,
  commands: undefined,
  candidate: null,
  adoptionCommit: null,
  promotion: null,
};
const routeIdFor = (board: string, environment: string) =>
  `${board}-${environment}`.replace(/[^\w-]+/g, "-").slice(0, 80);

interface Plan {
  readonly path: string;
  readonly body: Record<string, unknown>;
  readonly consent: boolean;
  readonly before?: unknown;
  readonly preview?: PlannedPreview;
}

export const makeDeploymentOperations = Effect.fn("DeliveryService.makeDeploymentOperations")(
  function* (engine: {
    readonly configuration: Effect.Effect<string>;
    readonly read: (
      path: string,
      configuration: string,
    ) => Effect.Effect<DeliveryResponse, DeliveryError>;
    readonly write: (
      path: string,
      body: Record<string, unknown>,
      configuration: string,
    ) => Effect.Effect<DeliveryResponse, DeliveryError>;
    readonly approvalKey: Effect.Effect<string, DeliveryError>;
  }) {
    const previews = yield* makeDeliveryPreviews<string, DeliveryError>(invalid);
    const writes = yield* Semaphore.make(1);

    const snapshot = Effect.fn("DeliveryService.deploymentSnapshot")(function* (
      configuration: string,
      repository?: string,
    ) {
      const path =
        repository === undefined ? PATH : `${PATH}?repository=${encodeURIComponent(repository)}`;
      const response = yield* engine.read(path, configuration);
      return yield* decodeSnapshot(response.body).pipe(Effect.mapError(incompatible));
    });

    const readDeployments = Effect.fn("DeliveryService.readDeployments")(function* (
      input: DeploymentAgentReadInput,
    ): Effect.fn.Return<DeploymentAgentReadResult, DeliveryError> {
      if (input.action === "get" && !input.projectId)
        return yield* invalid("Get needs a projectId from list.");
      const data = yield* snapshot(yield* engine.configuration, input.repository);
      const selected = data.projects.filter(
        (project) =>
          (input.repository === undefined || project.repository === input.repository) &&
          (input.projectId === undefined || project.id === input.projectId),
      );
      if (input.action === "get" && selected.length === 0)
        return yield* missing("No deployment instance has that projectId.");

      const candidates = data.candidates.toSorted((a, b) => (b.seq ?? 0) - (a.seq ?? 0));
      const latest = new Map<string, Candidate>();
      for (const candidate of candidates)
        if (!latest.has(candidate.projectId)) latest.set(candidate.projectId, candidate);

      const projects = selected.slice(0, LIMIT).map((project) => {
        const last = latest.get(project.id);
        return instanceSummary(project, last ? candidateSummary(last) : null);
      });
      const recent =
        input.action === "get"
          ? candidates.filter(({ projectId }) => projectId === input.projectId)
          : [];
      const repositories =
        input.action === "list"
          ? data.repositories.filter(
              ({ id }) => input.repository === undefined || id === input.repository,
            )
          : [];
      return {
        projects,
        repositories: repositories
          .slice(0, LIMIT)
          .map(({ id, branches }) => ({ id, branches: branches.slice(0, LIMIT) })),
        candidates: recent.slice(0, LIMIT).map(candidateSummary),
        truncated:
          selected.length > LIMIT ||
          recent.length > LIMIT ||
          repositories.length > LIMIT ||
          repositories.slice(0, LIMIT).some(({ branches }) => branches.length > LIMIT),
      };
    });

    const plan = Effect.fn("DeliveryService.planDeployment")(function* (
      input: DeploymentAgentWriteInput,
      configuration: string,
    ): Effect.fn.Return<Plan, DeliveryError> {
      if (input.action === "discover")
        return { path: `${PATH}/discover`, body: { projectId: input.projectId }, consent: false };

      const data = yield* snapshot(configuration);
      if (data.problem) return yield* invalid("The engine reports a deployment inventory problem.");

      if (input.action === "create_project" || input.action === "configure_instance") {
        const existing =
          input.action === "configure_instance"
            ? data.projects.find(({ id }) => id === input.projectId)
            : undefined;
        if (input.action === "configure_instance" && existing === undefined)
          return yield* missing("Configure needs an existing projectId from list.");
        const repository = existing?.repository ?? input.repository;
        const entry = data.repositories.find(({ id }) => id === repository);
        if (!entry) return yield* missing("Choose a registered repository from list.");
        const environment = input.environment ?? existing?.environment ?? "production";
        if (
          existing &&
          (environment !== existing.environment ||
            (input.repository && input.repository !== repository))
        )
          return yield* invalid(
            "The repository and environment identify the instance. Create a new project to use a different one.",
          );
        if (
          input.action === "create_project" &&
          data.projects.some(
            (project) =>
              project.environment === environment &&
              (project.repository === repository ||
                (project.path !== undefined && sameRepositoryFolder(project.path, entry.path))),
          )
        )
          return yield* invalid(
            "This repository and environment already have a deployment instance. Use configure_instance.",
          );
        if (existing?.path !== undefined && !sameRepositoryFolder(existing.path, entry.path))
          return yield* invalid(
            "The repository path has changed. Check the engine's deployment configuration.",
          );

        const adapter = input.adapter ?? existing?.adapter ?? "command";
        const branch = input.branch ?? existing?.branch ?? entry.defaultBase;
        const mode = input.mode ?? existing?.mode ?? "manual";
        const firebase =
          adapter === "firebase-hosting"
            ? (input.target ?? existing?.firebase ?? undefined)
            : input.target;
        const changesAdapter = existing?.adapter !== adapter;
        const changesTarget =
          firebase?.firebaseProject !== existing?.firebase?.firebaseProject ||
          firebase?.target !== existing?.firebase?.target;
        const commands = input.commands
          ? { ...(changesAdapter ? {} : existing?.commands), ...input.commands }
          : changesAdapter
            ? undefined
            : (existing?.commands ?? undefined);
        if (!branch) return yield* invalid("Choose a repository branch from list.");
        if (adapter === "command" && !commands)
          return yield* invalid("The command adapter needs qualify, deploy and verify commands.");
        if (adapter === "firebase-hosting" && (commands?.deploy || commands?.verify))
          return yield* invalid("The Firebase adapter takes only setup and qualify commands.");
        if (adapter === "engine" && environment !== "production")
          return yield* invalid(
            "The engine adapter releases only the engine's own checkout, as its production instance. For this repository and environment use the command adapter with qualify, deploy and verify commands, or firebase-hosting with a target.",
          );
        if (adapter === "command" && !(commands?.qualify && commands.deploy && commands.verify))
          return yield* invalid("The command adapter needs qualify, deploy and verify commands.");
        if ((adapter === "firebase-hosting") !== (firebase !== undefined))
          return yield* invalid(
            "A target (firebaseProject and target) goes with the firebase-hosting adapter, and with no other.",
          );

        const body = {
          repository: entry.id,
          environment,
          branch,
          mode,
          adapter,
          commands,
          firebase,
          promotesTo:
            input.promotesTo === undefined ? (existing?.promotesTo ?? null) : input.promotesTo,
          ...(mode === "full-auto" ? { confirmed: true } : {}),
        };
        yield* decodeProjectInput({ ...body, by: "validation", key: "validation" }).pipe(
          Effect.mapError(() =>
            invalid("Check the adapter, target and commands for this instance."),
          ),
        );
        return {
          path: `${PATH}/projects`,
          body,
          consent:
            mode !== "manual" ||
            (existing !== undefined &&
              (changesAdapter || changesTarget || commandsChanged(existing.commands, commands))),
          before: [entry.path, projectState(existing)],
          preview: {
            ...noPreview,
            commands,
            instance: {
              id: existing?.id ?? null,
              repository: entry.id,
              environment,
              branch,
              mode,
              adapter,
              target: firebase ?? null,
              site:
                branch === existing?.branch && !changesAdapter && !changesTarget
                  ? (existing.configuredSite ?? null)
                  : null,
              promotesTo: body.promotesTo,
              liveCommit: existing?.liveCommit ?? null,
              lastResult: null,
            },
          },
        };
      }

      if (
        input.action === "link_board" ||
        input.action === "unlink_board" ||
        input.action === "save_route"
      ) {
        if (!input.board) return yield* invalid("Name the board id from delivery_board list.");
        const boards = yield* engine.read("/api/boards", configuration).pipe(
          Effect.flatMap((response) => decodeBoards(response.body)),
          Effect.mapError(incompatible),
        );
        const board = boards.find(({ id }) => id === input.board);
        if (!board) return yield* missing("No board has that id. List boards with delivery_board.");
        const linked = board.deploymentProjectId ?? null;
        const current = data.projects.find(({ id }) => id === linked);
        const boardPreview = (route: string | null) => ({
          id: board.id,
          linkedProjectId: linked,
          route,
        });
        const path = `/api/boards/${board.id}/deployment`;
        if (input.action === "unlink_board") {
          if (linked === null)
            return yield* invalid("This board has no linked deployment instance.");
          return {
            path,
            body: { deploymentProjectId: null },
            consent: true,
            before: [linked, projectState(current)],
            preview: {
              ...noPreview,
              instance: current ? instanceSummary(current) : null,
              commands: current?.commands,
              board: boardPreview(null),
            },
          };
        }
        const project = data.projects.find(({ id }) => id === input.projectId);
        if (!project) return yield* missing("Choose a projectId from list.");
        if (
          project.repository !== board.target?.repository ||
          project.branch !== board.target?.base
        )
          return yield* invalid(
            "The instance must watch the board's repository and target branch. Choose another projectId, or configure_instance its branch.",
          );
        const shown = {
          ...noPreview,
          instance: instanceSummary(project),
          commands: project.commands,
        };
        if (input.action === "link_board") {
          if (linked === project.id)
            return yield* invalid("This board already links that deployment instance.");
          return {
            path,
            body: { deploymentProjectId: project.id },
            consent: true,
            before: [linked, projectState(project)],
            preview: { ...shown, board: boardPreview(null) },
          };
        }
        const repository = data.repositories.find(({ id }) => id === project.repository);
        const host = repository?.delivery?.host;
        if (host !== undefined && host !== "github")
          return yield* invalid(
            "Delivery routes publish through GitHub. Configure GitHub publication for this repository first.",
          );
        const route = input.route ?? routeIdFor(board.id, project.environment);
        const saved = yield* engine.read("/api/delivery", configuration).pipe(
          Effect.flatMap((response) => decodeRoutes(response.body)),
          Effect.mapError(incompatible),
        );
        if (saved.routes.some(({ id }) => id === route))
          return yield* invalid(
            "A delivery route with that id is already saved. Name another route, or change it in Board delivery settings.",
          );
        return {
          path: "/api/delivery/routes",
          // Automatic host merging stays a person's choice in Board delivery settings.
          body: { id: route, board: board.id, project: project.id, autoMerge: false },
          consent: true,
          before: [
            linked,
            projectState(project),
            saved.routes.filter((row) => row.board === board.id),
          ],
          preview: { ...shown, board: boardPreview(route) },
        };
      }

      if (input.action === "promote") {
        const source = data.projects.find(({ id }) => id === input.from);
        const target = data.projects.find((project) =>
          input.to !== undefined
            ? project.id === input.to
            : project.repository === source?.repository &&
              project.environment === source.promotesTo,
        );
        if (
          !source ||
          !target ||
          source.repository !== target.repository ||
          source.promotesTo !== target.environment
        )
          return yield* invalid(
            "Choose a source with a configured promotesTo instance in the same repository.",
          );
        const query = new URLSearchParams({ from: source.id, to: target.id });
        const response = yield* engine.read(`${PATH}/compare?${query}`, configuration);
        const compare = yield* decodeCompare(response.body).pipe(Effect.mapError(incompatible));
        if (
          compare.from.id !== source.id ||
          compare.to.id !== target.id ||
          compare.from.branch !== source.branch ||
          compare.to.branch !== target.branch
        )
          return yield* invalid("The engine could not compare the configured promotion instances.");
        const promotion = {
          points: compare.points,
          promote: compare.promote,
          incomplete: compare.problem !== null,
        };
        return {
          path: `${PATH}/promotions`,
          body: { from: source.id, to: target.id },
          // Engine environments are user-defined labels without a sandbox classification.
          consent: true,
          before: [projectState(source), projectState(target), promotion],
          preview: {
            ...noPreview,
            instance: instanceSummary(target),
            commands: target.commands,
            promotion,
          },
        };
      }

      const candidate = data.candidates.find(({ id }) => id === input.candidateId);
      const project = data.projects.find(({ id }) => id === candidate?.projectId);
      if (!candidate || !project) return yield* missing("Choose a candidateId from get.");
      const adoptionCommit = input.action === "adopt" ? (input.commit ?? null) : null;
      if (input.commit !== undefined && input.action !== "adopt")
        return yield* invalid("The commit field is for adopt.");
      const site = siteOf(candidate);
      const body = {
        action: input.action,
        ...(input.action === "adopt" ? { commit: adoptionCommit } : {}),
      };
      return {
        path: `${PATH}/candidates/${candidate.id}/action`,
        body,
        consent: input.action === "deploy" || (input.action === "adopt" && adoptionCommit === null),
        before: [
          projectState(project),
          candidateSummary(candidate),
          candidate.branch,
          candidate.updatedAt,
          site,
        ],
        preview: {
          ...noPreview,
          commands: project.commands,
          instance: { ...instanceSummary(project), ...(site === null ? {} : { site }) },
          candidate: candidateSummary(candidate),
          adoptionCommit,
        },
      };
    });

    const writeDeployments = Effect.fn("DeliveryService.writeDeployments")(
      function* (
        input: DeploymentAgentWriteInput,
        caller: string,
      ): Effect.fn.Return<DeploymentAgentWriteResult, DeliveryError> {
        const configuration = yield* engine.configuration;
        const planned = yield* plan(input, configuration);
        const by = input.by?.replace(/\s+/g, " ").trim();
        const binding = yield* encodePreviewState([
          caller,
          configuration,
          input.action,
          planned.path,
          planned.body,
        ]).pipe(Effect.mapError(() => invalid("Could not bind the deployment dry run.")));
        const before = yield* encodePreviewState(planned.before ?? null).pipe(
          Effect.mapError(() => invalid("Could not bind the deployment state.")),
        );
        if (input.confirm !== true && planned.consent) {
          const key = Option.getOrUndefined(yield* engine.approvalKey.pipe(Effect.option));
          const dryRunToken = yield* previews.preview(binding, before);
          const preview = planned.preview;
          return {
            state: "dry-run",
            id: null,
            dryRunToken,
            preview: preview
              ? { ...preview, commands: previewCommands(preview.commands, key) }
              : null,
          };
        }
        if (
          !by ||
          /^(person|automation|full[ -]auto)$/i.test(by) ||
          /^(engine|seat|agent|model)(?!\p{L})/iu.test(by)
        )
          return yield* invalid("Supply the approving person's name in by.");
        if (planned.consent || input.confirm === true || input.dryRunToken !== undefined) {
          if (input.confirm !== true) return yield* invalid("Set confirm to use a dryRunToken.");
          const shown = yield* previews.confirmed(input.dryRunToken, binding);
          if (shown !== before)
            return yield* invalid(
              "The deployment changed since the dry run. Review a fresh dry run.",
            );
        }

        const key = yield* engine.approvalKey;
        if (by.includes(key)) return yield* invalid("Supply the approving person's name in by.");
        const response = yield* engine.write(
          planned.path,
          { ...planned.body, by, key },
          configuration,
        );
        const receipt = decodeReceipt(response.body);
        const id =
          receipt._tag === "Some" &&
          receiptIdByAction[input.action]?.test(receipt.value.id) &&
          !receipt.value.id.includes(key)
            ? receipt.value.id
            : null;
        return { state: "submitted", id, dryRunToken: null, preview: null };
      },
      (effect) => writes.withPermit(effect),
    );

    return { readDeployments, writeDeployments };
  },
);
