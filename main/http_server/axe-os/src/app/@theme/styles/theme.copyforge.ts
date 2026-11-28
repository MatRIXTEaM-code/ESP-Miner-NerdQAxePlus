import { NbJSThemeOptions, COSMIC_THEME as baseTheme } from '@nebular/theme';

// JS theme for CopyForge: chart colours consumed by the chart code.
export const COPYFORGE_THEME = {
  name: 'copyforge',
  base: 'cosmic',
  variables: {
    ...baseTheme.variables,
  },
} as NbJSThemeOptions;
