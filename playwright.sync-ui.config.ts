import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'sync-current-state.spec.ts',
  webServer: {
    command: 'vite --config vitest.sync-ui.config.ts --host 127.0.0.1 --port 43718 --strictPort',
    url: 'http://127.0.0.1:43718/tests/e2e/sync-current-state.html'
  },
  use: { baseURL: 'http://127.0.0.1:43718' }
})
