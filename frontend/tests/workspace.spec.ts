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
      return route.fulfill({json:{messages:[{role:'assistant',content:'Saved prescription with source source-1'}],pending:[],sources:['11111111-1111-4111-8111-111111111111'],status:'completed'}});
    }
    throw new Error('Unexpected request '+url.pathname);
  });
  await page.goto('/');await page.getByLabel('Your access token').fill('synthetic-access-token');await page.getByRole('button',{name:/Open workspace/}).click();
  await expect(page.getByRole('heading',{name:'Your records, connected.'})).toBeVisible();
  await page.getByLabel('Message',{exact:true}).fill('Save my record');await page.getByRole('button',{name:'Send message',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Review the proposed record'})).toBeVisible();expect(saves).toBe(0);
  await page.getByLabel('Medicine 1 dosage',{exact:true}).fill('Corrected from source');await page.getByRole('button',{name:/Verify and save/}).click();
  await expect(page.getByText('Saved prescription with source source-1')).toBeVisible();expect(saves).toBe(1);
  await expect(page.getByRole('button',{name:'↗ Open source 11111111'})).toBeVisible();
});
test('mobile connection screen has no horizontal overflow',async({page})=>{
  await page.setViewportSize({width:390,height:844});await page.goto('/');await expect(page.getByLabel('Your access token')).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

async function openWorkspaceWithStream(page:import('@playwright/test').Page,body:string){
  await page.route('**/chat/**',async route=>{
    const url=new URL(route.request().url());
    if(url.pathname==='/chat/conversations')return route.fulfill({json:route.request().method()==='POST'?{id:'conversation-2',created_at:new Date().toISOString()}:[]});
    if(url.pathname==='/chat/messages'){expect(route.request().headers()['accept']).toBe('text/event-stream');return route.fulfill({contentType:'text/event-stream',body});}
    throw new Error('Unexpected request '+url.pathname);
  });
  await page.goto('/');await page.getByLabel('Your access token').fill('synthetic-access-token');await page.getByRole('button',{name:/Open workspace/}).click();
  await page.getByLabel('Message',{exact:true}).fill('Search my records');await page.getByRole('button',{name:'Send message',exact:true}).click();
}

test('chat consumes streamed progress, tokens and the final result',async({page})=>{
  await openWorkspaceWithStream(page,'event: status\ndata: {"status":"running"}\n\nevent: status\ndata: {"node":"execute","tool":"search_prescriptions"}\n\n'
    +'event: token\ndata: {"text":"Documented "}\n\nevent: token\ndata: {"text":"answer"}\n\n'
    +'event: result\ndata: {"messages":[{"role":"user","content":"Search my records"},{"role":"assistant","content":"Documented answer"}],"pending":[],"status":"completed"}\n\n');
  await expect(page.getByText('Documented answer',{exact:true})).toHaveCount(1);
  await expect(page.locator('.status')).toHaveText('Ready');
});

test('a streamed error or a dropped stream tells the user to reload the saved conversation',async({page})=>{
  await openWorkspaceWithStream(page,'event: status\ndata: {"node":"agent"}\n\nevent: token\ndata: {"text":"Partial"}\n\n');
  await expect(page.getByRole('alert')).toContainText('Connection interrupted');
  await expect(page.getByRole('button',{name:'Reload conversation'})).toBeVisible();
  await expect(page.getByText('Partial',{exact:true})).toHaveCount(0);
});
