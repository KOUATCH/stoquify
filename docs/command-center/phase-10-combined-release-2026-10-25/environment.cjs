const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'../../..'),pointer=path.join(root,'.codex-tmp/command-center-phase10-current.json');
const previous=require('../phase-8-blocker-fixes-2026-10-25/environment.cjs');
function state(){
 const s=JSON.parse(fs.readFileSync(pointer));
 const suffix=/^phase10-([a-f0-9]{10})$/.exec(path.basename(s.work))?.[1];
 if(!suffix||s.work!==path.join(root,'.codex-tmp','phase10-'+suffix)||s.database!=='stoquify_replay_command_center_phase10_'+suffix)throw Error('Unexpected Phase 10 target');
 const owner=previous.state();
 if(s.cluster!==owner.cluster||s.cluster!==path.join(owner.work,'cluster-retry')||s.dbPort!==owner.dbPort)throw Error('Unexpected cluster owner');
 const expected=new URL(owner.url);
 expected.pathname='/'+s.database;
 const {url,secrets}=previous.readPrivate(s);
 if(url!==expected.toString())throw Error('Unexpected replay database URL');
 return {...s,url,secrets};
}
module.exports={root,pointer,state,environment:previous.environment,redact:previous.redact};
