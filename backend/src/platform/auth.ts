import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
export function authenticate(tokens:Record<string,string>):RequestHandler {
  const digest=(s:string)=>createHash('sha256').update(s).digest();
  const entries=Object.entries(tokens).map(([token,owner])=>{
    if(token.length<32 || typeof owner!=='string' || !owner.trim()) throw new Error('Invalid API token configuration');
    return {hash:digest(token),owner};
  });
  return (req,res,next)=>{
    const match=/^Bearer ([^\s]+)$/i.exec(req.get('authorization')||'');
    const candidate=digest(match?.[1]||'');
    const found=entries.find(entry=>timingSafeEqual(entry.hash,candidate));
    if(!match || !found) {res.status(401).json({error:'authentication required'});return;}
    res.locals.principal={ownerId:found.owner,token:match[1]};next();
  };
}
