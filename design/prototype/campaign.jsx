function CampaignsList({go,biz}){
 const {businesses}=SIG;
 const list=[['Q1 Ops Leaders Outreach','aivaco','Completed',1240,1198,63,412],['Winter escape: city breaks','escapaholics','Sending',4800,3120,201,388],['Board-pack automation webinar','gempro','Completed',2210,2164,58,301],['Supplier onboarding nudge','pqp','Scheduled',640,null,null,null],['Partner programme launch','triark','Paused',980,902,6,144],['NXT design-partner intro','nxt','Draft',null,null,null,null]].filter(r=>biz==='all'||r[1]===biz);
 return <div className="page">
  <div className="ph"><div><div className="crumb">Campaigns</div><h1>Campaigns</h1></div><div style={{marginLeft:'auto'}}><button className="btn primary">New campaign</button></div></div>
  <Card pad={false}>{list.length?<div className="scroll-x"><table className="t">
   <thead><tr><th>Campaign</th><th>Business</th><th>Status</th><th className="r">Recipients</th><th className="r">Delivered</th><th className="r">Likely-human clicks</th><th className="r faint">Raw clicks</th></tr></thead>
   <tbody>{list.map(r=>{const b=businesses.find(x=>x.id===r[1]);return <tr key={r[0]} className="click" onClick={()=>r[0].startsWith('Q1')&&go('campaign')}>
    <td style={{fontWeight:500}}>{r[0]}</td><td><span style={{display:'flex',alignItems:'center',gap:6}}><BizDot b={b}/>{b.name}</span></td>
    <td><span className={'pill '+(r[2]==='Paused'?'warn':r[2]==='Sending'?'ok':'')}>{r[2]}</span></td>
    <td className="r">{fmt(r[3])}</td><td className="r">{fmt(r[4])}</td><td className="r" style={{color:'var(--human)',fontWeight:600}}>{fmt(r[5])}</td><td className="r faint">{fmt(r[6])}</td></tr>;})}</tbody>
  </table></div>:<Empty title="No campaigns" body="This business hasn't created a campaign yet."/>}</Card>
 </div>;
}

function Weight({w}){
 const v=parseFloat(w.replace('−','-'));const na=isNaN(v);
 const col=na||v===0?'var(--text3)':v>0?'var(--human)':'var(--auto)';
 return <div style={{display:'flex',alignItems:'center',gap:6,width:110}}>
  <span className="num mono" style={{width:40,textAlign:'right',color:col,fontWeight:600}}>{w}</span>
  <div style={{flex:1,height:6,position:'relative',background:'var(--sunk)',borderRadius:2}}>
   <div style={{position:'absolute',left:'50%',top:-2,bottom:-2,width:1,background:'var(--line2)'}}/>
   {!na&&v!==0&&<div style={{position:'absolute',top:0,bottom:0,borderRadius:2,background:col,left:v>0?'50%':(50+v*50)+'%',width:Math.abs(v)*50+'%'}}/>}
  </div>
 </div>;
}

