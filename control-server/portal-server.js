'use strict';
const fs=require('node:fs');
const path=require('node:path');
const files={'/monitor':['index.html','text/html; charset=utf-8'],'/monitor/':['index.html','text/html; charset=utf-8'],'/monitor/app.js':['app.js','application/javascript; charset=utf-8'],'/monitor/style.css':['style.css','text/css; charset=utf-8'],'/monitor/icon.svg':['icon.svg','image/svg+xml'],'/monitor/manifest.webmanifest':['manifest.webmanifest','application/manifest+json']};
function servePortal(req,res,url){
  if(!Object.hasOwn(files,url.pathname))return false;
  const [name,type]=files[url.pathname],body=fs.readFileSync(path.join(__dirname,'portal',name));
  res.writeHead(200,{'content-type':type,'content-length':body.length,'cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer','x-frame-options':'DENY','content-security-policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"});
  res.end(body);return true;
}
module.exports={servePortal};
