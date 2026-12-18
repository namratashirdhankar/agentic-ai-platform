import { test, expect, connect, TOKEN } from './helpers';
test('a wrong token shows an error and keeps the workspace closed',async({page})=>{
  await page.goto('/');await page.getByLabel('Your access token').fill('not-the-provisioned-token-0000000000000');
  await page.getByRole('button',{name:/Open workspace/}).click();
  await expect(page.getByRole('alert')).toContainText(/access token was not accepted/i);
  await expect(page.getByRole('heading',{name:'Your records, connected.'})).toHaveCount(0);
  await expect(page.getByLabel('Your access token')).toHaveValue('not-the-provisioned-token-0000000000000');
});
test('the provisioned token opens the workspace with an empty conversation list',async({page})=>{
  await connect(page);
  await expect(page.getByText('Your conversations will appear here.')).toBeVisible();
  await expect(page.getByRole('heading',{name:/Make sense of/})).toBeVisible();
  expect(TOKEN.length).toBeGreaterThanOrEqual(32);
});
