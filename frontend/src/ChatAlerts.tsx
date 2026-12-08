import {apiBase} from './api';
import {useEffect,useState} from 'react';
import {MessageCircle,X} from 'lucide-react';

type Alert={id:number;team:string;group_name:string;author:string;preview:string;count:number};

export default function ChatAlerts({enter}:{enter:(group:string)=>void}) {
  const [alerts,setAlerts]=useState<Alert[]>([]);
  useEffect(()=>{
    const source=new EventSource(apiBase()+'/groups/notifications');
    source.onmessage=e=>{
      const item:Alert=JSON.parse(e.data);
      setAlerts(old=>{
        const prior=old.find(a=>a.team===item.team);
        if(prior && prior.id>=item.id)return old;
        return [...old.filter(a=>a.team!==item.team),{...item,count:(prior?.count||0)+1}];
      });
    };
    return ()=>source.close();
  },[]);
  const dismiss=(team:string)=>setAlerts(old=>old.filter(a=>a.team!==team));
  return <aside className="chat-alerts" aria-label="群聊新消息" aria-live="polite">
    {alerts.map(a=><div key={a.team} className="chat-alert">
      <button className="chat-alert-open" onClick={()=>{dismiss(a.team);enter(a.team);}}>
        <MessageCircle size={19}/><span><strong>{a.group_name} · {a.count} 条新消息</strong><small>{a.author}：{a.preview}</small></span>
      </button>
      <button className="icon-button" aria-label={'关闭提醒 '+a.group_name} onClick={()=>dismiss(a.team)}><X size={14}/></button>
    </div>)}
  </aside>;
}
