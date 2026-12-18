import { test, expect, connect, uploadFixture, recordTransientUi, rows, docs, assistant } from './helpers';
test('upload → extraction → review with empty unknown fields → edit dosage → verify and save → record saved with the edit',async({page,request})=>{
  await connect(page);const ui=await recordTransientUi(page);
  await uploadFixture(page);
  const card=page.locator('section.approval');
  await expect(card.getByRole('heading',{name:'Review the proposed record'})).toBeVisible();
  await expect(page.locator('.status')).toHaveText('Your review is needed');
  expect(await ui.statuses()).toEqual(expect.arrayContaining(['Uploading document…','Extracting text from your document…','Thinking…','Reading your document…','Your review is needed']));
  // The uploaded file is shown for checking the fields against.
  await expect(page.locator('details.preview summary')).toContainText('synthetic-prescription.png');
  // Extracted fields are filled; fields the extraction left null are empty, not placeholder text.
  await expect(card.getByLabel('doctorName',{exact:true})).toHaveValue('Dr Synthetic Example');
  await expect(card.getByLabel('prescriptionDate',{exact:true})).toHaveValue('2026-12-01');
  await expect(card.getByLabel('documentId',{exact:true})).not.toBeEditable();
  for(const field of ['diagnosis','notes'])await expect(card.getByLabel(field,{exact:true})).toHaveValue('');
  await expect(card.getByLabel('Medicine 1 name',{exact:true})).toHaveValue('Amlodipine');
  await expect(card.getByLabel('Medicine 1 dosage',{exact:true})).toHaveValue('5 mg');
  await expect(card.getByLabel('Medicine 2 name',{exact:true})).toHaveValue('Paracetamol');
  for(const field of ['frequency','duration','instructions'])await expect(card.getByLabel(`Medicine 1 ${field}`,{exact:true})).toHaveValue('');
  expect(await rows(request)).toHaveLength(0);// nothing is saved before approval

  await card.getByLabel('Medicine 1 dosage',{exact:true}).fill('10 mg');
  await card.getByLabel('Medicine 1 frequency',{exact:true}).fill('Once daily');
  await card.getByRole('button',{name:/Verify and save/}).click();
  await expect(assistant(page,/Saved your reviewed prescription and indexed 1 section/)).toBeVisible();
  await expect(card).toHaveCount(0);await expect(page.locator('.status')).toHaveText('Ready');

  const [saved]=await rows(request);
  expect(saved).toMatchObject({doctor_name:'Dr Synthetic Example',prescription_date:'2026-12-01',verification_status:'verified',version:1,deleted_at:null});
  expect(saved.medicines).toEqual([{name:'Amlodipine',dosage:'10 mg',frequency:'Once daily',duration:null,instructions:null},
    {name:'Paracetamol',dosage:'500 mg',frequency:null,duration:null,instructions:null}]);
  const search=await docs(request,'/prescriptions?medicine=Amlodipine');expect(search.records.map((r:{id:string})=>r.id)).toEqual([saved.id]);
  await expect(page.getByRole('button',{name:`↗ Open source ${saved.document_id.slice(0,8)}`})).toBeVisible();
});
