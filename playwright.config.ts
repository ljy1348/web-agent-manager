import { defineConfig } from "@playwright/test";

const externalTestUrl = process.env.WEB_AGENT_MANAGER_TEST_URL ?? process.env.MYAGENT_TEST_URL;
const testUrl = externalTestUrl ?? "http://127.0.0.1:4399";

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 30_000,
  // 개발용 화면은 글 30개를 그리는 데 1~3초가 걸려, 2코어에서 두 브라우저가 함께 돌면 첫 화면이 기본값 5초를 넘긴다(#290).
  // 빌드한 화면은 0.3초 안에 그린다. 되면 바로 넘어가므로 통과하는 시험은 느려지지 않는다.
  expect: { timeout: 15_000 },
  use: {
    baseURL: testUrl,
    channel: "chrome",
    viewport: { width: 1440, height: 1000 },
    trace: "retain-on-failure",
  },
  reporter: "list",
  webServer: externalTestUrl ? undefined : {
    command: "npx vite --host 127.0.0.1 --port 4399",
    url: testUrl,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
