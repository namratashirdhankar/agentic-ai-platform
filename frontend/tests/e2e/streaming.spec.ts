import { test, expect, connect, send, seedPrescription, amlodipine, recordTransientUi, assistant } from './helpers';
test('a search answer streams in progressively with progress labels, then becomes the saved answer',async({page,request})=>{
  const record=await seedPrescription(request,amlodipine);
  await connect(page);const ui=await recordTransientUi(page);
  await send(page,'Find my Amlodipine prescriptions');
  const final=`Your saved documents mention "1. Amlodipine 5 mg tablet" (source document ${record.document_id}, section 0). This is documented information only, not treatment advice.`;
  await expect(assistant(page,final)).toBeVisible();
  await expect(page.locator('article[aria-live]')).toHaveCount(0);// the live answer is replaced by the saved one
  await expect(page.locator('.status')).toHaveText('Ready');
  const streamed=await ui.streamed(),statuses=await ui.statuses();
  // Several growing partial answers were shown before the final one.
  expect(streamed.length).toBeGreaterThan(5);
  expect(streamed.some(text=>text.includes('Your saved')&&!text.includes('treatment advice.'))).toBe(true);
  // The model's short note before searching and the answer after it are separate paragraphs, as in the saved history.
  // (The last words may arrive together with the final result, which replaces the live answer at once.)
  const full='Let me look through your saved records.\n\n'+final;
  for(const text of streamed)expect(full.startsWith(text),`"${text}" is a prefix of the answer`).toBe(true);
  expect(streamed.at(-1)).toContain('records.\n\nYour saved documents mention');
  await expect(assistant(page,'Let me look through your saved records.')).toBeVisible();
  expect(statuses).toEqual(expect.arrayContaining(['Reading records…','Thinking…','Searching your prescriptions…','Searching your documents…','Ready']));
  expect(statuses.indexOf('Searching your prescriptions…')).toBeLessThan(statuses.indexOf('Searching your documents…'));
  await expect(page.getByRole('button',{name:`↗ Open source ${record.document_id.slice(0,8)}`})).toBeVisible();
});
