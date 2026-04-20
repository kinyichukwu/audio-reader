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
        // Auditory Architect tokens — tonal layering, no borders
        primary: '#575f75',
        'primary-container': '#dae2fd',
        'primary-dim': '#4b5369',
        'on-primary': '#f9f8ff',
        'on-primary-container': '#4a5167',
        secondary: '#005bc4',
        'secondary-dim': '#004fad',
        'secondary-container': '#d8e2ff',
        'on-secondary': '#f9f8ff',
        'on-secondary-container': '#004eaa',
        tertiary: '#865400',
        'tertiary-container': '#f8a010',
        'on-tertiary-container': '#4a2c00',
        error: '#a83836',
        'error-container': '#fa746f',
        'on-error-container': '#6e0a12',
        background: '#faf8fe',
        'on-background': '#30323b',
        surface: '#faf8fe',
        'surface-bright': '#faf8fe',
        'surface-dim': '#d9d9e4',
        'surface-container-lowest': '#ffffff',
        'surface-container-low': '#f4f3fa',
        'surface-container': '#eeedf6',
        'surface-container-high': '#e8e7f1',
        'surface-container-highest': '#e1e2ed',
        'on-surface': '#30323b',
        'on-surface-variant': '#5d5f68',
        outline: '#797a84',
        'outline-variant': '#b0b1bc',
        'inverse-surface': '#0d0e12',
      },
      borderRadius: {
        'xl': '0.75rem',
      },
      boxShadow: {
        'ambient': '0 8px 32px -4px rgba(48, 50, 59, 0.06)',
        'ambient-lg': '0 16px 48px -8px rgba(48, 50, 59, 0.08)',
      },
      backgroundImage: {
        'primary-gradient': 'linear-gradient(15deg, #575f75 0%, #dae2fd 100%)',
      },
    },
  },
  plugins: [],
}
