import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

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
  /** A linked machine's shared boards, read through `environmentId`; null lists the machine's boards. */
  LinkedBoard: {
    readonly environmentId: EnvironmentId;
    readonly peerEnvironmentId: EnvironmentId;
    readonly boardId: string | null;
    readonly title: string;
  };
  /** A linked machine's task, read-only. */
  LinkedTask: {
    readonly environmentId: EnvironmentId;
    readonly peerEnvironmentId: EnvironmentId;
    readonly taskId: string;
    readonly title: string;
  };
  /** The environment's deployments, read-only. */
  Deployments: { readonly environmentId: EnvironmentId };
};
