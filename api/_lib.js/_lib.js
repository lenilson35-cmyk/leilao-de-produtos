// Leilao de Produtos - Pix automatico via Asaas (servidor Vercel).
// Segredos so em variaveis de ambiente da Vercel: ASAAS_API_KEY e
// SUPABASE_SERVICE_ROLE_KEY. Nunca no codigo nem no navegador.
const SUPABASE_URL = "https://jqkffuawxwabcmxcsvyh.supabase.co";
const SUPABASE_ANON = "sb_publishable_CWUXDg4SCYTxZg0LD63pnw_wYey-V8B";
const ASAAS = "https://api.asaas.com/v3";
function env(name){const v=process.env[name];if(!v)throw new Error("CONFIG_FALTANDO:"+name);return v;}
async function sbAdmin(path,opts={}){const key=env("SUPABASE_SERVICE_ROLE_KEY");const r=await fetch(SUPABASE_URL+path,{...opts,headers:{apikey:key,Authorization:"Bearer "+key,"Content-Type":"application/json",...(opts.headers||{})}});const text=await r.text();let data=null;try{data=text?JSON.parse(text):null;}catch{data=text;}if(!r.ok)throw new Error("BANCO_"+r.status+":"+JSON.stringify(data).slice(0,200));return data;}
async function asaas(path,opts={}){const r=await fetch(ASAAS+path,{...opts,headers:{access_token:env("ASAAS_API_KEY"),"Content-Type":"application/json","User-Agent":"LeilaoDeProdutos",...(opts.headers||{})}});const text=await r.text();let data=null;try{data=text?JSON.parse(text):null;}catch{data=text;}if(!r.ok){const msg=data?.errors?.[0]?.description||JSON.stringify(data).slice(0,200);throw new Error("ASAAS_"+r.status+":"+msg);}return data;}
async function userFromToken(req){const auth=req.headers.authorization||"";const token=auth.startsWith("Bearer ")?auth.slice(7):"";if(!token)return null;const r=await fetch(SUPABASE_URL+"/auth/v1/user",{headers:{apikey:SUPABASE_ANON,Authorization:"Bearer "+token}});if(!r.ok)return null;return r.json();}
module.exports={sbAdmin,asaas,userFromToken};
