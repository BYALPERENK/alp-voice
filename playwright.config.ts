import { defineConfig } from '@playwright/test'

// Uçtan uca testler: her "kullanıcı" ayrı bir tarayıcı bağlamıdır (ayrı bilgisayar gibi).
// Kurulu Microsoft Edge kullanılır (ek tarayıcı indirilmez). Mikrofon yerine Chromium'un
// sahte ses cihazı (bip sesi) kullanılır; izin pencereleri kendiliğinden kabul edilir.
export default defineConfig({
  testDir: 'e2e',
  timeout: 120_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  // CI makinesi yavaş ve paylaşımlı: zamanlamaya duyarlı bir test bir kez daha denenir (yerelde denenmez).
  retries: process.env.CI ? 1 : 0,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [['list'], ['github']] : [['list']],
  use: {
    baseURL: 'http://localhost:1420',
    channel: 'msedge',
    headless: true,
    launchOptions: {
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
    },
  },
  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:1420',
    reuseExistingServer: true,
    timeout: 60_000,
  },
})
