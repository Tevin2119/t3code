import { boardLaneOf, boardLaneTitle } from "@t3tools/client-runtime/delivery/board-lanes";
import { parseTimeline } from "@t3tools/client-runtime/delivery/delivery";
import { linkedCard, linkedTaskClosed } from "@t3tools/client-runtime/delivery/linked-boards";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useMemo } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { Markdown } from "../markdown/Markdown.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { Card } from "../workflows/WorkflowStepCard.tsx";
import { cardAge } from "./board.logic.ts";
import { StateChip } from "./BoardScreen.tsx";
import { linkedDiagnosticWords } from "./linked.logic.ts";
import { isWebUrl } from "./taskDetail.logic.ts";
import { useLinkedBoards, useLinkedTask } from "./useLinkedDelivery.ts";

function SectionTitle(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={13} fontWeight="semibold" color={theme.secondary}>
      {props.children}
    </Text>
  );
}

function Said(props: { readonly by: string; readonly at: string; readonly text: string }) {
  const theme = useTheme();
  const m = useMessages();
  const now = useNowMinuteMs();
  const age = cardAge(props.at, now, m);
  return (
    <View layout={{ gap: 2 }}>
      <Text fontSize={12} color={theme.muted}>
        {age === null ? props.by : `${props.by} · ${age}`}
      </Text>
      <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
        {props.text}
      </Text>
    </View>
  );
}

/**
 * web's LinkedTaskPage on a phone, read-only: a linked machine's task, its questions, what was
 * said on it and its timeline. Answering and acting on it are done from web or desktop.
 */
export function LinkedTaskScreen() {
  const theme = useTheme();
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["LinkedTask"];
  const peerEnvironmentId = EnvironmentId.make(params.peerEnvironmentId);
  const read = useLinkedTask(params.environmentId, peerEnvironmentId, params.taskId, m);
  const boards = useLinkedBoards(params.environmentId, m);
  const link = boards.links?.find((item) => item.environmentId === peerEnvironmentId) ?? null;
  const data = read.task;
  const task = data?.task ?? null;
  const card = useMemo(() => (task === null ? null : linkedCard(task.card, false)), [task]);
  const timeline = useMemo(
    () =>
      data === null
        ? []
        : parseTimeline(data.timeline).filter((entry) => entry.source !== "message"),
    [data],
  );

  const body = (() => {
    if (read.diagnostic !== null) {
      return (
        <ListMessage
          icon="exclamationmark.triangle"
          title={m(msg("The task could not be read"))}
          detail={linkedDiagnosticWords(read.diagnostic, m)}
        />
      );
    }
    if (read.error !== null && task === null) {
      return (
        <>
          <ListMessage
            icon="exclamationmark.triangle"
            title={m(msg("The task could not be read"))}
            detail={read.error}
          />
          <TextButton label={m(msg("Try again"))} onPress={read.refresh} />
        </>
      );
    }
    if (task === null || card === null || data === null) {
      return (
        <View layout={{ alignItems: "center", paddingTop: 96 }}>
          <ActivityIndicator layout={{ width: 24, height: 24 }} />
        </View>
      );
    }
    const stage = boardLaneTitle(boardLaneOf(card.lane), m, card.state);
    return (
      <>
        <Card key="header">
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text fontSize={13} fontWeight="semibold" color={theme.secondary}>
              {`#${task.number}`}
            </Text>
            <StateChip card={card} />
          </View>
          <Text fontSize={18} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
            {task.title}
          </Text>
          <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
            {[link?.label ?? null, task.card.board.title, stage]
              .filter((item): item is string => item !== null && item !== "")
              .join(" · ")}
          </Text>
          {card.blocker === null ? null : (
            <Text fontSize={13} color={theme.muted} numberOfLines={0}>
              {card.blocker}
            </Text>
          )}
        </Card>
        <Card key="asked">
          <SectionTitle>
            {m(msg({ context: "a board task's description" })`What is asked`)}
          </SectionTitle>
          {task.body.trim() === "" ? (
            <Text fontSize={14} color={theme.muted}>
              {m(msg("No description."))}
            </Text>
          ) : (
            <Markdown
              text={task.body}
              onLinkPress={(url) => {
                if (isWebUrl(url)) openUrl(url);
              }}
            />
          )}
        </Card>
        {task.questions.length === 0 ? null : (
          <Card key="questions">
            <SectionTitle>{m(msg({ context: "a task's open questions" })`Questions`)}</SectionTitle>
            {task.questions.map((question) => (
              <View key={question.seq} layout={{ gap: 4 }}>
                <Said
                  by={`Q${question.seq} · ${question.by}`}
                  at={question.at}
                  text={question.text}
                />
                {question.options.map((option) => (
                  <Text key={option.label} fontSize={13} color={theme.secondary} numberOfLines={0}>
                    {option.meaning ? `• ${option.label}: ${option.meaning}` : `• ${option.label}`}
                  </Text>
                ))}
              </View>
            ))}
          </Card>
        )}
        {data.messages.length === 0 ? null : (
          <Card key="messages">
            <SectionTitle>
              {m(msg({ context: "what was said on a task" })`Conversation`)}
            </SectionTitle>
            {data.messages.map((message) => (
              <Said key={message.seq} by={message.by} at={message.at} text={message.text} />
            ))}
          </Card>
        )}
        {timeline.length === 0 ? null : (
          <Card key="timeline">
            <SectionTitle>{m(msg({ context: "a task's timeline" })`Timeline`)}</SectionTitle>
            {timeline.map((entry) => (
              <Said key={entry.id} by={entry.by} at={entry.at} text={entry.text} />
            ))}
          </Card>
        )}
        {linkedTaskClosed(task) && link?.access !== "read-only" ? null : (
          <Text key="read-only" fontSize={13} color={theme.muted} numberOfLines={0}>
            {link?.access === "read-only"
              ? m(msg("This link is read-only."))
              : m(
                  msg(
                    "Answer or act on another machine's tasks from T3 Code on the web or desktop.",
                  ),
                )}
          </Text>
        )}
      </>
    );
  })();

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: params.title }} />
      <ScrollPage
        paddingTop={8}
        paddingBottom={28}
        paddingHorizontal={16}
        gap={12}
        refreshControl={{ refreshing: false, onRefresh: read.refresh }}
      >
        {body}
      </ScrollPage>
    </View>
  );
}
