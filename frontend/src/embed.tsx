/**
 * 把 PaperNest 嵌入其他平台的前端入口。
 *
 *   import {PaperNestModule} from 'papernest/frontend/src/embed';
 *   <PaperNestModule apiBase="/api/papernest" tokenHeader="X-Hub-Token" user={{id, name}} onUnauthorized={...}/>
 *
 * - 不渲染 PaperNest 自己的登录页、侧栏和页脚，导航变成顶部分组标签；
 * - 主题色通过 CSS 变量（--pn-accent 等）由宿主覆盖，见 theme.css；
 * - 后端需配合 backend/embed.py 使用。
 */
import React from 'react';
import App from './App';
import {configureApi} from './api';
import './style.css';
import './workbench.css';
import './theme.css';

export type PaperNestModuleProps={
  apiBase:string;
  user:{id:string;name:string};
  tokenHeader?:string;
  onUnauthorized?:()=>void;
};

class Boundary extends React.Component<{children:React.ReactNode},{error:string}>{
  state={error:''};
  static getDerivedStateFromError(error:Error){return {error:error.message};}
  render(){return this.state.error?<div className="fatal"><h2>论文模块出现问题</h2><p>{this.state.error}</p><button onClick={()=>this.setState({error:''})}>重试</button></div>:this.props.children;}
}

export function PaperNestModule({apiBase,user,tokenHeader='X-PaperNest-Token',onUnauthorized}:PaperNestModuleProps){
  configureApi({base:apiBase,tokenHeader,...(onUnauthorized?{onUnauthorized}:{})});
  return <div className="pn-root"><Boundary><App key={user.id} embedded user={user}/></Boundary></div>;
}

export default PaperNestModule;
