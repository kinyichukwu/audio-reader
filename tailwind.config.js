/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      fontFamily: {
        headline: ['Manrope', 'sans-serif'],
        body: ['"Work Sans"', 'sans-serif'],
        label: ['Inter', 'sans-serif'],
        sans: ['"Work Sans"', 'sans-serif'],
      },
      colors: {
        // Auditory Architect tokens — tonal layering via theme CSS RGB triplets
        primary: 'rgb(var(--aa-primary) / <alpha-value>)',
        'primary-container': 'rgb(var(--aa-primary-container) / <alpha-value>)',
        'primary-dim': 'rgb(var(--aa-primary-dim) / <alpha-value>)',
        'on-primary': 'rgb(var(--aa-on-primary) / <alpha-value>)',
        'on-primary-container': 'rgb(var(--aa-on-primary-container) / <alpha-value>)',
        secondary: 'rgb(var(--aa-secondary) / <alpha-value>)',
        'secondary-dim': 'rgb(var(--aa-secondary-dim) / <alpha-value>)',
        'secondary-container': 'rgb(var(--aa-secondary-container) / <alpha-value>)',
        'on-secondary': 'rgb(var(--aa-on-secondary) / <alpha-value>)',
        'on-secondary-container': 'rgb(var(--aa-on-secondary-container) / <alpha-value>)',
        tertiary: 'rgb(var(--aa-tertiary) / <alpha-value>)',
        'tertiary-container': 'rgb(var(--aa-tertiary-container) / <alpha-value>)',
        'on-tertiary-container': 'rgb(var(--aa-on-tertiary-container) / <alpha-value>)',
        error: 'rgb(var(--aa-error) / <alpha-value>)',
        'error-container': 'rgb(var(--aa-error-container) / <alpha-value>)',
        'on-error-container': 'rgb(var(--aa-on-error-container) / <alpha-value>)',
        background: 'rgb(var(--aa-background) / <alpha-value>)',
        'on-background': 'rgb(var(--aa-on-background) / <alpha-value>)',
        surface: 'rgb(var(--aa-surface) / <alpha-value>)',
        'surface-bright': 'rgb(var(--aa-surface-bright) / <alpha-value>)',
        'surface-dim': 'rgb(var(--aa-surface-dim) / <alpha-value>)',
        'surface-container-lowest': 'rgb(var(--aa-surface-lowest) / <alpha-value>)',
        'surface-container-low': 'rgb(var(--aa-surface-low) / <alpha-value>)',
        'surface-container': 'rgb(var(--aa-surface-container) / <alpha-value>)',
        'surface-container-high': 'rgb(var(--aa-surface-high) / <alpha-value>)',
        'surface-container-highest': 'rgb(var(--aa-surface-highest) / <alpha-value>)',
        'on-surface': 'rgb(var(--aa-on-surface) / <alpha-value>)',
        'on-surface-variant': 'rgb(var(--aa-on-surface-variant) / <alpha-value>)',
        outline: 'rgb(var(--aa-outline) / <alpha-value>)',
        'outline-variant': 'rgb(var(--aa-outline-variant) / <alpha-value>)',
        'inverse-surface': 'rgb(var(--aa-inverse-surface) / <alpha-value>)',
      },
      borderRadius: {
        'xl': '0.75rem',
      },
      boxShadow: {
        'ambient': '0 8px 32px -4px rgb(var(--aa-on-surface) / 0.08)',
        'ambient-lg': '0 16px 48px -8px rgb(var(--aa-on-surface) / 0.12)',
      },
      backgroundImage: {
        'primary-gradient': 'linear-gradient(135deg, rgb(var(--aa-primary)) 0%, rgb(var(--aa-primary-gradient-end)) 100%)',
      },
    },
  },
  plugins: [],
}
