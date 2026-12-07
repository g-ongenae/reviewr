import { useColorScheme } from 'react-native';

const light = {
  accent: '#db2777',
  /** The accent of a pressed primary button, as the web's hover. */
  accentDark: '#be185d',
  background: '#ffffff',
  surface: '#f4f4f5',
  /** A card over the background, as the web's writing stats panel. */
  card: '#ffffff',
  border: '#e4e4e7',
  text: '#18181b',
  muted: '#71717a',
  danger: '#dc2626',
  errorInk: '#b91c1c',
  errorSurface: '#fef2f2',
  errorBorder: '#fecaca',
  errorDetail: '#52525b',
  warning: '#fef3c7',
  /** The merge screen's sides, as on the web: this device's changes on pink, the other device's on blue. */
  mineTint: '#fce7f3',
  theirs: '#2563eb',
  theirsTint: '#dbeafe',
};

export type Theme = typeof light;

const dark: Theme = {
  ...light,
  background: '#18181b',
  surface: '#27272a',
  card: '#202024',
  border: '#3f3f46',
  text: '#f4f4f5',
  muted: '#a1a1aa',
  errorInk: '#fca5a5',
  errorSurface: '#321f23',
  errorBorder: '#542b32',
  errorDetail: '#d4d4d8',
  warning: '#422006',
  mineTint: '#4a1d34',
  theirs: '#60a5fa',
  theirsTint: '#1e3a5f',
};

export const useTheme = (): Theme => (useColorScheme() === 'dark' ? dark : light);
