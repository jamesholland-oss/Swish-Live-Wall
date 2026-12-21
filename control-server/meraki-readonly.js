'use strict';
const key=String(process.env.MERAKI_API_KEY||''),networkId=String(process.env.MERAKI_NETWORK_ID||'');
const base='https://api.meraki.com/api/v1';
const configured=Boolean(key&&networkId);
const cache=new Map(),inflight=new Map();
let blockedUntil=0;
const text=(x,n=120)=>String(x??'').slice(0,n);
async function get(path,params={}){
  if(!configured)throw new Error('Meraki not configured.');
  const url=new URL(base+'/networks/'+encodeURIComponent(networkId)+path);
  for(const [k,v] of Object.entries(params))url.searchParams.set(k,String(v));
  const id=url.href,now=Date.now(),prior=cache.get(id);
  if(prior&&now-prior.at<120000)return prior.value;
  if(now<blockedUntil)throw new Error('Meraki rate limit; try again later.');
  if(inflight.has(id))return inflight.get(id);
  if(inflight.size>=4)throw new Error('Meraki request queue busy.');
  const promise=(async()=>{
    // No writes, no arbitrary host/path, no redirect with credentials.
    const res=await fetch(url,{method:'GET',redirect:'error',headers:{'X-Cisco-Meraki-API-Key':key,accept:'application/json'},signal:AbortSignal.timeout(12000)});
    if(res.status===429){blockedUntil=Date.now()+Math.min(120,Math.max(1,Number(res.headers.get('Retry-After'))||15))*1000;throw new Error('Meraki rate limit reached.');}
    if(!res.ok)throw new Error('Meraki returned HTTP '+res.status);
    const value={data:await res.json(),partial:/rel="?next"?/.test(res.headers.get('link')||''),at:new Date().toISOString()};
    cache.set(id,{at:Date.now(),value});while(cache.size>100)cache.delete(cache.keys().next().value);
    return value;
  })().finally(()=>inflight.delete(id));inflight.set(id,promise);return promise;
}
function matchClient(clients,metrics){
  const macs=new Set((metrics?.interfaces||[]).map(i=>String(i.mac||'').toLowerCase()).filter(v=>/^([a-f0-9]{2}:){5}[a-f0-9]{2}$/.test(v)&&v!=='00:00:00:00:00:00'));
  const candidates=clients.filter(c=>macs.has(String(c.mac||'').toLowerCase()));
  const byIp=candidates.find(c=>c.ip===metrics?.localIp);
  return byIp||(candidates.length===1?candidates[0]:null);
}
async function roomMeraki(metrics){
  if(!configured)return {configured:false};
  const result=await get('/clients',{timespan:86400,perPage:1000});
  const items=Array.isArray(result.data)?result.data:[],client=matchClient(items,metrics);
  if(!client?.id)return {configured:true,matched:false,partial:result.partial,at:result.at,reason:'No unique studio interface MAC match in returned clients. IP-only matches are not used.'};
  const id=encodeURIComponent(client.id);
  const [policy,traffic]=await Promise.allSettled([get('/clients/'+id+'/policy'),get('/clients/'+id+'/trafficHistory',{perPage:100})]);
  const rows=traffic.status==='fulfilled'&&Array.isArray(traffic.value.data)?traffic.value.data:[];
  return {configured:true,matched:true,at:result.at,partial:result.partial,client:{ip:text(client.ip),mac:text(client.mac),status:text(client.status),description:text(client.description),vlan:client.vlan??null},
    policy:policy.status==='fulfilled'?{devicePolicy:text(policy.value.data?.devicePolicy),groupPolicyId:text(policy.value.data?.groupPolicyId)}:null,
    traffic:rows.slice(0,100).map(r=>({application:text(r.application),destination:text(r.destination),timestamp:text(r.ts),sent:r.sent??null,received:r.recv??null})),
    trafficPartial:traffic.status==='fulfilled'?traffic.value.partial:true,trafficUnavailable:traffic.status==='rejected',policyUnavailable:policy.status==='rejected'};
}
module.exports={roomMeraki,matchClient,configured};
