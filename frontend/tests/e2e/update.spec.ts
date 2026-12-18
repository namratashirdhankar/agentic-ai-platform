import { test, expect, connect, send, seedPrescription, amlodipine, rows, assistant } from './helpers';
test('a dosage change is proposed for review and saved only after approval',async({page,request})=>{
  const record=await seedPrescription(request,amlodipine);
  await connect(page);await send(page,'Change the dosage of Amlodipine to 10 mg');
  const card=page.locator('section.approval');
  await expect(card.getByRole('heading',{name:'Review the proposed record'})).toBeVisible();
  await expect(card.getByLabel('id',{exact:true})).toHaveValue(record.id);await expect(card.getByLabel('id',{exact:true})).not.toBeEditable();
  await expect(card.getByLabel('version',{exact:true})).toHaveValue('1');
  await expect(card.getByLabel('Medicine 1 dosage',{exact:true})).toHaveValue('10 mg');
  await expect(card.getByLabel('Medicine 2 dosage',{exact:true})).toHaveValue('500 mg');
  expect((await rows(request))[0].medicines[0].dosage).toBe('5 mg');// still unchanged while in review
  await card.getByRole('button',{name:/Verify and save/}).click();
  await expect(assistant(page,`Updated Amlodipine to 10 mg in prescription ${record.id} (version 2).`)).toBeVisible();
  const [row]=await rows(request);
  expect(row.version).toBe(2);expect(row.medicines.map(m=>[m.name,m.dosage])).toEqual([['Amlodipine','10 mg'],['Paracetamol','500 mg']]);
  expect(row.verification_status).toBe('verified');
});
test('a rejected dosage change leaves the record unchanged',async({page,request})=>{
  await seedPrescription(request,amlodipine);const before=await rows(request);
  await connect(page);await send(page,'Change the dosage of Amlodipine to 20 mg');
  const card=page.locator('section.approval');
  await expect(card.getByLabel('Medicine 1 dosage',{exact:true})).toHaveValue('20 mg');
  await card.getByRole('button',{name:'Reject change'}).click();
  await expect(assistant(page,'Understood. I left the record unchanged.')).toBeVisible();
  await expect(card).toHaveCount(0);
  expect(await rows(request)).toEqual(before);
  // The conversation continues normally after a rejection.
  await expect(page.getByLabel('Message',{exact:true})).toBeEditable();
});
