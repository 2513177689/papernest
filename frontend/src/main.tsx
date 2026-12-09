import React from 'react';
import {createRoot} from 'react-dom/client';
import Account from './Account';
import './style.css';
import './workbench.css';
import './theme.css';
class Boundary extends React.Component<{children:React.ReactNode},{error:string}>{
  state={error:''};static getDerivedStateFromError(error:Error){return {error:error.message};}
  render(){return this.state.error?<div className="fatal"><h2>页面出现问题</h2><p>{this.state.error}</p><button onClick={()=>location.reload()}>重新加载</button></div>:this.props.children;}
}
createRoot(document.getElementById('root')!).render(<Boundary><div className="pn-root"><Account/></div></Boundary>);
