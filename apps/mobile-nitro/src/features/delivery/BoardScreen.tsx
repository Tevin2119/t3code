import { useAtomValue } from "@effect/atom-react";
import { regroupLanes } from "@t3tools/client-runtime/delivery/board-lanes";
import { parseBoard, type DeliveryCard } from "@t3tools/client-runtime/delivery/delivery";
import { boardSetOf } from "@t3tools/client-runtime/delivery/delivery-board";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useDeliveryBoardEnabled, useDeliveryRead } from "../../state/deliveryBoard.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { ButtonChip, ChipRow } from "../../ui/MenuChips.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { reconnectEnvironment } from "../settings/environmentActions.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import {
  boardLanesPath,
  boardMenuItems,
  boardRefusedAsGone,
  cardAge,
  cardSeatDriver,
  cardStateLabel,
  chosenBoardSet,
  laneLabel,
  rememberedBoardGone,
  shownLane,
  withBoardChoice,
} from "./board.logic.ts";
import { boardMenuSelection, linkedMenuItems } from "./linked.logic.ts";
import { useLinkedBoards } from "./useLinkedDelivery.ts";

type Navigation = StackNavigationProp<DetailRoutes>;

const rememberBoard = (environmentId: string, set: string) =>
  void savePreferences({
    deliveryBoardChoices: withBoardChoice(
      readPreferences().deliveryBoardChoices,
      environmentId,
      set,
    ),
  });

/** web's polls: 4 s while the board shows. */
const BOARD_POLL_MS = 4_000;

export function StateChip(props: { readonly card: DeliveryCard }) {
  const theme = useTheme();
  const m = useMessages();
  const waiting = props.card.waitingOn === "person" && props.card.lane !== "draft";
  return (
    <View
      layout={{ paddingLeft: 8, paddingRight: 8, paddingTop: 2, paddingBottom: 2 }}
      style={{
        background: waiting ? theme.warningBackground : theme.groupedCard,
        cornerRadius: 8,
      }}
    >
      <Text
        fontSize={11}
        fontWeight="semibold"
        color={waiting ? theme.warningForeground : theme.secondary}
        numberOfLines={1}
      >
        {cardStateLabel(props.card, m)}
      </Text>
    </View>
  );
}

