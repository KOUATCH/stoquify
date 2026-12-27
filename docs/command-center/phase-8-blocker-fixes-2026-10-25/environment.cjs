const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'../../..');
const pointer=path.join(root,'.codex-tmp/command-center-phase8-current.json');
function readPrivate(s){
 const {url,secrets,...overrides}=JSON.parse(fs.readFileSync(path.join(s.work,'private.json')));
 if(Object.keys(overrides).length)throw Error('Unexpected private state override');
 const allowed=new Set(['BETTER_AUTH_SECRET','AUTH_SECRET','NEXTAUTH_SECRET','PUBLIC_IDENTITY_ABUSE_HASH_SECRET','AQSTOQFLOW_RECEIPT_TOKEN_SECRET','AQSTOQFLOW_HISTORY_CURSOR_SECRET','AQSTOQFLOW_STATEMENT_TOKEN_SECRET','AQSTOQFLOW_STATEMENT_DELIVERY_ENCRYPTION_KEY','AQSTOQFLOW_ACCOUNTANT_INVITE_ENCRYPTION_KEY']);
 if(!secrets||typeof secrets!=='object'||Array.isArray(secrets)||Object.keys(secrets).some(key=>!allowed.has(key)))throw Error('Unexpected private environment key');
 // Match the URL emitted by prepare.cjs, including its loopback address and exact options.
 const match=typeof url==='string'&&/^postgresql:\/\/codex_fixture:[a-f0-9]{64}@127\.0\.0\.1:(\d{1,5})\/([a-z0-9_]+)\?schema=public&connection_limit=12$/.exec(url);
 if(!match||!Number.isInteger(s.dbPort)||s.dbPort<1||s.dbPort>65535||match[1]!==String(s.dbPort)||match[2]!==s.database)throw Error('Unexpected private database URL');
 return {url,secrets};
}
function state(){
 const s=JSON.parse(fs.readFileSync(pointer));
 const suffix=/^phase8-([a-f0-9]{10})$/.exec(path.basename(s.work))?.[1];
 if(!suffix||s.work!==path.join(root,'.codex-tmp','phase8-'+suffix)||s.database!=='stoquify_local_command_center_e2e_'+suffix)throw Error('Unexpected owned environment');
 if(s.cluster!==path.join(s.work,'cluster')&&s.cluster!==path.join(s.work,'cluster-retry'))throw Error('Unexpected cluster owner');
 return {...s,...readPrivate(s)};
}
function environment(s,mode='development'){
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|COMSPEC|LOCALAPPDATA|APPDATA|USERPROFILE|SystemDrive|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(k)));
 return {...env,...s.secrets,NODE_ENV:mode,DATABASE_URL:s.url,DIRECT_URL:s.url,SHADOW_DATABASE_URL:s.url,NEXTAUTH_URL:s.origin,NEXT_PUBLIC_BASE_URL:s.origin,NEXT_PUBLIC_APP_URL:s.origin,COMMAND_CENTER_PERSISTENCE_ENABLED:'true',NEXT_TELEMETRY_DISABLED:'1',NODE_OPTIONS:'--max-old-space-size=8192 --require "'+path.join(__dirname,'loopback-only.cjs').replaceAll('\\','/')+'"'};
}
const redact=value=>String(value??'').replace(/postgres(?:ql)?:\/\/[^\s"']+/g,'[DISPOSABLE_URL_REDACTED]');
module.exports={root,pointer,state,readPrivate,environment,redact};
