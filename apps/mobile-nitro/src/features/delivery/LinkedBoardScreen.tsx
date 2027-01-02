import type { DeliveryCard } from "@t3tools/client-runtime/delivery/delivery";
import {
  linkedBoardLanes,
  linkedBoardsState,
  linkedDiagnosticLeavesBoard,
  type LinkedBoardsState,
} from "@t3tools/client-runtime/delivery/linked-boards";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useCallback, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ButtonChip, ChipRow } from "../../ui/MenuChips.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { laneLabel, shownLane } from "./board.logic.ts";
import { BoardCard } from "./BoardScreen.tsx";
import { linkedBoardCounts, linkedDiagnosticWords } from "./linked.logic.ts";
import { useLinkedBoard, useLinkedBoards } from "./useLinkedDelivery.ts";

type Navigation = StackNavigationProp<DetailRoutes>;

function Loading() {
  return (
    <View layout={{ alignItems: "center", paddingTop: 96 }}>
      <ActivityIndicator layout={{ width: 24, height: 24 }} />
    </View>
  );
}

/** web's LinkedBoardsList: the machine's shared boards, or why none are listed. */
function MachineBoards(props: {
  readonly state: LinkedBoardsState;
  readonly label: string;
  readonly onChoose: (board: { readonly id: string; readonly title: string }) => void;
  readonly onRefresh: () => void;
}) {
  const m = useMessages();
  const { state } = props;
  switch (state.kind) {
    case "unread":
      return <Loading />;
    case "blocked":
      return (
        <>
          <ListMessage
            icon="exclamationmark.triangle"
            title={m(msg`${{ machine: props.label }} can't be read`)}
            detail={linkedDiagnosticWords(state.diagnostic, m)}
          />
          <TextButton label={m(msg("Try again"))} onPress={props.onRefresh} />
        </>
      );
    case "empty":
      return (
        <ListMessage
          icon="square.stack.3d.up"
          title={m(msg`${{ machine: props.label }} shares no boards`)}
          detail={m(msg("A board shows here once that machine shares it with this one."))}
        />
      );
    case "ready":
      return (
        <View layout={{ paddingLeft: 16, paddingRight: 16 }}>
          <GroupedSection title={m(msg`Shared by ${{ machine: props.label }}`)}>
            {state.boards.map((board) => (
              <GroupedRow
                key={board.id}
                icon="square.stack.3d.up"
                title={board.title}
                subtitle={linkedBoardCounts(board.counts, m)}
                chevron
                onPress={() => props.onChoose(board)}
              />
            ))}
          </GroupedSection>
        </View>
      );
  }
}

/**
 * web's LinkedBoardPage on a phone, read-only: a linked machine's shared boards, read through the
 * environment the Board shows, then the chosen board's lanes one at a time. The machine is not
 * added as an environment, and nothing is sent to it from here.
 */
export function LinkedBoardScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const params = useRoute().params as DetailRoutes["LinkedBoard"];
  const { environmentId, boardId } = params;
  const peerEnvironmentId = EnvironmentId.make(params.peerEnvironmentId);
  const boards = useLinkedBoards(environmentId, m);
  const link = boards.links?.find((item) => item.environmentId === peerEnvironmentId) ?? null;
  const label = link?.label ?? params.title;
  // A machine the finished read no longer lists is no longer linked.
  const state: LinkedBoardsState =
    boards.links !== null && link === null
      ? { kind: "blocked", diagnostic: "not-linked" }
      : linkedBoardsState(link);
  const board = useLinkedBoard(environmentId, peerEnvironmentId, boardId, m);
  const lanes = useMemo(
    () => (board.board === null ? [] : linkedBoardLanes(board.board, false)),
    [board.board],
  );
  const [picked, setPicked] = useState<string | null>(null);
  const lane = shownLane(lanes, picked);
  const now = useNowMinuteMs();
  const openCard = useCallback(
    (card: DeliveryCard) =>
      navigation.push("LinkedTask", {
        environmentId,
        peerEnvironmentId,
        taskId: card.id,
        title: `#${card.number}`,
      }),
    [environmentId, navigation, peerEnvironmentId],
  );
  const chooseBoard = (choice: { readonly id: string; readonly title: string }) =>
    navigation.push("LinkedBoard", {
      environmentId,
      peerEnvironmentId,
      boardId: choice.id,
      title: choice.title,
    });
  const refresh = () => {
    boards.refresh();
    if (boardId !== null) board.refresh();
  };
  const machineBoards = (
    <MachineBoards state={state} label={label} onChoose={chooseBoard} onRefresh={boards.refresh} />
  );

  const body = (() => {
    if (boards.error !== null) {
      return (
        <>
          <ListMessage
            icon="exclamationmark.triangle"
            title={m(msg("The linked machines could not be read"))}
            detail={boards.error}
          />
          <TextButton label={m(msg("Try again"))} onPress={boards.refresh} />
        </>
      );
    }
    if (boardId === null) return machineBoards;
    if (board.diagnostic !== null) {
      // A link that went away gives way to the machine's boards, with why said above them.
      return linkedDiagnosticLeavesBoard(board.diagnostic) ? (
        <>
          <Text
            fontSize={14}
            color={theme.warningForeground}
            numberOfLines={0}
            layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8 }}
          >
            {linkedDiagnosticWords(board.diagnostic, m)}
          </Text>
          {machineBoards}
        </>
      ) : (
        <>
          <ListMessage
            icon="exclamationmark.triangle"
            title={m(msg("This board can't be read"))}
            detail={linkedDiagnosticWords(board.diagnostic, m)}
          />
          <TextButton label={m(msg("Try again"))} onPress={board.refresh} />
        </>
      );
    }
    if (board.error !== null) {
      return (
        <>
          <ListMessage
            icon="exclamationmark.triangle"
            title={m(msg("This board can't be read"))}
            detail={board.error}
          />
          <TextButton label={m(msg("Try again"))} onPress={board.refresh} />
        </>
      );
    }
    if (board.board === null) return <Loading />;
    return null;
  })();

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: params.title, subtitle: label }} />
      <ScrollPage
        gap={10}
        paddingBottom={28}
        refreshControl={{ refreshing: false, onRefresh: refresh }}
      >
        {link?.access === "read-only" ? (
          <Text
            key="read-only"
            fontSize={13}
            color={theme.muted}
            layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8 }}
          >
            {m(msg("This link is read-only."))}
          </Text>
        ) : null}
        {body ?? (
          <>
            <View key="lanes" layout={{ paddingTop: 8, paddingBottom: 2 }}>
              <ChipRow inset={16}>
                {lanes.map((item) => (
                  <ButtonChip
                    key={item.lane}
                    chip={{
                      id: item.lane,
                      label: laneLabel(item, m),
                      count: item.cards.length,
                      active: item.lane === lane?.lane,
                      onPress: () => setPicked(item.lane),
                    }}
                  />
                ))}
              </ChipRow>
            </View>
            {lane === null || lane.cards.length === 0 ? (
              <Text
                key="empty-lane"
                fontSize={14}
                color={theme.secondary}
                layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 24 }}
                textAlign="center"
              >
                {m(msg("No tasks in this lane."))}
              </Text>
            ) : (
              lane.cards.map((card) => (
                <View key={card.id} layout={{ paddingLeft: 16, paddingRight: 16 }}>
                  <BoardCard card={card} now={now} onOpen={openCard} />
                </View>
              ))
            )}
          </>
        )}
      </ScrollPage>
    </View>
  );
}
