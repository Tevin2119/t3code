import { useAtomValue } from "@effect/atom-react";
import { msg, type Msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import type { MessageResolver } from "../../i18n/messages.ts";
import { useMessages } from "../../i18n/messages.ts";
import { selectSplitDetail, type SplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { deliveryEnvironmentsAtom } from "../../state/deliveryBoard.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import type { BoardRoutes } from "./boardRoutes.ts";

const BOARDS_TITLE = msg({ context: "screen title, delivery boards" })`Boards`;

/** Settings' row for the delivery boards, a shorter way in than each environment's page. */
export function deliveryBoardsSettingsRow(m: MessageResolver) {
  return {
    id: "delivery-boards",
    icon: "square.stack.3d.up",
    title: m(BOARDS_TITLE),
    terms: [
      msg({ context: "settings search keyword" })`delivery`,
      msg({ context: "settings search keyword" })`board tasks`,
    ] satisfies ReadonlyArray<string | Msg>,
    open: (navigation: unknown, role: SplitRole | null) =>
      selectSplitDetail<BoardRoutes, "Boards">(
        navigation as StackNavigationProp<BoardRoutes>,
        role,
        "Boards",
      ),
  };
}

/** The connected environments with delivery on, each opening its Board. */
export function BoardsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const environments = useAtomValue(deliveryEnvironmentsAtom);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(BOARDS_TITLE) }} />
      <ScrollPage paddingTop={8} paddingBottom={28} paddingHorizontal={16} gap={12}>
        {environments.length === 0 ? (
          <ListMessage
            icon="square.stack.3d.up"
            title={m(msg("No connected environment has delivery turned on"))}
            detail={m(msg("Turn it on in an environment's server settings to see its board."))}
          />
        ) : (
          <GroupedSection>
            {environments.map((environment) => (
              <GroupedRow
                key={environment.environmentId}
                icon="square.stack.3d.up"
                title={environment.environmentLabel}
                chevron
                onPress={() =>
                  navigation.push("Board", { environmentId: environment.environmentId })
                }
              />
            ))}
          </GroupedSection>
        )}
      </ScrollPage>
    </View>
  );
}
