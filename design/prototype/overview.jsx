function sum(rows,k){return rows.reduce((a,r)=>a+r[k],0);}

function Skeleton(){
 return <div className="page">
  <div className="skel" style={{width:220,height:22}}/>
  <div className="kpis">{Array.from({length:8}).map((_,i)=><div key={i} className="kpi"><div className="skel" style={{width:'60%',height:10}}/><div className="skel" style={{width:'40%',height:22,marginTop:6}}/><div className="skel" style={{width:'50%',height:10,marginTop:6}}/></div>)}</div>
  <div className="split"><div className="card" style={{height:300,padding:16}}><div className="skel" style={{width:160,height:12}}/><div className="skel" style={{height:220,marginTop:16}}/></div><div className="card" style={{height:300,padding:16}}><div className="skel" style={{width:120,height:12}}/>{[0,1,2,3,4].map(i=><div key={i} className="skel" style={{height:14,marginTop:22}}/>)}</div></div>
 </div>;
}

function Overview({biz,go,view}){
 const {businesses,weeks,trend,domains,alerts}=SIG;
 const [sort,setSort]=React.useState(['sent',-1]);
 const [truth,setTruth]=React.useState('share');
 const [line,setLine]=React.useState('both');
 const [metric,setMetric]=React.useState('opens');
 if(view==='loading')return <Skeleton/>;
 const scoped=biz==='all'?businesses:businesses.filter(b=>b.id===biz);
 const cur=biz==='all'?null:scoped[0];
 const head=<div className="ph"><div><div className="crumb">{cur?<><BizDot b={cur}/>{cur.name}</>:'Group'}<Icon n="chevR" s={12}/>Overview</div><h1>{cur?cur.name+' dashboard':'Group overview'}</h1></div>
  <div style={{marginLeft:'auto',display:'flex',gap:8}}><button className="btn"><Icon n="filter" s={14}/>Compare to previous period</button><button className="btn"><Icon n="download" s={14}/>Export</button></div></div>;
 if(view==='empty')return <div className="page">{head}<div className="card"><Empty title="No sends yet" body={`${cur?cur.name:'The group'} has contacts and a verified domain, but no campaign has sent in this date range. Metrics will appear here after the first send is accepted by a receiving server.`} action={<div style={{display:'flex',gap:8,marginTop:8}}><button className="btn primary" onClick={()=>go('campaigns')}>Create a campaign</button><button className="btn">Widen date range</button></div>}/></div></div>;
 if(view==='error')return <div className="page">{head}<div className="card"><Empty icon="alert" title="We couldn't load reporting data" body="The analytics service didn't respond within 10 s. Nothing is wrong with your campaigns; sends and tracking continue. Figures shown elsewhere may be up to 15 minutes old." action={<div style={{display:'flex',gap:8,marginTop:8}}><button className="btn primary">Retry</button><span className="faint mono" style={{alignSelf:'center'}}>req_8c21f0 · 504</span></div>}/></div></div>;

 const T={}; ['contacts','sent','delivered','hard','soft','rawOpens','humanOpens','rawClicks','human','auto','unc','uniq','replies','unsubs','complaints','conv'].forEach(k=>T[k]=sum(scoped,k));
 const rows=[...scoped].sort((a,b)=>{const k=sort[0];const va=k==='hr'?a.uniq/a.delivered:k==='name'?a.name:a[k],vb=k==='hr'?b.uniq/b.delivered:k==='name'?b.name:b[k];return (va>vb?1:-1)*sort[1];});
 const th=(k,l,r=true)=><th className={'sort'+(r?' r':'')} onClick={()=>setSort([k,sort[0]===k?-sort[1]:-1])}>{l}{sort[0]===k&&<span style={{marginLeft:4}}>{sort[1]<0?'↓':'↑'}</span>}</th>;
 const rawS=metric==='opens'?trend.rawOpen:trend.rawClick, humS=metric==='opens'?trend.humanOpen:trend.humanClick;
 const series=[line!=='human'&&{name:metric==='opens'?'Raw open rate':'Raw click rate',data:rawS,color:'var(--auto)',muted:true},line!=='raw'&&{name:metric==='opens'?'Est. human open rate':'Est. genuine click rate',data:humS,color:'var(--human)',area:true}].filter(Boolean);
 const doms=domains.filter(d=>biz==='all'||d.b===biz), al=alerts.filter(a=>biz==='all'||a.b===biz);

 return <div className="page">
  {head}
  <div className="kpis">
   <KPI label="Contacts" value={fmt(T.contacts)} sub={<>+{fmt(Math.round(T.contacts*.031))} this period</>} tip={<Tip title="Contacts">Active, non-deleted contacts in scope. Excludes suppressed.</Tip>}/>
   <KPI label="Sent" value={fmt(T.sent)} sub="Handed to our MTA" tip={<Tip title="Sent" num="messages submitted" den="—">Messages our system attempted to deliver.</Tip>}/>
   <KPI label="Delivered (accepted by server)" value={fmt(T.delivered)} sub={<>{pct(T.delivered,T.sent)} delivery rate · not inbox</>} tip={<Tip title="Delivered (accepted by server)" num="250 OK responses" den="sent">Receiving server accepted the message. It may still be filtered to spam.</Tip>}/>
   <KPI label="Bounces" value={<span>{fmt(T.hard)}<span className="faint" style={{fontSize:14,fontWeight:500}}> hard</span> · {fmt(T.soft)}<span className="faint" style={{fontSize:14,fontWeight:500}}> soft</span></span>} sub={<>{pct(T.hard,T.sent,2)} hard bounce rate</>} tip={<Tip title="Bounces" num="5xx (hard) / 4xx after retries (soft)" den="sent"/>}/>
   <PairKPI label="Opens" human={pct(T.humanOpens,T.delivered)} humanLabel="Est. human open rate" raw={pct(T.rawOpens,T.delivered)} rawLabel="Raw open rate"
    tipH={<Tip title="Est. human open rate" num="opens classed likely human" den="delivered">Excludes Apple Mail Privacy Protection prefetches and image-proxy loads.</Tip>}
    tipR={<Tip title="Raw open rate" num="unique pixel loads" den="delivered">Includes machine opens. Indicative only.</Tip>}/>
   <PairKPI label="Clicks" human={pct(T.uniq,T.delivered)} humanLabel="Est. genuine click rate" raw={pct(T.rawClicks,T.delivered)} rawLabel="Raw click rate"
    tipH={<Tip title="Est. genuine click rate" num="unique likely-human clickers" den="delivered"/>}
    tipR={<Tip title="Raw click rate" num="all tracked clicks" den="delivered">Includes link scanners and security gateways.</Tip>}
    gap={<span className="faint" style={{fontSize:11.5}}><b style={{color:'var(--text)'}} className="num">{pct(T.auto,T.rawClicks,0)}</b> of raw clicks were known automated</span>}/>
   <KPI label="Unique likely-human clickers" value={fmt(T.uniq)} sub={<>of {fmt(T.rawClicks)} raw clicks</>} tip={<Tip title="Unique likely-human clickers">Distinct contacts with ≥1 click classed likely human at confidence ≥ 0.70.</Tip>}/>
   <KPI label="Reply rate" value={pct(T.replies,T.delivered)} sub={<>{fmt(T.replies)} replies · auto-replies excluded</>} tip={<Tip title="Reply rate" num="human replies" den="delivered"/>}/>
   <KPI label="Unsubscribe rate" value={pct(T.unsubs,T.delivered,2)} sub={<>{fmt(T.unsubs)} unsubscribes</>} tip={<Tip title="Unsubscribe rate" num="unsubscribes (link + list-unsubscribe)" den="delivered"/>}/>
   <KPI label="Complaint rate" value={<span style={{color:T.complaints/T.delivered>0.001?'var(--unc)':undefined}}>{pct(T.complaints,T.delivered,3)}</span>} sub="Target 0.1% · limit 0.3%" tip={<Tip title="Complaint rate" num="feedback-loop complaints" den="delivered">Only from providers that send FBL reports; Gmail is estimated via Postmaster.</Tip>}/>
   <KPI label="Conversion rate" value={pct(T.conv,T.delivered,2)} sub={<>{fmt(T.conv)} conversions (CRM)</>} tip={<Tip title="Conversion rate" num="CRM opportunities attributed" den="delivered"/>}/>
  </div>

  <div className="split">
   <Card title="Campaign performance over time" sub="Weekly, sends in period" right={<><Seg value={metric} onChange={setMetric} options={[['opens','Opens'],['clicks','Clicks']]}/><Seg value={line} onChange={setLine} options={[['human','Human'],['raw','Raw'],['both','Both']]}/></>}>
    <LineChart labels={weeks} series={series} max={metric==='opens'?70:20}/>
    <div className="legend" style={{marginTop:8}}><span><span className="sw" style={{background:'var(--human)'}}/>Estimated human</span><span><span style={{width:14,borderTop:'2px dashed var(--auto)'}}/>Raw (indicative)</span></div>
   </Card>
   <Card title="Engagement truth" sub="Raw clicks by classification" right={<Seg value={truth} onChange={setTruth} options={[['share','Share'],['abs','Volume']]}/>}>
    <TruthBars rows={scoped} mode={truth}/>
    <div className="legend" style={{marginTop:14,paddingTop:12,borderTop:'1px solid var(--line)'}}><span><span className="sw" style={{background:'var(--human)'}}/>Likely human</span><span><span className="sw" style={{background:'var(--auto)',opacity:.45}}/>Known automated</span><span><span className="sw" style={{background:'var(--unc)'}}/>Uncertain</span></div>
   </Card>
  </div>

  {biz==='all'&&<Card title="Business comparison" sub="Click a row to open that business" pad={false} right={<span className="faint" style={{fontSize:11.5}}>Rates use delivered as denominator</span>}>
   <div className="scroll-x"><table className="t">
    <thead><tr>{th('name','Business',false)}{th('contacts','Contacts')}{th('sent','Sent')}<th className="r">Delivery</th><th className="r">Est. human open</th><th className="r faint">Raw open</th>{th('hr','Est. genuine click')}<th className="r faint">Raw click</th><th className="r">Reply</th><th className="r">Complaint</th><th>Sent · 12 wks</th></tr></thead>
    <tbody>{rows.map(b=><tr key={b.id} className="click">
     <td><span style={{display:'flex',alignItems:'center',gap:8}}><BizDot b={b}/><b style={{fontWeight:500}}>{b.name}</b></span></td>
     <td className="r">{fmt(b.contacts)}</td><td className="r">{fmt(b.sent)}</td><td className="r">{pct(b.delivered,b.sent)}</td>
     <td className="r" style={{color:'var(--human)',fontWeight:600}}>{pct(b.humanOpens,b.delivered)}</td><td className="r faint">{pct(b.rawOpens,b.delivered)}</td>
     <td className="r" style={{color:'var(--human)',fontWeight:600}}>{pct(b.uniq,b.delivered)}</td><td className="r faint">{pct(b.rawClicks,b.delivered)}</td>
     <td className="r">{pct(b.replies,b.delivered)}</td>
     <td className="r" style={{color:b.complaints/b.delivered>0.001?'var(--unc)':undefined}}>{pct(b.complaints,b.delivered,2)}</td>
     <td><Spark data={b.spark} color={b.color}/></td>
    </tr>)}</tbody>
   </table></div>
  </Card>}

  <div className="split">
   <Card title="Sending-domain health" pad={false} right={<button className="btn ghost" onClick={()=>go('domains')}>All domains<Icon n="chevR" s={14}/></button>}>
    <div className="scroll-x"><table className="t">
     <thead><tr><th>Domain</th><th>SPF</th><th>DKIM</th><th>DMARC</th><th>Tracking</th><th>Reputation</th><th className="r">Bounce</th><th className="r">Complaint</th></tr></thead>
     <tbody>{doms.map(d=>{const b=businesses.find(x=>x.id===d.b);const P=({s})=><span className={'pill '+(s==='pass'?'ok':s)}>{s==='pass'?<Icon n="check" s={11} w={2.5}/>:<Icon n={s==='fail'?'x':'alert'} s={11} w={2.2}/>}{s==='pass'?'Pass':s==='fail'?'Fail':'Check'}</span>;
      return <tr key={d.d}><td><span style={{display:'flex',alignItems:'center',gap:8}}><BizDot b={b} s={6}/><span className="mono">{d.d}</span></span></td><td><P s={d.spf}/></td><td><P s={d.dkim}/></td><td><P s={d.dmarc}/></td><td><P s={d.track}/></td>
       <td><span style={{color:d.rep==='Low'?'var(--crit)':d.rep==='Medium'?'var(--unc)':d.rep==='High'?'var(--human)':'var(--text3)'}}>{d.rep==='—'?'Not enough volume':d.rep}</span></td>
       <td className="r">{d.bounce.toFixed(1)}%</td><td className="r" style={{color:d.compl>=0.1?'var(--unc)':undefined}}>{d.compl.toFixed(2)}%</td></tr>;})}</tbody>
    </table></div>
   </Card>
   <Card title="Active deliverability warnings" pad={false} right={<span className="faint num">{al.length}</span>}>
    {al.length?al.map((a,i)=><div key={i} className="alert"><div className={'sev '+a.sev}><Icon n={a.sev==='critical'?'octa':a.sev==='warning'?'alert':'info'} s={13}/></div>
     <div style={{minWidth:0}}><div style={{display:'flex',gap:8,alignItems:'baseline'}}><b style={{fontWeight:600}}>{a.title}</b><span className="faint" style={{marginLeft:'auto',fontSize:11.5,whiteSpace:'nowrap'}}>{a.when}</span></div>
      <div className="mono faint" style={{fontSize:11.5,margin:'2px 0 4px'}}>{a.target}</div><div className="muted" style={{fontSize:12,textWrap:'pretty'}}>{a.action}</div></div></div>)
     :<Empty icon="check" title="No active warnings" body="All sending domains and mailboxes are inside their thresholds."/>}
   </Card>
  </div>
 </div>;
}

Object.assign(window,{Overview,Skeleton});
