// issue 011 M0：rapier 对照 spike 的独立测试配置（不进仓库根的全量门禁）。
import { defineConfig } from 'vitest/config'

export default defineConfig({
  root: import.meta.dirname,
  test: {
    include: ['*.spec.ts'],
    environment: 'node',
    testTimeout: 900_000,
  },
})
