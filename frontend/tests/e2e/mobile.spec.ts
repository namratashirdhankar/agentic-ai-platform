import { test, expect, connect, uploadFixture, noHorizontalOverflow, assistant, send, seedPrescription, amlodipine } from './helpers';
test.use({viewport:{width:390,height:844}});
test('on a 390px screen the chat and the review card fit without horizontal scrolling',async({page,request})=>{
  await seedPrescription(request,amlodipine);
  await connect(page);await noHorizontalOverflow(page);
  await uploadFixture(page);
  const card=page.locator('section.approval');await expect(card.getByRole('heading',{name:'Review the proposed record'})).toBeVisible();
  await page.locator('details.preview summary').click();await expect(page.getByRole('img',{name:'Uploaded prescription source'})).toBeVisible();
  await noHorizontalOverflow(page);
  for(const label of ['documentId','Medicine 1 dosage','Medicine 2 instructions']){
    const box=(await card.getByLabel(label,{exact:true}).boundingBox())!;expect(box.x).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(390);
  }
  await card.getByRole('button',{name:/Verify and save/}).click();
  await expect(assistant(page,/Saved your reviewed prescription/)).toBeVisible();
  await send(page,'Compare my last two prescriptions');await expect(assistant(page,/Documented differences/)).toBeVisible();
  await noHorizontalOverflow(page);
});
