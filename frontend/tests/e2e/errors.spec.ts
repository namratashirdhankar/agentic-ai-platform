import { test, expect, connect, send, assistant } from './helpers';
test('a model usage-limit failure shows a friendly message and the conversation keeps working',async({page})=>{
  await connect(page);
  await send(page,'Simulate a provider limit');
  const alert=page.getByRole('alert');
  await expect(alert).toContainText("The AI model provider's usage limit for this key is used up. Add credits or try again later.");
  await expect(alert).not.toContainText(/free-models-per-day|429|Rate limit exceeded/);// the provider's raw message is never shown
  await expect(page.locator('.status')).toHaveText('Please check the conversation and retry');
  await expect(page.getByLabel('Message',{exact:true})).toHaveValue('Simulate a provider limit');// kept for a retry
  await alert.getByRole('button',{name:'Reload conversation'}).click();
  await expect(alert).toHaveCount(0);
  await expect(page.locator('article.message.user').filter({hasText:'Simulate a provider limit'})).toBeVisible();
  await send(page,'Find my Amlodipine prescriptions');
  await expect(assistant(page,'I found no saved prescription with Amlodipine.')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);await expect(page.locator('.status')).toHaveText('Ready');
});
