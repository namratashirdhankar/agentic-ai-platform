import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';
type Message={role:string,content:string,id?:string};
type Proposal={callId:string,interruptId:string,tool:string,args:Record<string,any>};
type View={messages:Message[],pending:Proposal[],status:string,sources?:string[]};
const toolLabels:Record<string,string>={search_prescriptions:'Searching your prescriptions…',get_prescription:'Opening a prescription…',get_medical_history:'Reading your medical history…',
  extract_document:'Reading your document…',compare_prescriptions:'Comparing prescriptions…',index_document:'Indexing your document for search…',semantic_search:'Searching your documents…',
  create_prescription:'Saving your reviewed record…',update_prescription:'Saving your correction…',delete_prescription:'Deleting the record…'};
function progressLabel(value:{node?:string,tool?:string}){
  if(value.tool)return toolLabels[value.tool]||'Working…';
  // A step paused for approval is reported as the __interrupt__ update.
  return value.node==='agent'?'Thinking…':value.node==='review'||value.node==='__interrupt__'?'Preparing your review…':'Reading records…';
}
function App(){
  const [token,setToken]=useState(''),[connected,setConnected]=useState(false),[conversations,setConversations]=useState<any[]>([]),[active,setActive]=useState('');
  const [view,setView]=useState<View>({messages:[],pending:[],status:'ready'}),[text,setText]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[status,setStatus]=useState('Ready');
  const [streamed,setStreamed]=useState('');
  const [preview,setPreview]=useState<{url:string,type:string,name:string,open?:boolean}|null>(null);const tail=useRef<HTMLDivElement>(null);
  useEffect(()=>{tail.current?.scrollIntoView({behavior:'smooth'});},[view,status,streamed]);
  useEffect(()=>()=>{if(preview)URL.revokeObjectURL(preview.url);},[preview]);
  async function api(path:string,method='GET',body?:unknown){
    const response=await fetch('/chat'+path,{method,headers:{authorization:`Bearer ${token}`,...(body instanceof FormData?{}:{'content-type':'application/json'})},body:body===undefined?undefined:body instanceof FormData?body:JSON.stringify(body)});
    const data=await response.json();if(!response.ok)throw new Error(data.error||'Request failed');return data;
  }
  // Reads the SSE stream: status events become readable progress, token events build the answer live.
  // The final result event is the persisted view; a dropped stream tells the user to reload the saved state.
  async function stream(path:string,body:unknown):Promise<View>{
    setStreamed('');
    const response=await fetch('/chat'+path,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json',accept:'text/event-stream'},body:JSON.stringify(body)});
    if(!response.ok){const data=await response.json().catch(()=>({}));throw new Error(data.error||'Request failed');}
    if(!response.headers.get('content-type')?.includes('text/event-stream'))return response.json();
    const reader=response.body!.getReader(),decoder=new TextDecoder();let buffer='',result:View|undefined,turnEnded=false;
    try{
      for(;;){const chunk=await reader.read();if(chunk.done)break;buffer+=decoder.decode(chunk.value,{stream:true});
        let boundary:number;while((boundary=buffer.indexOf('\n\n'))>=0){const event=buffer.slice(0,boundary);buffer=buffer.slice(boundary+2);
          const type=event.match(/^event: (.+)$/m)?.[1],data=event.match(/^data: (.+)$/m)?.[1];if(!data)continue;const value=JSON.parse(data);
          if(type==='token'){const separate=turnEnded;turnEnded=false;setStreamed(old=>(separate&&old?old+'\n\n':old)+value.text);}
          else if(type==='status'){if(value.node==='agent')turnEnded=true;setStatus(progressLabel(value));}
          else if(type==='error')throw new Error(value.error||'Execution failed; reload conversation state');
          else if(type==='result')result=value;
        }
      }
    }finally{setStreamed('');}
    if(!result)throw new Error('Connection interrupted. Reload the conversation to see its saved state.');
    return result;
  }
  async function showSource(documentId:string){
    try{const response=await fetch(`/chat/documents/${documentId}/source`,{headers:{authorization:`Bearer ${token}`}});
      if(!response.ok)throw new Error('Source document could not be opened');const blob=await response.blob();setPreview({url:URL.createObjectURL(blob),type:blob.type,name:`Document ${documentId.slice(0,8)}`,open:true});
    }catch(e){setError((e as Error).message);}
  }
  async function connect(){setError('');try{setConversations(await api('/conversations'));setConnected(true);}catch(e){const message=(e as Error).message;setError(message==='authentication required'?'That access token was not accepted. Check it and try again.':message);}}
  async function createConversation(){const row=await api('/conversations','POST',{agent:'medical'});setConversations(old=>[row,...old]);setActive(row.id);setView({messages:[],pending:[],status:'ready'});return row.id;}
  async function openConversation(id:string){if(busy)return;setError('');try{setView(await api(`/conversations/${id}/messages`));if(id!==active)setPreview(null);setActive(id);}catch(e){setError((e as Error).message);}}
  async function message(value:string,conversation?:string){
    setError('');setBusy(true);setStatus('Reading records…');
    try{const id=conversation||active||await createConversation();const result=await stream('/messages',{conversationId:id,requestId:crypto.randomUUID(),text:value});setView(result);setText('');setStatus(result.pending.length?'Your review is needed':'Ready');}
    catch(e){setError((e as Error).message);setStatus('Please check the conversation and retry');}finally{setBusy(false);}
  }
  async function approve(proposal:Proposal,approved:boolean,args:Record<string,any>){
    setBusy(true);setError('');setStatus(approved?'Saving your reviewed record…':'Rejecting change…');
    try{const result=await stream(`/approvals/${active}`,{requestId:crypto.randomUUID(),callId:proposal.callId,interruptId:proposal.interruptId,approved,...(approved?{args}:{} )});setView(result);setStatus(result.pending.length?'Your review is needed':'Ready');}
    catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  async function upload(file:File){
    setBusy(true);setError('');setStatus('Uploading document…');setPreview({url:URL.createObjectURL(file),type:file.type,name:file.name});
    try{
      const form=new FormData();form.append('file',file);const doc=await api('/documents','POST',form);setStatus('Extracting text from your document…');
      let ready=false;for(let i=0;i<120;i++){const current=await api(`/documents/${doc.id}`);if(current.status==='failed')throw new Error('Document processing failed. Try a clearer image.');if(current.status==='completed'){ready=true;break;}await new Promise(resolve=>setTimeout(resolve,1000));}
      if(!ready)throw new Error(`Document ${doc.id} is still processing. Ask about it again shortly.`);
      const conversation=active||await createConversation();await message(`Extract the uploaded document ${doc.id}. Propose saving only its documented prescription details for my review. Do not invent missing information.`,conversation);
    }catch(e){setError((e as Error).message);setStatus('Ready');}finally{setBusy(false);}
  }
  if(!connected)return <main className="connect"><div className="logo">a<span>·</span></div><div className="eyebrow">AGENTIC AI PLATFORM</div><h1>A workspace for<br/>your intelligent agents.</h1><p>Start with your medical records. Extract, review and find the details that matter.</p><label htmlFor="token">Your access token</label><input id="token" type="password" value={token} onChange={e=>setToken(e.target.value)} placeholder="Enter your provisioned access token"/><button onClick={connect} disabled={!token.trim()}>Open workspace <span>↗</span></button><small>Your token stays in memory for this session.</small>{error&&<p role="alert" className="error">{error}</p>}</main>;
  return <div className="layout"><aside><div className="brand"><div className="logo small">a<span>·</span></div><b>agentic<span> / platform</span></b></div><div className="workspace"><span className="dot"/> Personal workspace</div><div className="eyebrow navlabel">ACTIVE AGENT</div><div className="agent"><span className="agenticon">✚</span><div><b>Medical records</b><small>Document intelligence</small></div><span className="live"/></div><button className="new" disabled={busy} onClick={()=>{setError('');setPreview(null);createConversation().catch(e=>setError(e.message));}}>＋ New conversation</button><div className="eyebrow navlabel">CONVERSATIONS</div><nav>{conversations.length===0?<p className="muted">Your conversations will appear here.</p>:conversations.map((c,i)=><button className={active===c.id?'selected':''} key={c.id} onClick={()=>openConversation(c.id)}>◌ <span>Record conversation {conversations.length-i}</span><small>{new Date(c.created_at).toLocaleDateString('en-IN',{day:'numeric',month:'short'})}</small></button>)}</nav><div className="sidebarfoot"><span className="avatar">N</span><div><b>Personal session</b><small>Private access</small></div><button aria-label="Disconnect" onClick={()=>{setToken('');setConnected(false);setActive('');setView({messages:[],pending:[],status:'ready'});setPreview(null);}}>↗</button></div></aside>
  <section className="main"><header><div><span className="eyebrow">MEDICAL RECORDS</span><h2>Your records, connected.</h2></div><span className="badge"><span className="dot"/> Review before saving</span></header><div className="chat">
  {view.messages.length===0&&<section className="welcome"><div className="welcomeicon">✳</div><span className="eyebrow">LESS SEARCHING. MORE CLARITY.</span><h1>Make sense of<br/>your medical records.</h1><p>Upload a prescription or ask a question about your saved documents. Every change is yours to review.</p><div className="suggestions">{['Find my recent prescriptions','Compare my last two prescriptions','Summarize my documented history'].map((q,i)=><button key={q} disabled={busy} onClick={()=>message(q)}><span>{['⌕','⇄','≡'][i]}</span>{q}<b>↗</b></button>)}</div></section>}
  {view.messages.map((m,i)=><article className={'message '+m.role} key={m.id||i}><span className="messageavatar">{m.role==='user'?'You':'✳'}</span><div><small>{m.role==='user'?'YOU':'MEDICAL RECORDS AGENT'}</small><p>{m.content}</p></div></article>)}
  {busy&&streamed&&<article className="message assistant" aria-live="polite"><span className="messageavatar">✳</span><div><small>MEDICAL RECORDS AGENT</small><p>{streamed}</p></div></article>}
  {preview&&<details className="preview" key={preview.url} open={preview.open}><summary>Source document · {preview.name}</summary>{preview.type==='application/pdf'?<iframe title="Prescription source" src={preview.url}/>:<img alt="Uploaded prescription source" src={preview.url}/>}</details>}
  {!!view.sources?.length&&<div className="sources">{view.sources.map(source=><button key={source} onClick={()=>showSource(source)}>↗ Open source {source.slice(0,8)}</button>)}</div>}
  {view.pending.map(p=><Approval key={p.callId} proposal={p} busy={busy} onDecide={approve}/>)}
  {error&&<div role="alert" className="error">{error}{active&&<button onClick={()=>openConversation(active)}>Reload conversation</button>}</div>}<div ref={tail}/></div>
  <footer><div aria-live="polite" className="status"><span className={'dot '+(busy?'pulse':'')}/>{status}</div><form onSubmit={e=>{e.preventDefault();if(text.trim()&&!busy)message(text);}}><label className="attach" title="Upload prescription"><input aria-label="Upload prescription" type="file" accept="application/pdf,image/png,image/jpeg,image/webp" disabled={busy||!!view.pending.length} onChange={e=>{const file=e.target.files?.[0];if(file)upload(file);e.target.value='';}}/>＋</label><textarea aria-label="Message" placeholder="Ask about your documents…" rows={1} value={text} onChange={e=>setText(e.target.value)} disabled={busy||!!view.pending.length}/><button className="send" aria-label="Send message" disabled={busy||!text.trim()||!!view.pending.length}>↑</button></form><small className="disclaimer">Answers use your documents. This workspace does not provide treatment advice.</small></footer></section></div>;
}
function Approval({proposal,busy,onDecide}:{proposal:Proposal,busy:boolean,onDecide:(p:Proposal,approved:boolean,args:Record<string,any>)=>void}){
  const [args,setArgs]=useState(()=>structuredClone(proposal.args));
  const edit=(key:string,value:any)=>setArgs(old=>({...old,[key]:value}));
  const medicineEdit=(index:number,key:string,value:string)=>edit('medicines',args.medicines.map((m:any,i:number)=>i===index?{...m,[key]:value.trim()?value:null}:m));
  return <section className="approval"><div className="reviewhead"><span>◇</span><div><span className="eyebrow">YOUR APPROVAL IS NEEDED</span><h3>{proposal.tool==='delete_prescription'?'Delete this record?':'Review the proposed record'}</h3></div></div><p>Check these details against the source. Empty fields remain unknown.</p><div className="reviewfields">{Object.entries(args).filter(([k])=>k!=='medicines'&&k!=='verificationStatus').map(([key,value])=><label key={key}>{key.replace(/([A-Z])/g,' $1')}<input aria-label={key} readOnly={['id','documentId','version'].includes(key)} value={value==null?'':String(value)} onChange={e=>edit(key,e.target.value||null)}/></label>)}</div>
  {Array.isArray(args.medicines)&&<div className="medicines">{args.medicines.map((m:any,i:number)=><div className="medicine" key={i}><div className="medicinetitle">MEDICINE {i+1}<button type="button" onClick={()=>edit('medicines',args.medicines.filter((_:unknown,j:number)=>j!==i))}>Remove</button></div>{['name','dosage','frequency','duration','instructions'].map(key=><label key={key}>{key}<input aria-label={`Medicine ${i+1} ${key}`} value={m[key]||''} onChange={e=>medicineEdit(i,key,e.target.value)} placeholder="Not documented"/></label>)}</div>)}<button className="addmedicine" onClick={()=>edit('medicines',[...args.medicines,{name:'',dosage:null,frequency:null,duration:null,instructions:null}])}>＋ Add documented medicine</button></div>}
  <div className="reviewactions"><button className="reject" disabled={busy} onClick={()=>onDecide(proposal,false,args)}>Reject change</button><button disabled={busy||args.medicines?.some((m:any)=>!m.name?.trim())||args.medicines?.length===0} onClick={()=>onDecide(proposal,true,{...args,...(proposal.tool==='create_prescription'?{verificationStatus:'verified'}:{})})}>{proposal.tool==='delete_prescription'?'Confirm deletion':'Verify and save'} ↗</button></div></section>;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><App/></React.StrictMode>);
