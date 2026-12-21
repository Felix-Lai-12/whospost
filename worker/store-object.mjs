import {StoreCore} from '../server/store-core.mjs';
import {AiStoreCore} from '../server/ai/store-core.mjs';
import {AiService,CONTENT_CONTRACT} from '../server/ai/service.mjs';
import {selectTransport} from '../server/ai/provider.mjs';
import {doSql} from './do-sql.mjs';
import {log} from './log.mjs';
import {accountList,accountListText,accountListBuckets,saveAppeal,saveProfileReport,profileStats,PROFILE_TABLE_SQL} from './account-list.mjs';
import {saveReport,telemetrySummary as reportSummary,TELEMETRY_TABLE_SQL,COUNTERS as TELEMETRY_COUNTERS} from './ext-telemetry.mjs';
import {signalScore} from '../shared/signals.mjs';
import {extRepliesTarget,saveExtReplies,extRepliesSummary,EXT_REPLIES_TABLE_SQL} from './ext-replies.mjs';
const AI_PARALLEL=2;
const number=(value,fallback)=>value===undefined||value===''?fallback:Number(value);
/** Tables the nightly backup exports; cache and the per-minute rate buckets are transient and skipped. */
export const BACKUP_TABLES=new Set(['scans','evidence','observations','analysis_runs','budget','scan_requests','ip_quota','pledges','ai_meta','ai_jobs','ai_attempts','appeals','ext_telemetry','profile_reports','ext_replies']);
// The service that planned a job: by its contract (behaviour or content judgement, signals-v3), then by model, since
// fallback jobs share the ledger but not the transport, and both contracts run on the same models.
const serviceFor=(core,key)=>{
 const plan=core.ai.get(key)?.plan,content=plan?.contractVersion===CONTENT_CONTRACT.version;
 const [main,fallback]=content?[core.contentService,core.contentFallback]:[core.service,core.fallback];
 return fallback&&plan?.model===fallback.model?fallback:main;
};
const startBoth=(core,scan,options)=>({account:scan.account.username,result:core.service.start(scan,options),content:core.contentService?.start(scan,options)??null});
// The content judgement answers in a few dozen tokens; its output budget only leaves room for thinking and the quotes.
const CONTENT_OUTPUT_TOKENS=1024;
const budgetError=e=>({ok:false,code:e.code??'BUDGET_ERROR',message:e.message});
/**
 * The single data Durable Object: scans, evidence, Apify budget, IP quota and the AI ledger share one SQLite
 * database, so every check-and-reserve is atomic. Methods are called over RPC by the Worker and scan jobs.
 * Kept free of cloudflare:workers imports so Node tests can drive it with a fake storage.
 */
