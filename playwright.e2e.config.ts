import { defineConfig } from '@playwright/test';
// Browser end-to-end tests: the real UI (vite) against the real agent API and document platform (scripts/e2e-server.ts).
// Tests share one server and reset it before each test, so they run one at a time.
if(!process.env.DOCUMENT_PLATFORM_PATH)throw new Error('Set DOCUMENT_PLATFORM_PATH to an ai-document-intelligence-platform checkout (with npm ci --ignore-scripts run in it)');
export default defineConfig({testDir:'./frontend/tests/e2e',workers:1,fullyParallel:false,retries:0,forbidOnly:!!process.env.CI,timeout:60000,expect:{timeout:15000},
  reporter:process.env.CI?[['list'],['html',{open:'never',outputFolder:'playwright-report/e2e'}]]:'list',outputDir:'test-results/e2e',
  use:{baseURL:'http://127.0.0.1:5173',headless:true,trace:'retain-on-failure',launchOptions:{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,args:['--no-sandbox']}},
  // Never reuse a running server: port 3001 could be a real agent API with a real model key.
  webServer:[{command:'node --import tsx scripts/e2e-server.ts',url:'http://127.0.0.1:3001/health',reuseExistingServer:false,timeout:60000,stdout:'pipe'},
    {command:'npm run ui',url:'http://127.0.0.1:5173',reuseExistingServer:false,timeout:60000}],
  projects:[{name:'chromium',use:{browserName:'chromium'}}]});
