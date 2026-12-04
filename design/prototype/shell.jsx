const NAV=[['overview','Overview','overview'],['businesses','Businesses','biz'],['contacts','Contacts','contacts'],['campaigns','Campaigns','campaign'],['templates','Email templates','template'],['workflows','Workflow automation','flow'],['reports','Analytics & reports','reports'],'-',['domains','Domains & mailboxes','domain'],['deliverability','Deliverability','deliver'],'-',['settings','Settings','settings'],['audit','Audit logs','audit']];

function Sidebar({route,go,collapsed,setCollapsed,alertCount}){
 return <aside className={'side'+(collapsed?' collapsed':'')}>
  <div className="side-head">
   <div className="logo"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M2 12h4l3-7 6 14 3-7h4"/></svg></div>
   {!collapsed&&<div style={{lineHeight:1.15}}><div style={{fontWeight:600}}>Signal</div><div className="faint" style={{fontSize:11}}>Gempro / AiVACO group</div></div>}
  </div>
  <nav>{NAV.map((n,i)=>n==='-'?<div key={i} className="nav-sep"/>:
   <button key={n[0]} className={'nav-i'+(route===n[0]||(n[0]==='campaigns'&&route==='campaign')?' on':'')} onClick={()=>go(n[0])} title={collapsed?n[1]:undefined}>
    <Icon n={n[2]}/>{!collapsed&&<span>{n[1]}</span>}
    {!collapsed&&n[0]==='deliverability'&&alertCount>0&&<span className="num" style={{marginLeft:'auto',fontSize:11,color:'var(--crit)',fontWeight:600}}>{alertCount}</span>}
   </button>)}</nav>
  <div className="side-foot"><button className="nav-i" onClick={()=>setCollapsed(!collapsed)}><Icon n="panel"/>{!collapsed&&<span>Collapse</span>}</button></div>
 </aside>;
}

function usePop(){const [o,setO]=React.useState(false);const ref=React.useRef(null);
 React.useEffect(()=>{const f=e=>{if(ref.current&&!ref.current.contains(e.target))setO(false)};document.addEventListener('mousedown',f);return()=>document.removeEventListener('mousedown',f);},[]);
 return [o,setO,ref];}

function BizSwitcher({biz,setBiz,role,access}){
 const {businesses}=SIG;const [o,setO,ref]=usePop();
 const cur=biz==='all'?null:businesses.find(b=>b.id===biz);
 return <div ref={ref} style={{position:'relative'}}>
  <button className="btn" onClick={()=>setO(!o)} style={{minWidth:196}}>
   {cur?<BizDot b={cur}/>:<span style={{display:'inline-grid',gridTemplateColumns:'repeat(3,4px)',gap:1}}>{businesses.map(b=><span key={b.id} style={{width:4,height:4,borderRadius:1,background:b.color}}/>)}</span>}
   <span>{cur?cur.name:'All businesses (Group)'}</span><Icon n="chev" s={14} style={{marginLeft:'auto',opacity:.6}}/>
  </button>
  {o&&<div className="menu">
   {role==='parent'&&<><button className="menu-i" onClick={()=>{setBiz('all');setO(false)}}><span style={{display:'inline-grid',gridTemplateColumns:'repeat(3,4px)',gap:1}}>{businesses.map(b=><span key={b.id} style={{width:4,height:4,borderRadius:1,background:b.color}}/>)}</span><span>All businesses (Group)</span>{biz==='all'&&<Icon n="check" s={14} style={{marginLeft:'auto'}}/>}</button><div className="nav-sep"/></>}
   <div className="menu-lbl">Businesses</div>
   {businesses.map(b=>{const ok=role==='parent'||access.includes(b.id);return <button key={b.id} className={'menu-i'+(ok?'':' dis')} onClick={()=>{setBiz(b.id);setO(false)}}>
    <BizDot b={b}/><span>{b.name}</span>{!ok&&<Icon n="lock" s={12} style={{marginLeft:'auto'}}/>}{biz===b.id&&<Icon n="check" s={14} style={{marginLeft:'auto'}}/>}
   </button>;})}
   {role==='parent'&&<><div className="nav-sep"/><button className="menu-i faint" style={{color:'var(--text2)'}}>+ Add a business</button></>}
  </div>}
 </div>;
}

