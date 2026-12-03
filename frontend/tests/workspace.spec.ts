import { test, expect } from '@playwright/test';
test('user reviews a prescription and sends corrected fields only after approving',async({page})=>{
  let saves=0;
  await page.route('**/chat/**',async route=>{
    const request=route.request(),url=new URL(request.url());
    expect(request.headers().authorization).toBe('Bearer synthetic-access-token');
    if(url.pathname==='/chat/conversations')return route.fulfill({json:request.method()==='POST'?{id:'conversation-1',created_at:new Date().toISOString()}:[]});
    if(url.pathname==='/chat/messages')return route.fulfill({json:{messages:[{role:'user',content:'Save my record'}],pending:[{callId:'proposal-1',tool:'create_prescription',args:{documentId:'source-1',doctorName:'Dr Synthetic',prescriptionDate:'2026-12-01',medicines:[{name:'Example',dosage:null,frequency:null,duration:null,instructions:null}],verificationStatus:'pending'}}],status:'awaiting_approval'}});
    if(url.pathname==='/chat/approvals/conversation-1'){
      const body=request.postDataJSON();expect(body.approved).toBe(true);expect(body.args.medicines[0].dosage).toBe('Corrected from source');expect(body.args.verificationStatus).toBe('verified');saves++;
      return route.fulfill({json:{messages:[{role:'assistant',content:'Saved prescription with source source-1'}],pending:[],status:'completed'}});
    }
    throw new Error('Unexpected request '+url.pathname);
  });
  await page.goto('/');await page.getByLabel('Your access token').fill('synthetic-access-token');await page.getByRole('button',{name:/Open workspace/}).click();
  await expect(page.getByRole('heading',{name:'Your records, connected.'})).toBeVisible();
  await page.getByLabel('Message',{exact:true}).fill('Save my record');await page.getByRole('button',{name:'Send message',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Review the proposed record'})).toBeVisible();expect(saves).toBe(0);
  await page.getByLabel('Medicine 1 dosage',{exact:true}).fill('Corrected from source');await page.getByRole('button',{name:/Verify and save/}).click();
  await expect(page.getByText('Saved prescription with source source-1')).toBeVisible();expect(saves).toBe(1);
});
test('mobile connection screen has no horizontal overflow',async({page})=>{
  await page.setViewportSize({width:390,height:844});await page.goto('/');await expect(page.getByLabel('Your access token')).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('chat consumes streamed progress and final answers',async({page})=>{
  await page.route('**/chat/**',async route=>{
    const url=new URL(route.request().url());
    if(url.pathname==='/chat/conversations')return route.fulfill({json:route.request().method()==='POST'?{id:'conversation-2',created_at:new Date().toISOString()}:[]});
    if(url.pathname==='/chat/messages')return route.fulfill({contentType:'text/event-stream',body:'event: status\ndata: {"node":"agent"}\n\nevent: token\ndata: {"text":"Documented answer"}\n\nevent: result\ndata: {"messages":[{"role":"assistant","content":"Documented answer"}],"pending":[],"status":"completed"}\n\n'});
    throw new Error('Unexpected request');
  });
  await page.goto('/');await page.getByLabel('Your access token').fill('synthetic-access-token');await page.getByRole('button',{name:/Open workspace/}).click();
  await page.getByLabel('Message',{exact:true}).fill('Search my records');await page.getByRole('button',{name:'Send message',exact:true}).click();
  await expect(page.getByText('Documented answer',{exact:true})).toBeVisible();
});
