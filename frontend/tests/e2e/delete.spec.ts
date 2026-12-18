import { test, expect, connect, send, seedPrescription, amlodipine, rows, docs, assistant } from './helpers';
test('a deletion is reviewed, confirmed and the record disappears from search',async({page,request})=>{
  const record=await seedPrescription(request,amlodipine);
  expect((await docs(request,'/search/semantic',{query:'Amlodipine',mode:'keyword'})).results).toHaveLength(1);
  await connect(page);await send(page,'Delete my Amlodipine prescription');
  const card=page.locator('section.approval');
  await expect(card.getByRole('heading',{name:'Delete this record?'})).toBeVisible();
  await expect(card.getByLabel('id',{exact:true})).toHaveValue(record.id);
  expect((await rows(request))[0].deleted_at).toBeNull();
  await card.getByRole('button',{name:/Confirm deletion/}).click();
  await expect(assistant(page,`Deleted prescription ${record.id}.`)).toBeVisible();
  const [row]=await rows(request);expect(row.deleted_at).not.toBeNull();
  expect((await docs(request,'/prescriptions?medicine=Amlodipine')).records).toHaveLength(0);
  expect((await docs(request,'/search/semantic',{query:'Amlodipine',mode:'keyword'})).results).toHaveLength(0);
  await send(page,'Find my Amlodipine prescriptions');
  await expect(assistant(page,'I found no saved prescription with Amlodipine.')).toBeVisible();
});