function EventInspector({ev,onClose}){
 React.useEffect(()=>{const f=e=>e.key==='Escape'&&onClose();window.addEventListener('keydown',f);return()=>window.removeEventListener('keydown',f);},[]);
 if(!ev)return null;
 return <><div className="drawer-scrim" onClick={onClose}/>
 <aside className="drawer" role="dialog" aria-label="Event inspector">
  <div style={{display:'flex',alignItems:'center',gap:10,padding:'14px 16px',borderBottom:'1px solid var(--line)'}}>
   <div style={{minWidth:0}}><div className="faint" style={{fontSize:11.5,whiteSpace:'nowrap'}}>Event inspector · click</div><div className="mono" style={{fontSize:13,color:'var(--text)'}}>{ev.id}</div></div>
   <button className="btn icon ghost" style={{marginLeft:'auto'}} onClick={onClose} aria-label="Close"><Icon n="x"/></button>
  </div>
  <div style={{flex:1,overflow:'auto',padding:16,display:'flex',flexDirection:'column',gap:22}}>
   <div style={{display:'flex',flexDirection:'column',gap:10}}>
    <div style={{display:'flex',alignItems:'center',gap:8,flexWrap:'wrap'}}><ClassBadge c={ev.cls}/><span className="tag">Rules v4</span><span className="faint" style={{fontSize:11.5,whiteSpace:'nowrap'}}>classified {ev.t}</span></div>
    <div><div className="faint" style={{fontSize:11.5,marginBottom:4}}>Confidence {ev.cls==='human'?'that this was a person':ev.cls==='auto'?'that this was automated':''}</div><Confidence v={ev.conf} c={ev.cls} w={260}/>
     <div className="faint" style={{fontSize:11,marginTop:4,display:'flex',gap:10}}><span>&lt; 0.40 uncertain</span><span>0.40–0.70 leaning</span><span>≥ 0.70 counted in human metrics</span></div></div>
    <div style={{fontSize:12.5}}><b>{ev.who}</b><span className="faint"> · {ev.org}</span><br/><span className="muted">Clicked <b style={{fontWeight:500,color:'var(--text)'}}>{ev.link}</b> in Q1 Ops Leaders Outreach</span></div>
   </div>
   <div>
    <h4 className="sec-t">Reasons</h4>
    <div style={{border:'1px solid var(--line)',borderRadius:8}}>{ev.reasons.map(([w,r],i)=><div key={i} style={{display:'flex',alignItems:'center',gap:12,padding:'8px 10px',borderBottom:i<ev.reasons.length-1?'1px solid var(--line)':0}}><div style={{flex:'none'}}><Weight w={w}/></div><span style={{fontSize:12.5,textWrap:'pretty',flex:1,minWidth:0}}>{r}</span></div>)}</div>
    <div className="faint" style={{fontSize:11.5,marginTop:6}}>Positive weights point to a person; negative weights point to automation. Score is clamped to 0–1.</div>
   </div>
   <div>
    <h4 className="sec-t">Raw request</h4>
    <dl className="kv"><dt>IP address</dt><dd className="mono">{ev.ip}</dd><dt>ASN / network</dt><dd>{ev.asn}</dd><dt>User agent</dt><dd className="mono" style={{fontSize:11.5}}>{ev.ua}</dd><dt>Timestamp (UTC)</dt><dd className="num">{ev.t}</dd><dt>Since delivery</dt><dd className="num">{ev.since}</dd><dt>Link</dt><dd>{ev.link}</dd></dl>
   </div>
   <div>
    <h4 className="sec-t">Classification history</h4>
    <table className="t" style={{border:'1px solid var(--line)',borderRadius:8,borderCollapse:'separate',borderSpacing:0}}><thead><tr><th>Rule set</th><th>Result</th><th className="r">Score</th><th className="r">Run</th></tr></thead>
     <tbody>{ev.history.map(h=><tr key={h[0]}><td>{h[0]}{h[3]==='current'&&<span className="tag" style={{marginLeft:6}}>current</span>}</td><td><ClassBadge c={h[1]}/></td><td className="r">{h[2]!=null?h[2].toFixed(2):'—'}</td><td className="r faint">{h[3]==='current'?'—':h[3]}</td></tr>)}</tbody></table>
    {ev.history.length>1&&ev.history[0][1]!==ev.history[1][1]&&<div className="banner warn" style={{marginTop:8}}><Icon n="history" s={14}/><span>Reclassified under Rules v4. Reports from before 12 Nov counted this as likely human.</span></div>}
   </div>
  </div>
  <div style={{display:'flex',gap:8,padding:12,borderTop:'1px solid var(--line)'}}><button className="btn"><Icon n="copy" s={14}/>Copy JSON</button><button className="btn" style={{marginLeft:'auto'}}>Override classification…</button></div>
 </aside></>;
}

