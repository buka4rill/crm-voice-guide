import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// In dev, API calls go to the Nest server. In production Nest serves this app.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: { '/api': 'http://localhost:3000' },
  },
})
