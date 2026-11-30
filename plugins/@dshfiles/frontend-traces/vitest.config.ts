import { defineConfig } from 'vitest/config'

// The scripts' tests run under node:test (`pnpm test` runs both); vitest owns src/.
export default defineConfig({ test: { include: ['src/**/*.test.ts'] } })
