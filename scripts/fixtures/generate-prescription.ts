// Regenerates synthetic-prescription.png: a fictional prescription with large, OCR-friendly text. No real patient data.
// Run: node --import tsx scripts/fixtures/generate-prescription.ts   (needs Playwright's Chromium: npx playwright install chromium)
import { chromium } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const lines = [
  'SYNTHETIC TEST PRESCRIPTION - NOT A REAL PATIENT',
  'Clinic: Example Test Clinic',
  'Doctor: Dr Synthetic Example',
  'Date: 2026-12-01',
  'Patient: Test Patient',
  'Rx',
  '1. Amlodipine 5 mg tablet',
  '   Once daily for 30 days',
  '2. Paracetamol 500 mg tablet',
  '   Twice daily after food for 5 days',
];
const html = `<body style="margin:0;background:#fff"><div id="page" style="width:900px;padding:40px;font:32px/1.5 Arial,Helvetica,sans-serif;color:#000">
${lines.map(line => `<div style="white-space:pre">${line}</div>`).join('')}</div></body>`;
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 980, height: 800 } });
  await page.setContent(html);
  await page.locator('#page').screenshot({ path: fileURLToPath(new URL('./synthetic-prescription.png', import.meta.url)) });
} finally { await browser.close(); }
