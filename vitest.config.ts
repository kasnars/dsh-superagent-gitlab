import { defineConfig } from 'vitest/config'
// Share one React instance across DSH client packages and tests.
export default defineConfig({ resolve: { dedupe: ['react', 'react-dom'] }, test: { ...(process.platform === 'win32' ? { testTimeout: 30_000, hookTimeout: 30_000 } : {}), include: ['tests/**/*.spec.{ts,tsx}'] } })
