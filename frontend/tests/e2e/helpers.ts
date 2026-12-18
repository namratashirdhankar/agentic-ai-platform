import { test as base, expect, type APIRequestContext, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
// Shared with scripts/e2e-server.ts: the agent API and the document platform accept this token for the same user.
export const TOKEN='e2e-browser-token-0123456789abcdef0123456789';
export const AGENT='http://127.0.0.1:3001',DOCS='http://127.0.0.1:3101/api/v1';
export const auth={authorization:`Bearer ${TOKEN}`};
export const FIXTURE=fileURLToPath(new URL('../../../scripts/fixtures/synthetic-prescription.png',import.meta.url));
export type Medicine={name:string,dosage?:string|null,frequency?:string|null,duration?:string|null,instructions?:string|null};
export type Row={id:string,document_id:string,doctor_name:string|null,prescription_date:string|null,medicines:Medicine[],verification_status:string,version:number,deleted_at:string|null};

// Every test starts from empty databases.
export const test=base.extend<{reset:void}>({reset:[async({request},use)=>{expect((await request.post(AGENT+'/__test/reset',{headers:auth})).ok()).toBe(true);await use();},{auto:true}]});
export { expect };

// Document platform state, read directly from its database (soft-deleted rows included).
export async function rows(request:APIRequestContext):Promise<Row[]>{const response=await request.get(AGENT+'/__test/prescriptions',{headers:auth});expect(response.ok()).toBe(true);return response.json();}
// The document platform's own API, as the user.
export async function docs(request:APIRequestContext,path:string,data?:unknown){
  const response=data===undefined?await request.get(DOCS+path,{headers:auth}):await request.post(DOCS+path,{headers:auth,data});
  expect(response.ok(),`${path} returned ${response.status()}`).toBe(true);return response.json();
}
// Test setup through the document platform API: upload the synthetic image, wait for the worker, save and index a record.
export async function seedPrescription(request:APIRequestContext,record:{prescriptionDate:string,doctorName:string,medicines:Medicine[]}){
  const upload=await request.post(DOCS+'/documents',{headers:auth,multipart:{file:{name:'synthetic-prescription.png',mimeType:'image/png',buffer:readFileSync(FIXTURE)}}});
  expect(upload.status()).toBe(202);const {id}=await upload.json();
  await expect.poll(async()=>(await docs(request,'/documents/'+id)).status).toBe('completed');
  const created=await request.post(DOCS+'/prescriptions',{headers:auth,data:{documentId:id,diagnosis:null,notes:null,verificationStatus:'verified',...record}});
  expect(created.status()).toBe(201);
  await docs(request,`/documents/${id}/index`,{});
  return created.json() as Promise<{id:string,document_id:string,version:number}>;
}
export const amlodipine={prescriptionDate:'2026-11-01',doctorName:'Dr Synthetic Example',
  medicines:[{name:'Amlodipine',dosage:'5 mg',frequency:'Once daily',duration:null,instructions:null},{name:'Paracetamol',dosage:'500 mg',frequency:'Twice daily',duration:null,instructions:null}]};

export async function connect(page:Page){
  await page.goto('/');await page.getByLabel('Your access token').fill(TOKEN);await page.getByRole('button',{name:/Open workspace/}).click();
  await expect(page.getByRole('heading',{name:'Your records, connected.'})).toBeVisible();
}
export async function send(page:Page,text:string){
  await page.getByLabel('Message',{exact:true}).fill(text);await page.getByRole('button',{name:'Send message',exact:true}).click();
}
export const assistant=(page:Page,text:string|RegExp)=>page.locator('article.message.assistant:not([aria-live])').filter({hasText:text});
// Records every distinct status line and live streamed answer the page shows, so transient UI states can be asserted afterwards.
export async function recordTransientUi(page:Page){
  await page.evaluate(()=>{
    const w=window as unknown as {__statuses:string[],__streamed:string[]};w.__statuses=[];w.__streamed=[];
    const sample=()=>{
      const status=document.querySelector('.status')?.textContent??'';if(status&&w.__statuses.at(-1)!==status)w.__statuses.push(status);
      const live=document.querySelector('article[aria-live] p') as HTMLElement|null,text=live?.innerText??'';if(text&&w.__streamed.at(-1)!==text)w.__streamed.push(text);
    };
    new MutationObserver(sample).observe(document.body,{subtree:true,childList:true,characterData:true});sample();
  });
  return {statuses:()=>page.evaluate(()=>(window as unknown as {__statuses:string[]}).__statuses),streamed:()=>page.evaluate(()=>(window as unknown as {__streamed:string[]}).__streamed)};
}
export async function uploadFixture(page:Page){
  const chooser=page.waitForEvent('filechooser');await page.getByTitle('Upload prescription').click();await (await chooser).setFiles(FIXTURE);
}
export async function noHorizontalOverflow(page:Page){
  const sizes=await page.evaluate(()=>({doc:document.documentElement.scrollWidth,body:document.body.scrollWidth,viewport:window.innerWidth,
    chat:[...document.querySelectorAll<HTMLElement>('.chat, .approval, .message, footer form')].map(e=>({cls:e.className,over:e.scrollWidth-e.clientWidth,right:Math.round(e.getBoundingClientRect().right)}))}));
  expect(sizes.doc,'document width').toBeLessThanOrEqual(sizes.viewport);expect(sizes.body,'body width').toBeLessThanOrEqual(sizes.viewport);
  for(const e of sizes.chat){expect(e.over,`${e.cls} overflows`).toBeLessThanOrEqual(0);expect(e.right,`${e.cls} extends past the viewport`).toBeLessThanOrEqual(sizes.viewport);}
}
