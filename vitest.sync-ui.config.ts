import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [vue()],
  test: {
    include: ['tests/sync-current-state.test.ts', 'tests/status-visibility.test.ts'],
    environment: 'jsdom',
    coverage: {
      include: ['components/SyncCurrentState.vue', 'components/StatusVisibility.vue', 'i18n/sync.ts', 'i18n/status-visibility.ts'],
      thresholds: { statements: 80, branches: 80, functions: 80, lines: 80 }
    }
  }
})