export const BoardCard = memo(function BoardCard(props: {
  readonly card: DeliveryCard;
  readonly now: number;
  readonly onOpen: (card: DeliveryCard) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { card } = props;
  const seat = cardSeatDriver(card);
  const age = cardAge(card.updated, props.now, m);
  return (
    <Pressable
      onPress={() => props.onOpen(card)}
      layout={{ gap: 6, padding: 14, borderWidth: 1 }}
      style={{ background: theme.card, borderColor: theme.border, cornerRadius: 14 }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text fontSize={12} fontWeight="semibold" color={theme.secondary}>
          {`#${card.number}`}
        </Text>
        <StateChip card={card} />
        <View layout={{ flex: 1 }} />
        {age === null ? null : (
          <Text fontSize={12} color={theme.tertiary}>
            {age}
          </Text>
        )}
      </View>
      <Text fontSize={15} fontWeight="semibold" color={theme.foreground} numberOfLines={3}>
        {card.title}
      </Text>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
          {card.team}
        </Text>
        {seat === null ? null : (
          <>
            <Text fontSize={12} color={theme.tertiary}>
              {"·"}
            </Text>
            <ProviderIcon driver={seat.driver ?? "unknown"} size={14} />
            <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
              {seat.seat}
            </Text>
          </>
        )}
      </View>
    </Pressable>
  );
});

/**
 * web's BoardPage on a phone, read-only: one lane at a time, picked from a row of lanes with
 * their counts. The board is chosen from the title's menu and remembered per environment.
 */
export function BoardScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const { environmentId } = useRoute().params as DetailRoutes["Board"];
  const focused = useIsFocused();
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const connected = presentation?.connection.phase === "connected";
  const enabled = useDeliveryBoardEnabled(environmentId);
  const saved = useAtomValue(preferencesAtom).deliveryBoardChoices;
  const [listed, setListed] = useState<ReadonlyArray<{
    readonly id: string;
    readonly title: string;
  }> | null>(null);
  const set = chosenBoardSet(saved, environmentId, listed);
  const board = useDeliveryRead(environmentId, connected && enabled ? boardLanesPath(set) : null, {
    pollMs: BOARD_POLL_MS,
    polling: focused,
    m,
  });
  const parsed = useMemo(() => parseBoard(board.body), [board.body]);
  // The boards last read stay listed while another one is read.
  if (parsed !== null && parsed.sets !== listed) setListed(parsed.sets);
  const lanes = useMemo(() => regroupLanes(parsed?.lanes ?? []), [parsed]);
  const [picked, setPicked] = useState<string | null>(null);
  const lane = shownLane(lanes, picked);
  const now = useNowMinuteMs();

  const chosen = listed?.find((item) => item.id === set);
  // Linked machines' shared boards join the picker under each machine's name, as on web.
  const linked = useLinkedBoards(connected && enabled ? environmentId : null, m);
  const linkedItems = linkedMenuItems(linked.links, linked.error !== null, m);
  const menuItems =
    linkedItems.length === 0
      ? boardMenuItems(listed, set)
      : (boardMenuItems(listed, set) ?? [{ id: set, title: chosen?.title ?? set }]);
  const chooseBoard = (id: string) => {
    setPicked(null);
    rememberBoard(environmentId, id);
  };
  // A board removed elsewhere, refused by the engine or gone from its listing, is forgotten in
  // the saved preferences, as web resets its store.
  const forget =
    boardRefusedAsGone(board.error, set) || rememberedBoardGone(saved, environmentId, listed);
  useEffect(() => {
    if (forget) rememberBoard(environmentId, boardSetOf(""));
  }, [environmentId, forget]);
  const openCard = useCallback(
    (card: DeliveryCard) =>
      navigation.navigate("BoardTask", { environmentId, taskId: card.id, title: card.title }),
    [environmentId, navigation],
  );

  const navBar = (
    <NavigationBar
      title={{
        text: m(msg({ context: "screen title, the delivery board" })`Board`),
        ...(chosen === undefined ? {} : { subtitle: chosen.title }),
        ...(menuItems !== null
          ? {
              menu: {
                items: [
                  ...menuItems.map((item) => ({
                    id: item.id,
                    title: item.title,
                    group: m(msg({ context: "menu section, delivery boards" })`Boards`),
                    on: item.id === set,
                  })),
                  ...linkedItems.map((item) => ({ ...item, on: false })),
                ],
                onSelect: (id: string) => {
                  const linkedBoard = boardMenuSelection(id);
                  if (linkedBoard.kind === "retry-linked") return linked.refresh();
                  if (linkedBoard.kind === "board") return chooseBoard(linkedBoard.id);
                  if (linkedBoard.kind === "none") return;
                  const machine = linkedItems.find((item) => item.id === id);
                  navigation.push("LinkedBoard", {
                    environmentId,
                    peerEnvironmentId: linkedBoard.peerEnvironmentId as EnvironmentId,
                    boardId: linkedBoard.boardId,
                    title:
                      linkedBoard.boardId === null
                        ? (machine?.group ?? m(msg("Linked machine")))
                        : (machine?.title ?? m(msg("Linked board"))),
                  });
                },
              },
            }
          : {}),
      }}
      {...(connected && enabled
        ? {
            actions: {
              items: [
                {
                  id: "deployments",
                  title: m(msg({ context: "screen title, delivery deployments" })`Deployments`),
                  systemImage: "shippingbox",
                },
              ],
              onSelect: () => navigation.push("Deployments", { environmentId }),
            },
          }
        : {})}
    />
  );

  const body = (() => {
    if (!connected) {
      const label = presentation?.entry.target.label ?? m(msg("Environment"));
      return (
        <>
          <ListMessage
            icon="bolt.horizontal.circle"
            title={m(msg`${{ environment: label }} is disconnected`)}
            detail={m(msg("Reconnect the environment to load the board."))}
          />
          <TextButton
            label={m(msg("Retry now"))}
            onPress={() => reconnectEnvironment(environmentId)}
          />
        </>
      );
    }
    if (!enabled) {
      return (
        <ListMessage
          icon="square.stack.3d.up"
          title={m(msg("Delivery is turned off for this environment"))}
          detail={m(msg("Turn it on in the server settings to see the board."))}
        />
      );
    }
    if (parsed === null && board.error !== null) {
      return (
        <>
          <ListMessage
            icon="exclamationmark.triangle"
            title={
              board.unreachable
                ? m(msg("Delivery engine not reachable"))
                : m(msg("The board could not be read"))
            }
            detail={board.error}
          />
          <TextButton label={m(msg("Try again"))} onPress={board.refresh} />
        </>
      );
    }
    // A read without lanes shows an empty board, as on web; only no answer yet is loading.
    if (board.isPending) {
      return (
        <View layout={{ alignItems: "center", paddingTop: 96 }}>
          <ActivityIndicator layout={{ width: 24, height: 24 }} />
        </View>
      );
    }
    if (lanes.every((item) => item.cards.length === 0)) {
      return (
        <ListMessage
          icon="square.stack.3d.up"
          title={m(msg("Nothing on this board yet"))}
          detail={m(msg("Tasks filed on this environment show up here."))}
        />
      );
    }
    return null;
  })();

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {navBar}
      <ScrollPage
        gap={10}
        paddingBottom={28}
        refreshControl={{ refreshing: false, onRefresh: board.refresh }}
      >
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
            {board.error === null ? null : (
              <Text
                key="stale"
                fontSize={13}
                color={theme.danger}
                numberOfLines={0}
                layout={{ paddingLeft: 16, paddingRight: 16 }}
              >
                {board.error}
              </Text>
            )}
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
