import { test, expect, connect, seedPrescription, amlodipine, assistant } from './helpers';
test('comparing two prescriptions lists documented differences and opens their sources',async({page,request})=>{
  const older=await seedPrescription(request,amlodipine);
  const newer=await seedPrescription(request,{prescriptionDate:'2026-12-01',doctorName:'Dr Synthetic Example',
    medicines:[{name:'Amlodipine',dosage:'10 mg',frequency:'Once daily'},{name:'Metformin',dosage:'500 mg',frequency:'Twice daily'}]});
  await connect(page);
  await page.getByRole('button',{name:/Compare my last two prescriptions/}).click();
  const answer=assistant(page,/Documented differences/);
  await expect(answer).toContainText('Changed: Amlodipine dosage 5 mg → 10 mg');
  await expect(answer).toContainText('Added: Metformin 500 mg');
  await expect(answer).toContainText('Removed: Paracetamol 500 mg');
  await expect(answer).toContainText('not a recommendation to change treatment');
  for(const record of [older,newer]){
    await page.getByRole('button',{name:`↗ Open source ${record.document_id.slice(0,8)}`}).click();
    const preview=page.locator('details.preview');
    await expect(preview.locator('summary')).toHaveText(`Source document · Document ${record.document_id.slice(0,8)}`);
    const image=preview.getByRole('img',{name:'Uploaded prescription source'});
    await expect(image).toBeVisible();// opening a source shows it, not just a collapsed row
    await expect.poll(()=>image.evaluate((img:HTMLImageElement)=>img.complete&&img.naturalWidth)).toBeGreaterThan(100);
  }
});