function CampaignReport({openEvent,canViewRecipients}){
 const c=SIG.campaign,b=SIG.businesses.find(x=>x.id===c.b);
 const [linkSort,setLinkSort]=React.useState('raw');
 const links=[...c.links].sort((a,z)=>z[linkSort]-a[linkSort]);
 const failed=c.hard+c.soft;
 return <div className="page">
  <div className="ph">
   <div style={{minWidth:0}}>
    <div className="crumb"><BizDot b={b}/>{b.name}<Icon n="chevR" s={12}/>Campaigns<Icon n="chevR" s={12}/>Report</div>
    <div style={{display:'flex',alignItems:'center',gap:10}}><h1>{c.name}</h1><span className="pill ok"><Icon n="check" s={11} w={2.5}/>{c.status}</span></div>
   </div>
   <div style={{marginLeft:'auto',display:'flex',gap:8}}><button className="btn"><Icon n="download" s={14}/>Export CSV</button><button className="btn"><Icon n="download" s={14}/>Export PDF</button></div>
  </div>
  <div className="card" style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(180px,1fr))'}}>
   {[['Business',<span style={{display:'flex',gap:6,alignItems:'center'}}><BizDot b={b}/>{b.name}</span>],['Sending domain',<span className="mono">{c.domain}</span>],['Sender mailbox',<span className="mono">{c.mailbox}</span>],['Template',c.template],['Sent',c.start],['Last send',c.end]].map(([k,v],i)=><div key={k} style={{padding:'10px 14px',borderRight:'1px solid var(--line)',minWidth:0}}><div className="faint" style={{fontSize:11.5}}>{k}</div><div style={{whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{v}</div></div>)}
  </div>

  <div className="split2">
   <Card title="Delivery" sub="What happened at the receiving server">
    <Funnel steps={[
     {l:'Recipients',v:c.recipients,p:''},
     {l:'Attempted',v:c.attempted,p:`${c.suppressed} suppressed`,tip:<Tip title="Attempted">Recipients minus suppressed contacts at send time.</Tip>},
     {l:'Accepted by server',v:c.accepted,p:pct(c.accepted,c.attempted),tip:<Tip title="Accepted by server" num="250 OK" den="attempted">Accepted ≠ inbox. Spam-folder placement is not visible to us.</Tip>},
     {l:'Failed',v:failed,p:pct(failed,c.attempted),fail:true,parts:[{l:'hard',v:c.hard,c:'var(--crit)'},{l:'soft',v:c.soft,c:'color-mix(in oklab,var(--crit) 45%,transparent)'}]}
    ]}/>
    <div style={{display:'flex',gap:16,marginTop:12,fontSize:12}} className="num"><span><span className="sw" style={{background:'var(--crit)',marginRight:6}}/>Hard <b>{c.hard}</b></span><span><span className="sw" style={{background:'color-mix(in oklab,var(--crit) 45%,transparent)',marginRight:6}}/>Soft <b>{c.soft}</b> (after 72 h of retries)</span></div>
    <div className="banner" style={{marginTop:14}}><Icon n="info" s={14}/><span><b style={{color:'var(--text)'}}>Accepted ≠ inbox.</b> A 250 response means the receiving server took the message. It can still be filtered to spam or quarantined, and inbox placement is not measured.</span></div>
   </Card>

   <Card title="Engagement" sub="Raw signals separated from likely-human activity">
    <div style={{display:'flex',flexDirection:'column',gap:16}}>
     <div>
      <div style={{display:'flex',alignItems:'baseline',gap:8,flexWrap:'wrap'}}><span className="faint" style={{fontSize:12,width:56}}>Clicks</span>
       <span className="num" style={{fontSize:15,color:'var(--text2)'}}>{c.rawClicks} raw</span><Icon n="chevR" s={14} style={{color:'var(--text3)',alignSelf:'center'}}/>
       <span className="num" style={{fontSize:26,fontWeight:600,color:'var(--human)',letterSpacing:'-.02em'}}>{c.human}</span><span style={{color:'var(--human)',fontWeight:500}}>likely human</span>
       <span className="faint num" style={{marginLeft:'auto'}}>{c.uniqHuman} unique people</span></div>
      <div style={{display:'flex',height:28,borderRadius:5,overflow:'hidden',gap:2,marginTop:8}}>
       <div style={{flex:c.human,background:'var(--human)',color:'#fff',display:'flex',alignItems:'center',paddingLeft:8,fontSize:11.5,fontWeight:600}} className="num">{c.human}</div>
       <div style={{flex:c.auto,background:'var(--auto-soft)',color:'var(--auto)',display:'flex',alignItems:'center',paddingLeft:8,fontSize:11.5,fontWeight:500,boxShadow:'inset 0 0 0 1px var(--line)'}} className="num"><span style={{whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{`${c.auto} known automated · ${pct(c.auto,c.rawClicks,0)}`}</span></div>
       <div style={{flex:c.unc,background:'var(--unc)',color:'#fff',display:'flex',alignItems:'center',paddingLeft:8,fontSize:11.5,fontWeight:600}} className="num">{c.unc}</div>
      </div>
      <div className="legend" style={{marginTop:8}}><span><span className="sw" style={{background:'var(--human)'}}/>Likely human {c.human}</span><span><span className="sw" style={{background:'var(--auto)',opacity:.45}}/>Known automated {c.auto}</span><span><span className="sw" style={{background:'var(--unc)'}}/>Uncertain {c.unc}</span></div>
     </div>
     <div style={{borderTop:'1px solid var(--line)',paddingTop:14}}>
      <div style={{display:'flex',alignItems:'baseline',gap:8,flexWrap:'wrap'}}><span className="faint" style={{fontSize:12,width:56}}>Opens</span>
       <span className="num" style={{fontSize:15,color:'var(--text2)'}}>{c.rawOpens} raw</span><span className="tag">indicative</span><Icon n="chevR" s={14} style={{color:'var(--text3)',alignSelf:'center'}}/>
       <span className="num" style={{fontSize:20,fontWeight:600,color:'var(--human)'}}>{c.humanOpens}</span><span style={{color:'var(--human)',fontWeight:500}}>est. human</span><span className="faint num" style={{marginLeft:'auto'}}>{pct(c.humanOpens,c.accepted)} of accepted</span></div>
      <div style={{display:'flex',height:8,borderRadius:3,overflow:'hidden',gap:1,marginTop:8}}><div style={{flex:c.humanOpens,background:'var(--human)'}}/><div style={{flex:c.mppOpens,background:'var(--auto)',opacity:.45}}/><div style={{flex:c.uncOpens,background:'var(--unc)'}}/></div>
      <div className="faint" style={{fontSize:11.5,marginTop:6,textWrap:'pretty'}}><b className="num" style={{color:'var(--text2)'}}>{c.mppOpens}</b> opens came from Apple Mail Privacy Protection, which preloads every image on delivery whether or not the email is read. They are excluded from estimated human opens.</div>
     </div>
     <div style={{display:'grid',gridTemplateColumns:'repeat(3,1fr)',gap:1,background:'var(--line)',border:'1px solid var(--line)',borderRadius:8,overflow:'hidden'}}>
      {[['Replies',c.replies,pct(c.replies,c.accepted)],['Unsubscribes',c.unsubs,pct(c.unsubs,c.accepted,2)],['Complaints',c.complaints,pct(c.complaints,c.accepted,2)]].map(([l,v,p])=><div key={l} style={{background:'var(--panel)',padding:'8px 12px'}}><div className="faint" style={{fontSize:11.5}}>{l}</div><div className="num"><b style={{fontSize:16}}>{v}</b> <span className="faint">{p}</span></div></div>)}
     </div>
    </div>
   </Card>
  </div>

  <Card title="Engagement timeline" sub="Clicks by hours since delivery. Automated scanners fire within minutes; people arrive later." right={<div className="legend"><span><span className="sw" style={{background:'var(--human)'}}/>Likely human</span><span><span className="sw" style={{background:'var(--unc)'}}/>Uncertain</span><span><span className="sw" style={{background:'var(--auto)',opacity:.5}}/>Known automated</span></div>}>
   <TimelineChart data={c.timeline}/>
  </Card>

  <Card title="Link performance" pad={false} right={<Seg value={linkSort} onChange={setLinkSort} options={[['raw','By raw'],['human','By human']]}/>}>
   <div className="scroll-x"><table className="t">
    <thead><tr><th>Link</th><th className="r faint">Raw clicks</th><th className="r">Likely-human clicks</th><th className="r">Unique human clickers</th><th>Automated</th><th className="r">First</th><th className="r">Repeat</th></tr></thead>
    <tbody>{links.map(l=><tr key={l.url}>
     <td><div style={{display:'flex',flexDirection:'column',lineHeight:1.25}}><span style={{fontWeight:500,display:'flex',gap:6,alignItems:'center'}}>{l.label}{l.hp&&<span className="tag">trap · invisible to people</span>}</span><span className="mono faint" style={{fontSize:11}}>{l.url}</span></div></td>
     <td className="r faint">{l.raw}</td><td className="r" style={{color:'var(--human)',fontWeight:600}}>{l.human}</td><td className="r">{l.uniq}</td>
     <td><div style={{display:'flex',alignItems:'center',gap:8}}><div style={{width:80,height:6,background:'var(--sunk)',borderRadius:3,overflow:'hidden'}}><div style={{width:l.auto+'%',height:'100%',background:'var(--auto)',opacity:.6}}/></div><span className="num">{l.auto}%</span></div></td>
     <td className="r">{l.first}</td><td className="r">{l.repeat}</td></tr>)}</tbody>
   </table></div>
  </Card>

  <Card title="Recipient activity" sub="Click a row to inspect how the event was classified" pad={false} right={canViewRecipients&&<span className="tag"><Icon n="shield" s={11}/>Access logged</span>}>
   {canViewRecipients?<>
    <div className="banner" style={{margin:'12px var(--pad)'}}><Icon n="shield" s={14}/><span>Individual-level data. Your role (Campaign analyst, AiVACO) permits viewing. Every view and export is recorded in Audit logs. Personal data is kept for 24 months under AiVACO's retention policy.</span></div>
    <div className="scroll-x"><table className="t">
     <thead><tr><th>Recipient</th><th>Event</th><th>Classification</th><th className="r">Since delivery</th><th>Network</th><th></th></tr></thead>
     <tbody>{SIG.events.map(e=><tr key={e.id} className="click" onClick={()=>openEvent(e)}>
      <td><div style={{lineHeight:1.25}}><div style={{fontWeight:500}}>{e.who}</div><div className="faint" style={{fontSize:11.5}}>{e.org}</div></div></td>
      <td>Click · {e.link}</td><td><ClassBadge c={e.cls} conf={e.conf}/></td><td className="r">{e.since}</td><td className="faint" style={{maxWidth:220,overflow:'hidden',textOverflow:'ellipsis'}}>{e.asn}</td>
      <td className="r"><Icon n="chevR" s={14} style={{color:'var(--text3)'}}/></td></tr>)}</tbody>
    </table></div></>
   :<Empty icon="lock" title="Recipient-level data is restricted" body="Your role can see aggregate results for this campaign but not individual recipients. Ask an AiVACO admin for the Campaign analyst role." action={<button className="btn" style={{marginTop:8}}>Request access</button>}/>}
  </Card>
 </div>;
}

Object.assign(window,{CampaignsList,CampaignReport,EventInspector});
