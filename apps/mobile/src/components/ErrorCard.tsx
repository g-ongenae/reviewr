import { useState, type ComponentType } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { CloseIcon, WarningIcon, type IconProps } from '@/components/ToolbarIcons';
import { useTheme } from '@/lib/theme';

interface Props {
  title: string;
  detail: string;
  /** What the warning sign left by a closed card says on a long press, e.g. "Offline". */
  shortLabel: string;
  /** The card's symbol: a warning sign by default. */
  icon?: ComponentType<IconProps>;
  /**
   * `inline` stands in the page, where what failed would be: a flat card whose closed sign is at the start.
   * `notification` floats at the bottom of the screen: a lifted card whose closed sign is at the end.
   */
  placement?: 'inline' | 'notification';
}

/**
 * An error, on the notification card: it can be closed, which leaves a red warning sign that names the error on a long
 * press and opens the card again. It goes away with the error.
 */
export const ErrorCard = ({
  title,
  detail,
  shortLabel,
  icon: Symbol = WarningIcon,
  placement = 'notification',
}: Props) => {
  const theme = useTheme();
  const [open, setOpen] = useState(true);
  const [showLabel, setShowLabel] = useState(false);
  const inline = placement === 'inline';

  if (open) {
    return (
      <View
        accessibilityRole="alert"
        accessibilityLiveRegion="polite"
        style={[
          styles.card,
          inline && styles.flat,
          { backgroundColor: theme.card, borderColor: theme.border, borderLeftColor: theme.errorInk },
        ]}
      >
        <View style={styles.symbol}>
          <Symbol color={theme.errorInk} size={18} />
        </View>
        <View style={styles.copy}>
          <Text style={[styles.title, { color: theme.text }]}>{title}</Text>
          <Text style={[styles.detail, { color: theme.muted }]}>{detail}</Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Close: ${title}`}
          accessibilityState={{ expanded: true }}
          onPress={() => setOpen(false)}
          hitSlop={4}
          style={({ pressed }) => [styles.control, styles.close, pressed && { backgroundColor: theme.surface }]}
        >
          <CloseIcon color={theme.muted} size={16} />
        </Pressable>
      </View>
    );
  }

  const label = showLabel && (
    <Text accessible={false} style={[styles.tooltip, { backgroundColor: theme.text, color: theme.background }]}>
      {shortLabel}
    </Text>
  );

  return (
    <View style={[styles.closed, inline ? styles.closedInline : styles.closedNotification]}>
      {!inline && label}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={shortLabel}
        accessibilityHint="Shows the error"
        accessibilityState={{ expanded: false }}
        onPress={() => {
          setShowLabel(false);
          setOpen(true);
        }}
        onLongPress={() => setShowLabel(true)}
        onPressOut={() => setShowLabel(false)}
        onHoverIn={() => setShowLabel(true)}
        onHoverOut={() => setShowLabel(false)}
        onFocus={() => setShowLabel(true)}
        onBlur={() => setShowLabel(false)}
        style={({ pressed }) => [styles.control, pressed && { backgroundColor: theme.surface }]}
      >
        <WarningIcon color={theme.errorInk} size={20} />
      </Pressable>
      {inline && label}
    </View>
  );
};

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    paddingVertical: 12,
    paddingStart: 14,
    paddingEnd: 0,
    borderWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: 3,
    borderRadius: 10,
    boxShadow: '0 10px 30px -12px rgba(0, 0, 0, 0.25)',
  },
  flat: { boxShadow: '0 1px 3px rgba(0, 0, 0, 0.06)' },
  symbol: { marginTop: 2 },
  copy: { flex: 1, gap: 2 },
  title: { fontSize: 16, fontWeight: '600' },
  detail: { fontSize: 14, lineHeight: 20 },
  control: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 22 },
  close: { marginVertical: -12, marginEnd: 2 },
  // No gap: the label already stands 12 pt from the sign, at the edge of its target.
  closed: { flexDirection: 'row', alignItems: 'center' },
  // The 44 pt target overhangs, so that the sign itself lines up with the text around it.
  closedInline: { justifyContent: 'flex-start', marginStart: -12 },
  closedNotification: { justifyContent: 'flex-end', marginEnd: -12 },
  tooltip: {
    flexShrink: 1,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    fontSize: 12,
    overflow: 'hidden',
  },
});
