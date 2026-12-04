const TWEAK_DEFAULTS = /*EDITMODE-BEGIN*/{
 "theme":"light",
 "density":"regular",
 "accent":"Indigo",
 "role":"parent",
 "dataState":"ready",
 "recipientAccess":true
}/*EDITMODE-END*/;

const ACCENTS={Indigo:[262,0.15],Blue:[245,0.14],Graphite:[262,0.0]};

function Placeholder({route}){
 const n=NAV.find(x=>x[0]===route);
 return <div className="page"><div className="ph"><div><div className="crumb">{n?n[1]:route}</div><h1>{n?n[1]:route}</h1></div></div>
  <div className="card"><Empty icon={n?n[2]:'overview'} title="Designed in the next pass" body="This pass covers the app shell, Group overview, Campaigns and the Campaign report with the Event inspector. Workflow builder and Template editor come next, then the remaining screens."/></div></div>;
}

function Denied({b}){
 return <div className="page"><div className="card" style={{marginTop:24}}><Empty icon="lock" title={`You don't have access to ${b.name}`} body={`${b.name} data is only visible to its members. You're signed in as Sam Patel with access to AiVACO and Gempro. Nothing from ${b.name} has been loaded.`} action={<div style={{display:'flex',gap:8,marginTop:8}}><button className="btn primary">Request access</button><button className="btn">Switch business</button></div>}/></div></div>;
}

function App(){
 const [t,setTweak]=useTweaks(TWEAK_DEFAULTS);
 const [route,setRoute]=React.useState(()=>localStorage.getItem('sig.route')||'overview');
 const [biz,setBiz]=React.useState(()=>localStorage.getItem('sig.biz')||'all');
 const [collapsed,setCollapsed]=React.useState(false);
 const [ev,setEv]=React.useState(null);
 const access=['aivaco','gempro'];
 React.useEffect(()=>{localStorage.setItem('sig.route',route);localStorage.setItem('sig.biz',biz);},[route,biz]);
 React.useEffect(()=>{if(t.role!=='parent'&&biz==='all')setBiz('aivaco');},[t.role]);
 React.useEffect(()=>{const r=document.documentElement;r.dataset.theme=t.theme;r.dataset.density=t.density;const [h,c]=ACCENTS[t.accent]||ACCENTS.Indigo;r.style.setProperty('--accent',`oklch(${t.theme==='dark'?0.72:0.5} ${c} ${h})`);r.style.setProperty('--accent-soft',`oklch(${t.theme==='dark'?0.28:0.95} ${c*0.3} ${h})`);},[t.theme,t.density,t.accent]);
 const go=r=>{setRoute(r);document.querySelector('.content')?.scrollTo(0,0);};
 const cur=biz==='all'?null:SIG.businesses.find(b=>b.id===biz);
 const denied=t.role!=='parent'&&cur&&!access.includes(cur.id);
 let page;
 if(denied)page=<Denied b={cur}/>;
 else if(route==='overview')page=<Overview biz={biz} go={go} view={t.dataState}/>;
 else if(route==='campaigns')page=<CampaignsList go={go} biz={biz}/>;
 else if(route==='campaign')page=<CampaignReport openEvent={setEv} canViewRecipients={t.recipientAccess}/>;
 else page=<Placeholder route={route}/>;
 return <div className="app">
  <Sidebar route={route} go={go} collapsed={collapsed} setCollapsed={setCollapsed} alertCount={SIG.alerts.filter(a=>a.sev!=='info').length}/>
  <div className="main">
   <Topbar biz={biz} setBiz={setBiz} role={t.role} access={access} go={go} theme={t.theme} setTheme={v=>setTweak('theme',v)}/>
   <div className="content" data-screen-label={route}>{page}</div>
  </div>
  {ev&&<EventInspector ev={ev} onClose={()=>setEv(null)}/>}
  <TweaksPanel>
   <TweakSection label="Appearance"/>
   <TweakRadio label="Theme" value={t.theme} options={['light','dark']} onChange={v=>setTweak('theme',v)}/>
   <TweakRadio label="Density" value={t.density} options={['regular','compact']} onChange={v=>setTweak('density',v)}/>
   <TweakRadio label="Accent" value={t.accent} options={['Indigo','Blue','Graphite']} onChange={v=>setTweak('accent',v)}/>
   <TweakSection label="Who's signed in"/>
   <TweakRadio label="Role" value={t.role} options={[['parent','Parent admin'],['business','Business user']].map(x=>x[0])} onChange={v=>setTweak('role',v)}/>
   <TweakToggle label="Can view recipient data" value={t.recipientAccess} onChange={v=>setTweak('recipientAccess',v)}/>
   <TweakSection label="Overview state"/>
   <TweakSelect label="Data state" value={t.dataState} options={['ready','loading','empty','error']} onChange={v=>setTweak('dataState',v)}/>
   <TweakButton label="Open campaign report" onClick={()=>go('campaign')}/>
  </TweaksPanel>
 </div>;
}

ReactDOM.createRoot(document.getElementById('root')).render(<App/>);
