import type { Config } from 'tailwindcss';

const v = (name: string) => `var(--${name})`;

export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  darkMode: ['class', '[data-theme="dark"]'],
  theme: {
    extend: {
      colors: {
        app: v('bg-app'),
        surface: { DEFAULT: v('bg-surface'), subtle: v('bg-surface-subtle'), hover: v('bg-surface-hover') },
        border: { subtle: v('border-subtle'), strong: v('border-strong') },
        fg: { DEFAULT: v('text-primary'), secondary: v('text-secondary'), muted: v('text-muted') },
        brand: {
          DEFAULT: v('brand-primary'),
          hover: v('brand-primary-hover'),
          soft: v('brand-primary-soft'),
          on: v('brand-text-on-primary'),
        },
        nav: { bg: v('nav-bg'), icon: v('nav-icon-default'), activebg: v('nav-icon-active-bg'), activefg: v('nav-icon-active-fg') },
        pill: {
          'dept-bg': v('pill-dept-bg'),
          'dept-fg': v('pill-dept-fg'),
          'floating-bg': v('pill-floating-bg'),
          'floating-fg': v('pill-floating-fg'),
          'floating-border': v('pill-floating-border'),
          'dedicated-bg': v('pill-dedicated-bg'),
          'dedicated-fg': v('pill-dedicated-fg'),
          'dedicated-border': v('pill-dedicated-border'),
          'review-bg': v('pill-review-bg'),
          'review-fg': v('pill-review-fg'),
        },
        cell: {
          active: v('cell-bg-active'),
          'active-alt': v('cell-bg-active-alt'),
          warn: v('cell-bg-warn'),
          exam: v('cell-bg-exam'),
          completed: v('cell-bg-completed'),
          'fg-completed': v('cell-fg-completed'),
          border: v('cell-border'),
        },
      },
      // Brand-coloured text uses its own token: in dark mode it must be lighter than the brand fill behind white text.
      textColor: { brand: { DEFAULT: v('brand-text') } },
      borderRadius: { sm: v('radius-sm'), md: v('radius-md'), lg: v('radius-lg'), pill: v('radius-pill') },
      boxShadow: { card: v('shadow-card'), popover: v('shadow-popover') },
      fontFamily: { sans: v('font-sans'), mono: v('font-mono') },
      fontSize: { xs: v('text-xs'), sm: v('text-sm'), base: v('text-base'), lg: v('text-lg'), xl: v('text-xl') },
    },
  },
  plugins: [],
} satisfies Config;
