import {useEffect, useRef, useState} from 'react';
import {api, type Paper} from './api';

type AbstractZh = {brief:string;translation:string};
export default function SearchAbstract({paper}:{paper:Paper}) {
  const host=useRef<HTMLDivElement>(null);
  const [result,setResult]=useState<AbstractZh>();
  const [error,setError]=useState('');
  const [attempt,retry]=useState(0);
  useEffect(()=>{
    if(!host.current || !paper.abstract)return;
    let current=true;
    const observer=new IntersectionObserver(entries=>{
      if(!entries.some(entry=>entry.isIntersecting))return;
      observer.disconnect();
      api<AbstractZh>('/papers/'+paper.id+'/abstract-zh','POST').then(data=>{if(current)setResult(data);})
        .catch(e=>{if(current)setError(e.message);});
    });
    observer.observe(host.current);
    return ()=>{current=false;observer.disconnect();};
  },[paper.id,paper.abstract,attempt]);
  if(!paper.abstract)return <p className="muted">来源未提供摘要</p>;
  return <div ref={host} className="search-abstract"><strong>中文速览</strong>
    {result?<p>{result.brief}</p>:error?<div>{error} <button onClick={()=>{setError('');retry(n=>n+1);}}>重试</button></div>:<p className="muted">正在准备中文速览…</p>}
    {result && <details><summary>完整摘要译文</summary><p>{result.translation}</p></details>}
    <details><summary>摘要原文</summary><p>{paper.abstract}</p></details>
  </div>;
}
