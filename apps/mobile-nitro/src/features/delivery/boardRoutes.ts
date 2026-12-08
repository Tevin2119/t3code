import type { EnvironmentId } from "@t3tools/contracts";

/** The delivery board's screens, pushed on any tab stack like the other detail routes. */
export type BoardRoutes = {
  /** The environments with delivery on, each opening its Board. */
  Boards: undefined;
  /** An environment's delivery board, read-only. */
  Board: { readonly environmentId: EnvironmentId };
  /** One board task, read-only; `title` names it until the task loads. */
  BoardTask: {
    readonly environmentId: EnvironmentId;
    readonly taskId: string;
    readonly title: string;
  };
};
