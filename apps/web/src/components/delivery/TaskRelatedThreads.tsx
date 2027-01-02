import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";

import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { TaskRelatedThreadRows } from "../chat/ThreadRelationshipsControl";
import { useBoardTask } from "./BoardTaskContext";

/**
 * The task's side chats and linked threads as the engine records them, so one made on another
 * environment is listed too. Each is the lineage's own row, opening at its own route.
 */
export function TaskRelatedThreads() {
  const gt = useGT();
  const board = useBoardTask();
  const task = board?.task;
  if (!board?.thread || !task || task.relatedThreads.length === 0) return null;
  return (
    <ThreadDetailsSection
      headingId={`task-related-threads-${task.id}`}
      title={gt({
        context: "thread details section: side chats and threads linked to a board task",
      })`Related threads`}
      data-task-related-threads
    >
      <TaskRelatedThreadRows
        childRef={board.thread}
        threads={task.relatedThreads.map((link) => ({
          environmentId: EnvironmentId.make(link.environmentId),
          threadId: ThreadId.make(link.threadId),
          role: link.role,
        }))}
      />
    </ThreadDetailsSection>
  );
}
