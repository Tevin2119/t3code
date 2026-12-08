import type { EnvironmentId } from "@t3tools/contracts";

/** The delivery board's screens, pushed on any tab stack like the other detail routes. */
export type BoardRoutes = {
  /** An environment's delivery board, read-only. */
  Board: { readonly environmentId: EnvironmentId };
  /** One board task as a sheet; `title` names it until the task loads. */
  BoardTask: {
    readonly environmentId: EnvironmentId;
    readonly taskId: string;
    readonly title: string;
  };
};
