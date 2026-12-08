import { createHmac, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';

// These credentials are minted by ExpensePilot after its own session authentication.
export function expensePilotAuthentication(secret:string):RequestHandler {
  if(secret.length<32)throw new Error('AGENT_SHARED_SECRET must be at least 32 characters');
  return (req,res,next)=>{
    try{
      const match=/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(req.get('authorization')||'');
      if(!match)throw new Error('missing token');
      const token=match[1],parts=token.split('.');
      const expected=createHmac('sha256',secret).update(parts[0]+'.'+parts[1]).digest();
      const signature=Buffer.from(parts[2],'base64url');
      if(signature.length!==expected.length || !timingSafeEqual(signature,expected))throw new Error('invalid signature');
      const header=JSON.parse(Buffer.from(parts[0],'base64url').toString('utf8'));
      const claims=JSON.parse(Buffer.from(parts[1],'base64url').toString('utf8'));
      const now=Math.floor(Date.now()/1000);
      if(header.alg!=='HS256' || header.typ!=='JWT' || claims.iss!=='expensepilot' || claims.aud!=='expensepilot-agent'
        || typeof claims.sub!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(claims.sub)
        || !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)
        || claims.iat>now+30 || claims.exp<=now || claims.exp<=claims.iat || claims.exp-claims.iat>300 || claims.exp>now+330)throw new Error('invalid claims');
      res.locals.principal={ownerId:'expensepilot:'+claims.sub,token};next();
    }catch{res.status(401).json({error:'authentication required'});}
  };
}