export class StoreObjectCore{
 constructor(ctx,env,{prompt,contentPrompt=null,fetchImpl=globalThis.fetch,now=Date.now}){
  const db=doSql(ctx.storage),tx=fn=>ctx.storage.transactionSync(fn);
  this.ctx=ctx;
  // WHOSPOST_AI_LIMIT_USD "0" = no site-side cap (the providers' own spend caps are the gate), like WHOSPOST_APIFY_LIMIT_USD.
  this.ai=new AiStoreCore(db,{limitUsd:env.WHOSPOST_AI_LIMIT_USD==='0'?null:number(env.WHOSPOST_AI_LIMIT_USD,1),tx,
   // AI spend shares the daily cap with Apify.
   admit:reserve=>this.store.dailyLimitUsd===null||this.store.dailyCommittedUsd()+reserve/1e6<=this.store.dailyLimitUsd+1e-8});
  this.store=new StoreCore(db,{budgetLimitUsd:env.WHOSPOST_APIFY_LIMIT_USD==='0'?null:number(env.WHOSPOST_APIFY_LIMIT_USD,2),dailyLimitUsd:env.WHOSPOST_DAILY_LIMIT_USD==='0'?null:number(env.WHOSPOST_DAILY_LIMIT_USD,1),globalScanRatePerMin:number(env.WHOSPOST_GLOBAL_SCAN_RATE,20),pledgeRatePerMin:number(env.WHOSPOST_PLEDGE_GLOBAL_PER_MIN,300),tx,extraDailyUsd:since=>this.ai.committedSinceUsd(since),now});
  // WHOSPOST_AI_PROVIDER picks gemini (default, GEMINI_API_KEY) or claude (ANTHROPIC_API_KEY); see server/ai/provider.mjs.
  const {transport,configured}=selectTransport(env,{fetchImpl});
  // Generation runs from the alarm so it survives the request that queued it.
  const schedule=()=>{ctx.storage.setAlarm(now());},enabled=env.WHOSPOST_AI_ENABLED==='1';
  // WHOSPOST_AI_FALLBACK_PROVIDER names a second provider that answers when the primary refuses a job before billing
  // it (spend cap → 429, key problems) or cuts it off at its output limit: "gemini" under the Sonnet primary
  // (Felix 11-01), or "claude" with WHOSPOST_AI_FALLBACK_MODEL (default claude-sonnet-5-5, which needs
  // WHOSPOST_AI_FALLBACK_MAX_OUTPUT_TOKENS 2600 to finish its JSON).
  const fallbackProvider=(env.WHOSPOST_AI_FALLBACK_PROVIDER||'').toLowerCase();
  let fallback=null,contentFallback=null;
  if(fallbackProvider&&fallbackProvider!==(env.WHOSPOST_AI_PROVIDER||'gemini').toLowerCase()){
   const fb=selectTransport({...env,WHOSPOST_AI_PROVIDER:fallbackProvider,WHOSPOST_AI_CLAUDE_MODEL:env.WHOSPOST_AI_FALLBACK_MODEL||'claude-sonnet-5-5'},{fetchImpl});
   fallback=new AiService({store:this.ai,transport:fb.transport,prompt,enabled,configured:fb.configured,maxOutputTokens:number(env.WHOSPOST_AI_FALLBACK_MAX_OUTPUT_TOKENS,2600),now,schedule});
   if(contentPrompt)contentFallback=new AiService({store:this.ai,transport:fb.transport,prompt:contentPrompt,contract:CONTENT_CONTRACT,enabled,configured:fb.configured,maxOutputTokens:CONTENT_OUTPUT_TOKENS,now,schedule});
  }
  this.fallback=fallback;
  this.service=new AiService({store:this.ai,transport,prompt,enabled,configured,maxOutputTokens:number(env.WHOSPOST_AI_MAX_OUTPUT_TOKENS,1800),now,schedule,fallback});
  // The content judgement (signals-v3 item 8, 「AI 判讀內容異常」): same providers and ledger, its own prompt and jobs.
  // Without a content prompt (tests that predate it, the local Node server) it is simply absent: item 8 reads unknown.
  this.contentFallback=contentFallback;
  this.contentService=contentPrompt?new AiService({store:this.ai,transport,prompt:contentPrompt,contract:CONTENT_CONTRACT,enabled,configured,maxOutputTokens:CONTENT_OUTPUT_TOKENS,now,schedule,fallback:contentFallback}):null;
  // "This is not a bot" presses from the browser extension: one row per (account hash, installation hash); only counted, never scored.
  db.exec("CREATE TABLE IF NOT EXISTS appeals(h TEXT NOT NULL,install_hash TEXT NOT NULL,created_at TEXT NOT NULL,reason TEXT NOT NULL DEFAULT '',PRIMARY KEY(h,install_hash))");
  // 帳號背景 reported for 「AI 打詐」 accounts (Felix 10-27): one row per (account, hashed network address).
  db.exec(PROFILE_TABLE_SQL);
  // Anonymous daily counts and dom_broken notices from the extension, aggregated per (day, version, kind).
  db.exec(TELEMETRY_TABLE_SQL);
  // Replies the extension read in the user's browser, kept for the shadow comparison only (worker/ext-replies.mjs).
  db.exec(EXT_REPLIES_TABLE_SQL);
  // Counters added after the table first shipped (Felix 10-27): an existing table gets the columns, zero for old rows.
  for(const c of TELEMETRY_COUNTERS)try{db.exec(`ALTER TABLE ext_telemetry ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`);}catch{}
 }
 /** The public hashed account list for the extension (worker/account-list.mjs), signals-v2 unless `version` says v3. */
 listEntries(version){return accountList(this,version);}
 /** The export as a Response over the stored text, its ETag in the header: RPC hands the Worker the body as a stream, so
  *  the megabyte of text is never a string in the Worker (as a string it still cost about 12 ms of CPU per edge miss).
  *  listBuckets: the v2 entries under the given hash prefixes. */
 async listExport(version){const {text,etag}=await accountListText(this,version);return new Response(text,{headers:{ETag:`"${etag}"`}});}
 listBuckets(prefixes){return accountListBuckets(this,prefixes);}
 appeal(body){return saveAppeal(this,body);}
 profileReport(body,reporter){return saveProfileReport(this,body,reporter);}
 profileStats(){return profileStats(this);}
 telemetry(body){return saveReport(this,body);}
 telemetrySummary(days){return reportSummary(this,days);}
 extRepliesTarget(scanId,reporter){return extRepliesTarget(this,scanId,reporter);}
 extReplies(submission){return saveExtReplies(this,submission);}
 extRepliesSummary(){return extRepliesSummary(this);}
 requestScan(username,profile,options){return this.store.requestScan(username,profile,options);}
 wouldStart(username,profile,options){return this.store.wouldStart(username,profile,options);}
 scanView(id){return this.store.scanView(id);}
 budgetSummary(){return this.store.budgetSummary();}
 dailySummary(){return this.store.dailySummary();}
 browserSummary(){return this.store.browserSummary();}
 pledge(tokenHash){return this.store.pledge(tokenHash);}
 pledgeCount(){return this.store.pledgeCount();}
 get(id){return this.store.get(id);}
 update(id,patch){return this.store.update(id,patch);}
 getState(id){return this.store.getState(id);}
 setState(id,state){return this.store.setState(id,state);}
 comparison(username,targets){return this.store.comparison(username,targets);}
 saveEvidence(id,rows){return this.store.saveEvidence(id,rows);}
 saveAnalysis(id,result){return this.store.saveAnalysis(id,result);}
 cacheSet(key,value,ttl){return this.store.cacheSet(key,value,ttl);}
 cacheGet(key){return this.store.cacheGet(key);}
 // RPC does not carry custom error fields, so budget refusals come back as values.
 budgetReserve(key,amount){try{return {ok:true,...this.store.budget.reserve(key,amount)};}catch(e){return budgetError(e);}}
 budgetSettle(key,amount,options){try{this.store.budget.settle(key,amount,options);return {ok:true};}catch(e){return budgetError(e);}}
 aiStatus(){return this.service.capabilities();}
 /** Both judgements of a scan: result is the behaviour judgement (as before), content the content judgement or null when
  *  this object has none. */
 aiInspect(id){const scan=this.store.get(id);return scan&&{account:scan.account.username,result:this.service.inspect(scan),content:this.contentService?.inspect(scan)??null};}
 aiRevalidate(id){const scan=this.store.get(id);return scan&&this.service.revalidate(scan);}
 aiDiagnose(id){const scan=this.store.get(id);return scan&&this.service.diagnose(scan);}
 aiStart(id,options={}){const scan=this.store.get(id);return scan&&startBoth(this,scan,options);}
 /** Starts AI from a completed scan the scan job holds in memory, before that scan is saved: both judgements at once,
  *  so the wait for the two is the slower one. */
 aiStartScan(scan,options={}){return scan&&startBoth(this,scan,options);}
 // The behaviour and content judgements of one check are queued together: worked two at a time, so the second does not
 // wait out the first (the extension waits a minute for both). Each job keeps its own failure handling.
 async alarm(){
  const run=key=>serviceFor(this,key).work(key).catch(e=>{log('error','do.error',{object:'WhospostStore',method:'alarm',key,error:e});this.ai.fail(key,'indeterminate',Date.now());});
  const keys=[...this.ai.queuedKeys()];for(let i=0;i<keys.length;i+=AI_PARALLEL)await Promise.all(keys.slice(i,i+AI_PARALLEL).map(run));
 }
 /** Admin recovery after a person has checked the Apify run list: drops dispatches that never got a run ID
  *  and releases their reservations, so the scan can be requested again. */
 releaseUnknownDispatch(id){
  return this.ctx.storage.transactionSync(()=>{
   if(!this.store.get(id))return null;
   const state=this.store.getState(id),released=[];
   for(const [key,job] of Object.entries(state.jobs??{}))if(job.dispatched&&!job.runId){if(job.reservedKey)this.store.budget.settle(job.reservedKey,0,{final:true});delete state.jobs[key];state.releases={...state.releases,[key]:(state.releases?.[key]??0)+1};released.push(key);}
   this.store.setState(id,state);
   return {scanId:id,released};
  });
 }
 requestLog(){return this.store.requestLog();}
 /** One page of a table for backups, ordered by SQLite rowid so a full export never reads the whole table in one
  *  statement. `after` is the last rowid of the previous page (0 to start); `rows` carry a `_rowid` cursor column. */
 exportPage(table,after=0,limit=500){
  if(!BACKUP_TABLES.has(table))throw new Error(`unknown table ${table}`);
  const cap=Math.min(500,Math.max(1,Math.floor(Number(limit)||25))),maxBytes=4*1024*1024;
  const fetched=this.store.db.prepare(`SELECT rowid AS _rowid,* FROM ${table} WHERE rowid>? ORDER BY rowid LIMIT ?`).all(after,cap);
  const rows=[];let bytes=0;
  for(const row of fetched){
   const size=new TextEncoder().encode(JSON.stringify(row)).byteLength;
   if(size>maxBytes)throw new Error(`backup row exceeds 4 MiB: ${table} rowid ${row._rowid}`);
   if(bytes+size>maxBytes)break;
   rows.push(row);bytes+=size;
  }
  return {rows,next:rows.length<fetched.length||fetched.length===cap?rows.at(-1)?._rowid??null:null};
 }
 /** Admin backfill: completed scans with no rows whose jobs all failed become failed, so they are fetched again on request. */
 failEmptyScans(){const ids=this.store.failEmptyScans();return {changed:ids.length,ids};}
 /** Admin list of every scan, newest first: account, status, signal count and the Apify spend booked under its ID. */
 adminScans(){
  const spend=new Map();
  for(const r of this.store.db.prepare('SELECT key,reserved,actual,final FROM budget').all()){const id=r.key.split(':')[0];spend.set(id,(spend.get(id)??0)+(r.final?r.actual??0:Math.max(r.actual??0,r.reserved)));}
  return this.store.db.prepare('SELECT id,result_json FROM scans ORDER BY created_at DESC').all().map(({id,result_json})=>{
   const scan=JSON.parse(result_json);
   return {id,username:scan.account?.username??null,status:scan.status,createdAt:scan.createdAt??null,completedAt:scan.completedAt??null,
    errorCode:scan.error?.code??null,posts:scan.posts?.length??0,comments:scan.comments?.length??0,
    signals:scan.status==='completed'?signalScore(scan).value:null,apifyUsd:Number((spend.get(id)??0).toFixed(6))};
  });
 }
 /** Admin seed: copies saved scans and AI results; never imports spend ledgers. */
 importSeed(seed){
  const db=this.store.db,insert=(table,rows,columns)=>{const stmt=db.prepare(`INSERT OR IGNORE INTO ${table}(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`);for(const r of rows??[])stmt.run(...columns.map(c=>r[c]??null));return rows?.length??0;};
  return this.ctx.storage.transactionSync(()=>({
   scans:insert('scans',seed.scans,['id','username','status','created_at','updated_at','result_json','provider_state_json']),
   observations:insert('observations',seed.observations,['scan_id','author','content_id','observed_at','source','evidence_json']),
   evidence:insert('evidence',seed.evidence,['id','author','kind','text','posted_at','url','parent_url','fetched_at','source','scan_id','is_quote','is_repost']),
   analysisRuns:insert('analysis_runs',seed.analysis_runs,['run_id','scan_id','version','analyzed_at','result_json']),
   aiJobs:insert('ai_jobs',seed.ai_jobs,['key','status','plan','updated','error','raw','projection','usage','actual_model'])
  }));
 }
}
/** Store interface for runScan backed by the data Durable Object stub. */
export function remoteStore(stub){
 const rethrow=r=>{if(!r.ok)throw Object.assign(new Error(r.message),{code:r.code});return r;};
 return {
  get:id=>stub.get(id),update:(id,patch)=>stub.update(id,patch),getState:id=>stub.getState(id),setState:(id,state)=>stub.setState(id,state),
  comparison:(u,t)=>stub.comparison(u,t),saveEvidence:(id,rows)=>stub.saveEvidence(id,rows),saveAnalysis:(id,r)=>stub.saveAnalysis(id,r),cacheSet:(k,v,ttl)=>stub.cacheSet(k,v,ttl),cacheGet:k=>stub.cacheGet(k),
  budget:{reserve:async(key,amount)=>rethrow(await stub.budgetReserve(key,amount)),settle:async(key,amount,options)=>{rethrow(await stub.budgetSettle(key,amount,options));}}
 };
}
