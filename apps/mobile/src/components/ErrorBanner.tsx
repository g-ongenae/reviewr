import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { CloseIcon, WarningIcon } from '@/components/ToolbarIcons';
import { useTheme } from '@/lib/theme';

interface Props {
  title: string;
  detail: string;
  shortLabel: string;
  visibility?: { expanded: boolean; setExpanded: (expanded: boolean) => void };
}

export const ErrorBanner = ({ title, detail, shortLabel, visibility }: Props) => {
  const theme = useTheme();
  const [localExpanded, setLocalExpanded] = useState(true);
  const [showLabel, setShowLabel] = useState(false);
  const expanded = visibility?.expanded ?? localExpanded;
  const setExpanded = visibility?.setExpanded ?? setLocalExpanded;
  const Icon = expanded ? CloseIcon : WarningIcon;

  return (
    <View
      style={
        expanded
          ? [styles.banner, { backgroundColor: theme.errorSurface, borderColor: theme.errorBorder }]
          : styles.collapsed
      }
    >
      {expanded && (
        <>
          <View style={styles.symbol} accessible={false}>
            <WarningIcon color={theme.errorInk} size={18} />
          </View>
          <View style={styles.copy} accessibilityLiveRegion="polite">
            <Text style={[styles.title, { color: theme.text }]}>{title}</Text>
            <Text style={{ color: theme.errorDetail }}>{detail}</Text>
          </View>
        </>
      )}
      {!expanded && showLabel && (
        <Text
          accessible={false}
          style={[styles.tooltip, { backgroundColor: theme.background, borderColor: theme.border, color: theme.text }]}
        >
          {shortLabel}
        </Text>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={expanded ? `Dismiss: ${title}` : shortLabel}
        accessibilityHint={expanded ? undefined : 'Shows the error details'}
        accessibilityState={{ expanded }}
        onPress={() => {
          setShowLabel(false);
          setExpanded(!expanded);
        }}
        onHoverIn={() => setShowLabel(!expanded)}
        onHoverOut={() => setShowLabel(false)}
        onFocus={() => setShowLabel(!expanded)}
        onBlur={() => setShowLabel(false)}
        onLongPress={expanded ? undefined : () => setShowLabel(true)}
        onPressOut={() => setShowLabel(false)}
        style={({ pressed }) => [styles.control, pressed && { backgroundColor: theme.errorBorder }]}
      >
        <Icon color={theme.errorInk} size={expanded ? 16 : 18} />
      </Pressable>
    </View>
  );
};

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    paddingStart: 12,
    paddingEnd: 4,
    paddingVertical: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  symbol: { marginTop: 10 },
  copy: { flex: 1, gap: 2, paddingVertical: 8 },
  title: { fontWeight: '600', fontSize: 15 },
  collapsed: { flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', paddingHorizontal: 4 },
  control: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 6 },
  tooltip: {
    flexShrink: 1,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 13,
  },
});
