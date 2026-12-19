import { test, expect, connect, send, assistant, seedPrescription, amlodipine, AGENT, auth } from './helpers';
const reply='I can read an uploaded prescription, find, compare, correct or delete your documented records.';
test('conversations can be created, switched and reopened after a page reload',async({page,request})=>{
  await connect(page);
  await send(page,'Hello from the first conversation');await expect(assistant(page,reply)).toBeVisible();
  const sidebar=page.locator('aside nav');
  await expect(sidebar.getByRole('button')).toHaveCount(1);
  await page.getByRole('button',{name:'＋ New conversation'}).click();
  await expect(sidebar.getByRole('button')).toHaveCount(2);
  await expect(sidebar.getByRole('button',{name:/Record conversation 2/})).toHaveClass(/selected/);
  await expect(page.getByRole('heading',{name:/Make sense of/})).toBeVisible();
  await expect(page.getByText('Hello from the first conversation')).toHaveCount(0);
  await send(page,'Hello from the second conversation');await expect(page.getByText('Hello from the second conversation')).toBeVisible();
  await expect(assistant(page,reply)).toHaveCount(1);

  await sidebar.getByRole('button',{name:/Record conversation 1/}).click();
  await expect(page.getByText('Hello from the first conversation')).toBeVisible();
  await expect(page.getByText('Hello from the second conversation')).toHaveCount(0);
  await sidebar.getByRole('button',{name:/Record conversation 2/}).click();
  await expect(page.getByText('Hello from the second conversation')).toBeVisible();
  await expect(page.getByText('Hello from the first conversation')).toHaveCount(0);

  // The token is kept in memory only, so a reload asks for it again; the history is on the server.
  await page.reload();await connect(page);
  await expect(sidebar.getByRole('button')).toHaveCount(2);
  await sidebar.getByRole('button',{name:/Record conversation 1/}).click();
  await expect(page.getByText('Hello from the first conversation')).toBeVisible();await expect(assistant(page,reply)).toHaveCount(1);
  await send(page,'Still here after the reload');await expect(assistant(page,reply)).toHaveCount(2);
  const list=await (await request.get(AGENT+'/chat/conversations',{headers:auth})).json();expect(list).toHaveLength(2);
});
test('switching conversations does not carry over another conversation’s sources or source preview',async({page,request})=>{
  const record=await seedPrescription(request,amlodipine);
  await connect(page);
  await send(page,'Find my Amlodipine prescriptions');await expect(assistant(page,/Your saved documents mention/)).toBeVisible();
  await page.getByRole('button',{name:`↗ Open source ${record.document_id.slice(0,8)}`}).click();
  await expect(page.getByRole('img',{name:'Uploaded prescription source'})).toBeVisible();
  await page.getByRole('button',{name:'＋ New conversation'}).click();
  await expect(page.getByRole('heading',{name:/Make sense of/})).toBeVisible();
  await expect(page.locator('details.preview')).toHaveCount(0);await expect(page.locator('.sources')).toHaveCount(0);
  await send(page,'Hello');await expect(assistant(page,reply)).toBeVisible();
  await page.locator('aside nav').getByRole('button',{name:/Record conversation 1/}).click();
  await expect(assistant(page,/Your saved documents mention/)).toBeVisible();
  await expect(page.getByRole('button',{name:`↗ Open source ${record.document_id.slice(0,8)}`})).toBeVisible();
  await page.locator('aside nav').getByRole('button',{name:/Record conversation 2/}).click();
  await expect(assistant(page,reply)).toBeVisible();await expect(page.locator('details.preview')).toHaveCount(0);
});