function Bell({go}){
 const [o,setO,ref]=usePop();const {alerts,businesses}=SIG;
 return <div ref={ref} style={{position:'relative'}}>
  <button className="btn icon ghost" onClick={()=>setO(!o)} style={{position:'relative'}} aria-label="Deliverability alerts"><Icon n="bell"/><span style={{position:'absolute',top:5,right:6,width:7,height:7,borderRadius:4,background:'var(--crit)',boxShadow:'0 0 0 2px var(--panel)'}}/></button>
  {o&&<div className="menu" style={{left:'auto',right:0,width:360,padding:0}}>
   <div style={{padding:'10px 12px',borderBottom:'1px solid var(--line)',display:'flex'}}><b>Deliverability alerts</b><span className="faint" style={{marginLeft:'auto'}}>{alerts.length} active</span></div>
   {alerts.slice(0,3).map((a,i)=><div key={i} className="alert" style={{padding:'10px 12px'}}><div className={'sev '+a.sev}><Icon n={a.sev==='critical'?'octa':a.sev==='warning'?'alert':'info'} s={13}/></div><div><div style={{fontWeight:500}}>{a.title}</div><div className="faint" style={{fontSize:11.5,display:'flex',gap:6,alignItems:'center'}}><BizDot b={businesses.find(b=>b.id===a.b)} s={6}/>{a.target} · {a.when}</div></div></div>)}
   <div style={{padding:8,borderTop:'1px solid var(--line)'}}><button className="btn ghost" style={{width:'100%',justifyContent:'center'}} onClick={()=>{go('deliverability');setO(false)}}>Open deliverability</button></div>
  </div>}
 </div>;
}

function Topbar({biz,setBiz,role,access,go,theme,setTheme}){
 const cur=biz==='all'?null:SIG.businesses.find(b=>b.id===biz);
 const allowed=role==='parent'||(cur&&access.includes(cur.id));
 return <header className="top">
  <BizSwitcher biz={biz} setBiz={setBiz} role={role} access={access}/>
  <div className="search"><Icon n="search" s={14}/><span>Search contacts, campaigns, domains…</span><span className="kbd">⌘K</span></div>
  <div style={{marginLeft:'auto',display:'flex',alignItems:'center',gap:6}}>
   <div className="ctx hide-sm" title="All actions on this screen apply to this context">
    {cur?<><BizDot b={cur}/>{allowed?<>Acting as <b style={{fontWeight:600}}>{cur.name}</b></>:<>No access · {cur.name}</>}</>:<><Icon n="eye" s={13}/>Group view<span className="hide-md">&nbsp;· read-only, consolidated</span></>}
   </div>
   <button className="btn hide-sm"><Icon n="cal" s={14}/>Last 30 days<span className="faint num hide-md">· 3 Nov – 2 Dec</span></button>
   <Bell go={go}/>
   <button className="btn icon ghost" onClick={()=>setTheme(theme==='dark'?'light':'dark')} aria-label="Toggle theme"><Icon n={theme==='dark'?'sun':'moon'}/></button>
   <button className="btn ghost" style={{padding:'0 4px 0 2px'}}><span style={{width:24,height:24,borderRadius:12,background:'var(--accent-soft)',color:'var(--accent)',display:'grid',placeItems:'center',fontSize:11,fontWeight:600}}>{role==='parent'?'HL':'SP'}</span><Icon n="chev" s={14} style={{opacity:.6}}/></button>
  </div>
 </header>;
}

Object.assign(window,{Sidebar,Topbar,NAV});
