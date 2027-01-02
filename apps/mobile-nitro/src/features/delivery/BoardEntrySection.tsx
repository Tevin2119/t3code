import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useDeliveryBoardEnabled } from "../../state/deliveryBoard.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";

/** The environment's Board, offered only where its server has delivery turned on, as on web. */
export function BoardEntrySection(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const enabled = useDeliveryBoardEnabled(props.environmentId);
  if (!enabled) return null;
  return (
    <GroupedSection title={m(msg({ context: "settings section, delivery board" })`Delivery`)}>
      <GroupedRow
        icon="square.stack.3d.up"
        title={m(msg({ context: "screen title, the delivery board" })`Board`)}
        chevron
        onPress={() => navigation.navigate("Board", { environmentId: props.environmentId })}
      />
    </GroupedSection>
  );
}
