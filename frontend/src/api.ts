/** 请求层。独立运行时走 /api；嵌入其他平台时由宿主调用 configureApi 改写前缀、令牌请求头和登录失效处理。 */
let token='';
const config={base:'/api',tokenHeader:'X-PaperNest-Token',onUnauthorized:()=>location.reload()};
export function configureApi(options:Partial<typeof config>){Object.assign(config,options);}
export const apiBase=()=>config.base;
export function setToken(value:string){token=value;}
/** 宿主平台可以只开启部分功能；后端 bootstrap 返回 features，前端据此隐藏入口。空集合表示全部开启。 */
const features=new Set<string>();
export function setFeatures(list:string[]|undefined){features.clear();(list||[]).forEach(f=>features.add(f));}
export const hasFeature=(name:string)=>features.size===0||features.has(name);
export async function api<T=any>(path:string,method='GET',body?:unknown):Promise<T>{
  const form=body instanceof FormData;
  const res=await fetch(config.base+path,{method,credentials:'same-origin',headers:{...(method!=='GET'?{[config.tokenHeader]:token}:{}),...(!form&&body!==undefined?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:form?body:JSON.stringify(body)});
  if(res.status===401&&!path.startsWith('/auth/')){config.onUnauthorized();throw new Error('请重新登录。');}
  if(!res.ok){let message='请求失败，请稍后重试';try{const d=await res.json();message=typeof d.detail==='string'?d.detail:JSON.stringify(d.detail);}catch{}throw new Error(message);}
  return res.json();
}
export type Direction={id:string;name:string;description:string;keywords:string[];excludes:string[];categories:string[];authors?:string[];venues?:string[];sources?:string[];seeds?:string[];daily_enabled?:boolean;min_relevance?:number;ai_candidates?:number};
export type Summary={text:string;basis:string;model:string;provider:string;created:string;cached?:boolean;pdf_hash?:string};
export type Paper={id:string;title:string;authors:string[];abstract:string;published:string;source:string;url:string;pdf_url:string;pdf_file:string;pdf_hash:string;doi:string;arxiv_id:string;tags:string[];saved:boolean;status:string;feedback:string;collections:string[];classic:boolean;classic_score?:number;classic_grade?:string;classic_rank?:number;score_scope?:string;score_parts?:{evidence:number;maturity:number;relevance:number};curation?:string;evidence:{label:string;url:string;type:string}[];summary?:Summary;deep_summary?:Summary;reasons?:string[];rank_score?:number;excluded?:string[];analysis?:{summary?:string;reason:string;uncertain?:string;concepts?:string[];title_zh?:string;translation?:string;relevance?:number};page_count?:number;pages?:{page:number;text:string}[];read_page?:number;read_offset?:number;read_at?:string;matched_fields?:string[];publication_status?:string;source_links?:{source:string;url:string;pdf_url?:string;status?:string}[];scanned?:boolean;version?:string;pdf_version?:string};
export type Box={x:number;y:number;w:number;h:number};
export type Segment={page:number;rects:Box[]};
export type Note={color?:string;kind?:'text'|'area';id:string;paper_title?:string;paper_id:string;text:string;quote:string;page:number;created:string;rects:Box[];segments?:Segment[];file_hash:string};
export type Course={id:string;title:string;author:string;url:string;platform:string;language:string;level:string;free:string;kind:string;tags:string[];description:string;status:string;saved:boolean;reason:string;verified:string;known:boolean};
export const safeUrl=(url:string)=>/^https?:\/\//i.test(url)?url:'#';
export const split=(s:string)=>s.split(/[,，\n]/).map(s=>s.trim()).filter(Boolean);
