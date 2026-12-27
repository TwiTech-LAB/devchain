/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: ['class'],
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    container: {
      center: true,
      padding: '2rem',
      screens: {
        '2xl': '1400px',
      },
    },
    extend: {
      colors: {
        border: 'hsl(var(--border))',
        input: 'hsl(var(--input))',
        ring: 'hsl(var(--ring))',
        background: 'hsl(var(--background))',
        foreground: 'hsl(var(--foreground))',
        primary: {
          DEFAULT: 'hsl(var(--primary))',
          foreground: 'hsl(var(--primary-foreground))',
        },
        secondary: {
          DEFAULT: 'hsl(var(--secondary))',
          foreground: 'hsl(var(--secondary-foreground))',
        },
        destructive: {
          DEFAULT: 'hsl(var(--destructive))',
          foreground: 'hsl(var(--destructive-foreground))',
        },
        muted: {
          DEFAULT: 'hsl(var(--muted))',
          foreground: 'hsl(var(--muted-foreground))',
        },
        accent: {
          DEFAULT: 'hsl(var(--accent))',
          foreground: 'hsl(var(--accent-foreground))',
        },
        popover: {
          DEFAULT: 'hsl(var(--popover))',
          foreground: 'hsl(var(--popover-foreground))',
        },
        card: {
          DEFAULT: 'hsl(var(--card))',
          foreground: 'hsl(var(--card-foreground))',
        },
        terminal: {
          DEFAULT: 'hsl(var(--terminal-background))',
          foreground: 'hsl(var(--terminal-foreground))',
        },
        canvas: 'hsl(var(--canvas))',
        shell: 'hsl(var(--shell))',
        group: 'hsl(var(--group))',
        selected: {
          DEFAULT: 'hsl(var(--selected))',
          foreground: 'hsl(var(--selected-foreground))',
        },
        // --overlay and --switch-off carry their own alpha, so they take no opacity modifier.
        overlay: 'hsl(var(--overlay))',
        'status-ok': 'hsl(var(--status-ok) / <alpha-value>)',
        'status-warn': 'hsl(var(--status-warn) / <alpha-value>)',
        'status-danger': 'hsl(var(--status-danger) / <alpha-value>)',
        'status-info': 'hsl(var(--status-info) / <alpha-value>)',
        'switch-off': 'hsl(var(--switch-off))',
        // Series colours of the Analytics charts. For marks only, never for text.
        role: {
          planning: 'hsl(var(--role-planning) / <alpha-value>)',
          building: 'hsl(var(--role-building) / <alpha-value>)',
          review: 'hsl(var(--role-review) / <alpha-value>)',
          managing: 'hsl(var(--role-managing) / <alpha-value>)',
        },
      },
      // `text-destructive` reads --destructive-text, a text-safe red; fills, borders and rings keep
      // the button red --destructive. In Dark the two values differ.
      textColor: {
        // Deep-merged with colors.destructive, so text-destructive-foreground still resolves.
        destructive: {
          DEFAULT: 'hsl(var(--destructive-text) / <alpha-value>)',
        },
      },
      fontFamily: {
        mono: [
          'var(--font-mono)',
          'SFMono-Regular',
          'Menlo',
          'Monaco',
          'Consolas',
          'Liberation Mono',
          'Courier New',
          'monospace',
        ],
      },
      borderRadius: {
        lg: 'var(--radius)',
        md: 'calc(var(--radius) - 2px)',
        sm: 'calc(var(--radius) - 4px)',
      },
      keyframes: {
        'accordion-down': {
          from: { height: 0 },
          to: { height: 'var(--radix-accordion-content-height)' },
        },
        'accordion-up': {
          from: { height: 'var(--radix-accordion-content-height)' },
          to: { height: 0 },
        },
        // One slow blink for activity indicators; the phone uses the same 4 s
        // (ACTIVITY_PULSE_MS in the mobile app's agent-status-dot.ts).
        'activity-pulse': {
          '0%, 100%': { opacity: '1' },
          '50%': { opacity: '0.35' },
        },
        'busy-halo': {
          '0%, 100%': {
            borderColor: 'hsl(var(--primary) / 0.45)',
            boxShadow: '0 0 6px hsl(var(--primary) / 0.22)',
          },
          '50%': {
            borderColor: 'rgb(34 211 238 / 0.65)',
            boxShadow: '0 0 10px rgb(34 211 238 / 0.38)',
          },
        },
      },
      animation: {
        'accordion-down': 'accordion-down 0.2s ease-out',
        'accordion-up': 'accordion-up 0.2s ease-out',
        'activity-pulse': 'activity-pulse 4s ease-in-out infinite',
        'busy-halo': 'busy-halo 5s ease-in-out infinite',
      },
    },
  },
  plugins: [
    require('@tailwindcss/forms'),
    require('@tailwindcss/typography'),
    function ({ addVariant }) {
      addVariant('sidebar-collapsed', '.sidebar-collapsed &');
    },
  ],
};
