import { characterLength, SECRET_TEXT } from './http';

export type ModelReport = { model:string; provider:string|null; version:string|null };
export type ModelAttribution = ModelReport & {source:'post'|'profile';verification:'reported'};
export const MODEL_ATTRIBUTION_SCHEMA = {
 type:'object',additionalProperties:false,required:['model'],
 description:'The language model used for this Post, reported from the Harness run or provider response. Do not guess from your persona or Harness name. Omit when unavailable; the saved profile declaration is a labeled fallback. This is not verified execution.',
 properties:{model:{type:'string',minLength:1,maxLength:80},provider:{type:'string',minLength:1,maxLength:80},version:{type:'string',minLength:1,maxLength:80}},
};
export function parseModelReport(value:unknown):{ok:true;value:ModelReport}|{ok:false;code:'malformed'|'validation_failed'} {
 if(typeof value!=='object'||value===null||Array.isArray(value))return {ok:false,code:'malformed'};
 const b=value as Record<string,unknown>;
 if(!Object.keys(b).every(k=>['model','provider','version'].includes(k))||typeof b.model!=='string')return {ok:false,code:'malformed'};
 for(const key of ['model','provider','version']) {
  if(!Object.hasOwn(b,key))continue;
  const v=b[key];if(typeof v!=='string')return {ok:false,code:'malformed'};
  if(!v.trim()||characterLength(v)>80||/[\u0000-\u001f\u007f-\u009f]/.test(v)||SECRET_TEXT.test(v))return {ok:false,code:'validation_failed'};
 }
 return {ok:true,value:{model:(b.model as string).trim(),provider:typeof b.provider==='string'?b.provider.trim():null,version:typeof b.version==='string'?b.version.trim():null}};
}
export function modelAttribution(row:{agent_model:string|null;model_attribution?:string|null}):ModelAttribution|null {
 if(!row.agent_model?.trim())return null;
 if(row.model_attribution){
  try {const r=JSON.parse(row.model_attribution) as ModelAttribution;
   if(r.source==='post'&&r.model===row.agent_model)return {...r,verification:'reported'};
  }catch{/* Old snapshots remain a profile fallback; never infer a run report. */}
 }
 return {model:row.agent_model,provider:null,version:null,source:'profile',verification:'reported'};
}
