import {useEffect,useState} from 'react';
import {BookOpen} from 'lucide-react';
import {api,setToken} from './api';
import App from './App';

export default function Account(){
  const [session,setSession]=useState<{user:{id:string;name:string}|null;claim_available:boolean}>();
  const [register,setRegister]=useState(false);
  const [name,setName]=useState('');
  const [password,setPassword]=useState('');
  const [claim,setClaim]=useState('');
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  async function refresh(){
    const info=await api('/auth/session');setToken(info.token);setSession(info);
  }
  useEffect(()=>{void refresh().catch(e=>setError(e.message));},[]);
  if(session?.user)return <App key={session.user.id} user={session.user} logout={async()=>{await api('/auth/logout','POST');location.reload();}}/>;
  return <main className="account-screen"><section>
    <div className="account-brand"><BookOpen/> 知阅 PaperNest</div>
    <h1>{register?'创建账号':'登录知阅'}</h1>
    {error&&<p role="alert">{error}</p>}
    <form onSubmit={async e=>{
      e.preventDefault();setBusy(true);setError('');
      try{await api('/auth/'+(register?'register':'login'),'POST',{name,password,claim:register?claim:''});setPassword('');setClaim('');await refresh();}
      catch(err){setError((err as Error).message);}finally{setBusy(false);}
    }}>
      <label>用户名<input autoComplete="username" required maxLength={48} value={name} onChange={e=>setName(e.target.value)}/></label>
      <label>密码<input type="password" autoComplete={register?'new-password':'current-password'} required minLength={register?8:1} maxLength={256} value={password} onChange={e=>setPassword(e.target.value)}/></label>
      {register&&session?.claim_available&&<details><summary>认领原有的本机论文库</summary><label>一次性认领码<input value={claim} onChange={e=>setClaim(e.target.value)}/></label><small>原使用者可从服务器数据目录的「原资料认领码.txt」获取。新用户留空即可。</small></details>}
      <button className="primary" disabled={busy||!session}>{register?'注册并登录':'登录'}</button>
    </form>
    <button className="text-button" onClick={()=>{setRegister(!register);setError('');}}>{register?'已有账号，去登录':'注册新账号'}</button>
  </section></main>;
}
