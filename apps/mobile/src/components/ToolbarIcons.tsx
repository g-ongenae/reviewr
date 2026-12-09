import type { ReactNode } from 'react';
import Svg, { Circle, Path, Rect } from 'react-native-svg';

/**
 * The web's toolbar icons (apps/web/src/components/ToolbarIcons.tsx), with the same paths and the same 16 pt size: both
 * apps draw the same.
 */
const Icon = ({ color, size = 16, children }: { color: string; size?: number; children: ReactNode }) => (
  <Svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke={color}
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    {children}
  </Svg>
);

export type IconProps = { color: string; size?: number };

/** "triangle-alert" from Lucide (ISC licence). */
export const WarningIcon = (props: IconProps) => (
  <Icon {...props}>
    <Path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3M12 9v4m0 4h.01" />
  </Icon>
);

/** "cloud-off" from Lucide (ISC licence). */
export const CloudOffIcon = (props: IconProps) => (
  <Icon {...props}>
    <Path d="m2 2 20 20M5.782 5.782A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.307-.193M21.532 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7.008 7.008 0 0 0 10 5.07" />
  </Icon>
);

export const CloseIcon = (props: IconProps) => (
  <Icon {...props}>
    <Path d="M18 6 6 18M6 6l12 12" />
  </Icon>
);

/** A commit line: the document's revisions. */
export const HistoryIcon = (props: IconProps) => (
  <Icon {...props}>
    <Path d="M6 3v12" />
    <Circle cx="18" cy="6" r="3" />
    <Circle cx="6" cy="18" r="3" />
    <Path d="M18 9a9 9 0 0 1-9 9" />
  </Icon>
);

export const TrashIcon = (props: IconProps) => (
  <Icon {...props}>
    <Path d="M3 6h18" />
    <Path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
    <Path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    <Path d="M10 11v6M14 11v6" />
  </Icon>
);

export const SaveIcon = (props: IconProps) => (
  <Icon {...props}>
    <Path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
    <Path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7" />
    <Path d="M7 3v4a1 1 0 0 0 1 1h7" />
  </Icon>
);

/** A bar chart: the writing stats. The web draws it 18 pt wide. */
export const StatsIcon = ({ size = 18, ...props }: IconProps) => (
  <Icon size={size} {...props}>
    <Rect x="3" y="3" width="18" height="18" rx="2" />
    <Path d="M8 16v-4M12 16V8M16 16v-6" />
  </Icon>
);

export const ChevronIcon = (props: IconProps) => (
  <Icon {...props}>
    <Path d="m6 9 6 6 6-6" />
  </Icon>
);
