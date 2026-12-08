// Fail fast on a malformed service URL instead of on the first user request.
export function validateServiceUrl(name:string,value:string):URL{
  let url:URL;
  try{url=new URL(value);}catch{throw new Error(`${name} must be an absolute http(s) URL`);}
  if(!['http:','https:'].includes(url.protocol))throw new Error(`${name} must use http or https`);
  if(url.username||url.password)throw new Error(`${name} must not contain credentials`);
  return url;
}
