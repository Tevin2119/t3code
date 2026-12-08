import { parseTask } from "@t3tools/client-runtime/delivery/delivery";
import { msg } from "gt-i18n";
import { useMemo } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useDeliveryRead } from "../../state/deliveryBoard.ts";
import { Button } from "../../ui/Button.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Markdown } from "../markdown/Markdown.tsx";
import { Card } from "../workflows/WorkflowStepCard.tsx";
import { useWorkflowThreadTarget } from "../workflows/WorkflowStepCard.tsx";
import { useOpenWorkflowThread } from "../workflows/WorkflowSubject.tsx";
import { StateChip } from "./BoardScreen.tsx";

const TASK_POLL_MS = 15_000;
const WEB_URL = /^https?:\/\//i;

/**
 * A board card's task, read-only: its title, state and description, and its conversation when
 * the engine links one. Full task detail and its actions are web's TaskWorkspace.
 */
export function BoardTaskSheet() {
  const theme = useTheme();
  const m = useMessages();
  const { environmentId, taskId, title } = useRoute().params as DetailRoutes["BoardTask"];
  const focused = useIsFocused();
  const read = useDeliveryRead(environmentId, `/api/tasks/${encodeURIComponent(taskId)}`, {
    pollMs: TASK_POLL_MS,
    polling: focused,
    m,
  });
  const task = useMemo(() => parseTask(read.body), [read.body]);
  // The thread replaces this sheet, so back returns to the board.
  const threadTarget = useWorkflowThreadTarget(environmentId);
  const openThread = useOpenWorkflowThread("replace");
  const link = task?.card.boardThread ?? null;
  const thread = link === null ? null : threadTarget(link);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <ScrollPage
        paddingTop={8}
        paddingBottom={24}
        paddingHorizontal={16}
        gap={12}
        refreshControl={{ refreshing: false, onRefresh: read.refresh }}
      >
        <Card key="task">
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text fontSize={13} fontWeight="semibold" color={theme.secondary}>
              {task === null ? "" : `#${task.number}`}
            </Text>
            {task === null ? null : <StateChip card={task.card} />}
          </View>
          <Text fontSize={18} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
            {task?.title ?? title}
          </Text>
          {task === null ? (
            <Text fontSize={14} color={read.error === null ? theme.muted : theme.danger}>
              {read.error ?? m(msg("Loading…"))}
            </Text>
          ) : task.body.trim() === "" ? (
            <Text fontSize={14} color={theme.muted}>
              {m(msg("No description."))}
            </Text>
          ) : (
            <Markdown
              text={task.body}
              onLinkPress={(url) => {
                if (WEB_URL.test(url)) openUrl(url);
              }}
            />
          )}
        </Card>
        {link === null ? null : thread === null ? (
          <Text key="thread" fontSize={13} color={theme.muted} numberOfLines={0}>
            {m(msg("This task's thread is on an environment this device can't open."))}
          </Text>
        ) : (
          <Button
            key="thread"
            label={m(msg("Open thread"))}
            icon="bubble.left.and.bubble.right"
            fullWidth
            onPress={() => openThread(thread, task?.title ?? title)}
          />
        )}
      </ScrollPage>
    </View>
  );
}
