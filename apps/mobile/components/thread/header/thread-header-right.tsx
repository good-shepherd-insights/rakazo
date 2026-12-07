import { t } from "@lingui/core/macro";
import type { NativeStackNavigationOptions } from "expo-router";
import { Pressable } from "react-native";
import { iosAtLeast } from "../../../lib/native/native-controls";
import { NativeSymbol } from "../../native/native-symbol";

/**
 * A chat header's right side: the group's settings button in a group, nothing in a bot chat.
 * The bot's own actions live in its profile, which the title
 * opens. The chat route declares it when the screen is created, so the title is centred against
 * it from the first frame; both use this one builder so the item never changes shape.
 */
export function threadHeaderRight({
  inGroup,
  readOnly,
  color,
  onGroupSettings,
}: {
  inGroup: boolean;
  readOnly: boolean;
  color: string;
  onGroupSettings: () => void;
}): NativeStackNavigationOptions {
  const label = t`Group settings`;
  const onPress = onGroupSettings;
  // Undefined, not an empty list, so an older iOS header keeps a Restore button set elsewhere.
  if (readOnly || !inGroup) return { headerRight: undefined, unstable_headerRightItems: undefined };
  return {
    ...(iosAtLeast(26)
      ? {
          unstable_headerRightItems: () => [
            {
              type: "button" as const,
              label,
              accessibilityLabel: label,
              icon: { type: "sfSymbol" as const, name: "gearshape" },
              onPress,
            },
          ],
        }
      : { unstable_headerRightItems: undefined }),
    headerRight: () => (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        hitSlop={8}
        onPress={onPress}
      >
        <NativeSymbol ios="gearshape" android="settings-outline" size={21} color={color} />
      </Pressable>
    ),
  };
}
