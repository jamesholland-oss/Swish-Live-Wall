'use strict';
const crypto=require('node:crypto');
const aliases=[['OBSBOT Center','OBSBOT Center'],['Insta360 Link Controller','Insta360 Link Controller'],['Stream Deck','Stream Deck'],['Swish Agent','Swish Agent'],['Apple OS','macOS'],['macOS','macOS'],['OBS','OBS'],['Shade','Shade']];
function parseVersionMessage(input){
 const raw=String(input||'').trim();
 if(!raw||raw.length>500)return null;
 for(const [alias,app] of aliases){
  if(!raw.toLowerCase().startsWith(alias.toLowerCase()+' '))continue;
  const rest=raw.slice(alias.length).trim(),m=rest.match(/^v?([0-9][A-Za-z0-9.+_-]{0,79})(?:\s*\|\s*(.{1,300}))?$/);
  return m?{app,version:m[1],note:m[2]||''}:null;
 }
 return null;
}
function verifySlack({raw,headers,secret,now=Date.now()}){
 const timestamp=String(headers['x-slack-request-timestamp']||''),provided=String(headers['x-slack-signature']||'');
 if(!secret||!/^\d{10}$/.test(timestamp)||Math.abs(now/1000-Number(timestamp))>300||!/^v0=[a-f0-9]{64}$/i.test(provided))return false;
 const expected='v0='+crypto.createHmac('sha256',secret).update('v0:'+timestamp+':'+raw).digest('hex');
 return crypto.timingSafeEqual(Buffer.from(expected),Buffer.from(provided));
}
module.exports={parseVersionMessage,verifySlack};
