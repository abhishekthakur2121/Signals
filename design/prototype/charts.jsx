function useWidth(){
 const ref=React.useRef(null);const [w,setW]=React.useState(600);
 React.useEffect(()=>{const ro=new ResizeObserver(e=>setW(e[0].contentRect.width));if(ref.current)ro.observe(ref.current);return()=>ro.disconnect();},[]);
 return [ref,w];
}

function LineChart({labels,series,h=220,unit='%',max}){
 const [ref,W]=useWidth();const [hov,setHov]=React.useState(null);
 const L=36,R=12,T=12,B=26,w=Math.max(W,200),iw=w-L-R,ih=h-T-B;
 const mx=max??Math.ceil(Math.max(...series.flatMap(s=>s.data))/10)*10;
 const x=i=>L+i/(labels.length-1)*iw,y=v=>T+ih-v/mx*ih;
 const ticks=[0,mx/4,mx/2,mx*3/4,mx];
 return <div ref={ref} style={{position:'relative'}}>
  <svg width={w} height={h} style={{display:'block'}} onMouseLeave={()=>setHov(null)} onMouseMove={e=>{const r=e.currentTarget.getBoundingClientRect();const i=Math.round((e.clientX-r.left-L)/iw*(labels.length-1));setHov(Math.max(0,Math.min(labels.length-1,i)));}}>
   {ticks.map(t=><g key={t}><line x1={L} x2={w-R} y1={y(t)} y2={y(t)} stroke="var(--line)"/><text x={L-8} y={y(t)+4} textAnchor="end" fontSize="10.5" fill="var(--text3)" className="num">{Math.round(t)}{unit}</text></g>)}
   {labels.map((l,i)=>(i%2===0||labels.length<8)&&<text key={l} x={x(i)} y={h-8} textAnchor="middle" fontSize="10.5" fill="var(--text3)">{l}</text>)}
   {series.map(s=><g key={s.name}>
    {s.area&&<path d={`M${x(0)},${y(0)} `+s.data.map((v,i)=>`L${x(i)},${y(v)}`).join(' ')+` L${x(s.data.length-1)},${y(0)}Z`} fill={s.color} opacity=".08"/>}
    <polyline points={s.data.map((v,i)=>x(i)+','+y(v)).join(' ')} fill="none" stroke={s.color} strokeWidth={s.muted?1.5:2.25} strokeDasharray={s.muted?'4 4':''} opacity={s.muted?.8:1} strokeLinejoin="round"/>
   </g>)}
   {hov!=null&&<g><line x1={x(hov)} x2={x(hov)} y1={T} y2={T+ih} stroke="var(--line2)"/>{series.map(s=><circle key={s.name} cx={x(hov)} cy={y(s.data[hov])} r="3.5" fill="var(--panel)" stroke={s.color} strokeWidth="2"/>)}</g>}
  </svg>
  {hov!=null&&<div style={{position:'absolute',top:4,left:Math.min(x(hov)+12,w-170),background:'var(--panel)',border:'1px solid var(--line2)',borderRadius:8,padding:'8px 10px',boxShadow:'var(--shadow)',fontSize:11.5,pointerEvents:'none',minWidth:150}}>
   <div className="faint" style={{marginBottom:4}}>Week of {labels[hov]}</div>
   {series.map(s=><div key={s.name} style={{display:'flex',alignItems:'center',gap:6}}><span className="sw" style={{background:s.color,opacity:s.muted?.6:1}}/>{s.name}<b className="num" style={{marginLeft:'auto',paddingLeft:10}}>{s.data[hov]}{unit}</b></div>)}
  </div>}
 </div>;
}

// Horizontal 100% stacked bars of click classification
function TruthBars({rows,mode}){
 const max=Math.max(...rows.map(r=>r.human+r.auto+r.unc));
 return <div style={{display:'flex',flexDirection:'column',gap:10}}>
  {rows.map(r=>{const tot=r.human+r.auto+r.unc;const base=mode==='share'?tot:max;
   return <div key={r.id} style={{display:'grid',gridTemplateColumns:'112px 1fr 64px',alignItems:'center',gap:10}}>
    <div style={{display:'flex',alignItems:'center',gap:8,minWidth:0}}><BizDot b={r}/><span style={{overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{r.name}</span></div>
    <div style={{display:'flex',height:14,borderRadius:3,overflow:'hidden',width:(tot/base*100)+'%',gap:1}} title={`${r.name}: ${r.human} human · ${r.auto} automated · ${r.unc} uncertain`}>
     <div style={{flex:r.human,background:'var(--human)'}}/><div style={{flex:r.auto,background:'var(--auto)',opacity:.45}}/><div style={{flex:r.unc,background:'var(--unc)'}}/>
    </div>
    <div className="num" style={{textAlign:'right'}}><b style={{color:'var(--human)'}}>{pct(r.human,tot,0)}</b><span className="faint"> human</span></div>
   </div>;})}
 </div>;
}

function Funnel({steps}){
 const max=steps[0].v;
 return <div style={{display:'flex',flexDirection:'column',gap:6}}>
  {steps.map((s,i)=><div key={s.l} style={{display:'grid',gridTemplateColumns:'minmax(110px,150px) minmax(40px,1fr) auto',alignItems:'center',gap:12}}>
   <div style={{display:'flex',alignItems:'center',gap:6,fontSize:12.5,color:s.fail?'var(--crit)':'var(--text)'}}>{s.l}{s.tip}</div>
   <div style={{height:24,background:'var(--sunk)',borderRadius:4,position:'relative',overflow:'hidden'}}>
    {s.parts?<div style={{display:'flex',height:'100%',width:(s.v/max*100)+'%',minWidth:6,gap:1}}>{s.parts.map(p=><div key={p.l} style={{flex:p.v,background:p.c}}/>)}</div>
    :<div style={{height:'100%',width:(s.v/max*100)+'%',background:s.fail?'var(--crit)':i===2?'var(--accent)':'var(--text2)',opacity:s.fail?.85:i===2?1:.35-(i*.04)+.2}}/>}
   </div>
   <div className="num" style={{textAlign:'right',whiteSpace:'nowrap'}}><b>{fmt(s.v)}</b> <span className="faint">{s.p}</span></div>
  </div>)}
 </div>;
}

// Stacked columns by hours-since-send: automated / uncertain / human
function TimelineChart({data,h=220}){
 const [ref,W]=useWidth();const [hov,setHov]=React.useState(null);
 const L=34,R=8,T=10,B=34,w=Math.max(W,240),iw=w-L-R,ih=h-T-B;
 const mx=Math.ceil(Math.max(...data.map(d=>d.a+d.u+d.h2))/20)*20;
 const bw=iw/data.length;const y=v=>v/mx*ih;
 return <div ref={ref} style={{position:'relative'}}>
  <svg width={w} height={h} style={{display:'block'}} onMouseLeave={()=>setHov(null)}>
   {[0,.25,.5,.75,1].map(t=><g key={t}><line x1={L} x2={w-R} y1={T+ih-t*ih} y2={T+ih-t*ih} stroke="var(--line)"/><text x={L-6} y={T+ih-t*ih+4} textAnchor="end" fontSize="10.5" fill="var(--text3)" className="num">{Math.round(mx*t)}</text></g>)}
   <rect x={L} y={T} width={bw*3} height={ih} fill="var(--auto)" opacity=".06"/>
   <text x={L+6} y={T+12} fontSize="10.5" fill="var(--text2)">Security-scanner window</text>
   {data.map((d,i)=>{const x0=L+i*bw+bw*.18,bww=bw*.64;let yy=T+ih;
    const segs=[['h2','var(--human)',1],['u','var(--unc)',1],['a','var(--auto)',.5]];
    return <g key={d.h} onMouseEnter={()=>setHov(i)}>
     <rect x={L+i*bw} y={T} width={bw} height={ih} fill={hov===i?'var(--hover)':'transparent'}/>
     {segs.map(([k,c,o])=>{const hh=y(d[k]);yy-=hh;return <rect key={k} x={x0} y={yy} width={bww} height={Math.max(hh-1,0)} fill={c} opacity={o} rx="1.5"/>;})}
     <text x={L+i*bw+bw/2} y={h-18} textAnchor="middle" fontSize="10.5" fill="var(--text3)" className="num">{d.h}h</text>
    </g>;})}
   <text x={L+iw/2} y={h-2} textAnchor="middle" fontSize="10.5" fill="var(--text3)">Hours since delivery (uneven buckets)</text>
  </svg>
  {hov!=null&&<div style={{position:'absolute',top:6,left:Math.min(L+hov*bw+bw,w-170),background:'var(--panel)',border:'1px solid var(--line2)',borderRadius:8,padding:'8px 10px',boxShadow:'var(--shadow)',fontSize:11.5,pointerEvents:'none',minWidth:150}}>
   <div className="faint" style={{marginBottom:4}}>{data[hov].h}h after delivery</div>
   {[['Likely human','h2','var(--human)'],['Uncertain','u','var(--unc)'],['Known automated','a','var(--auto)']].map(([l,k,c])=><div key={k} style={{display:'flex',gap:6,alignItems:'center'}}><span className="sw" style={{background:c}}/>{l}<b className="num" style={{marginLeft:'auto',paddingLeft:10}}>{data[hov][k]}</b></div>)}
  </div>}
 </div>;
}

Object.assign(window,{useWidth,LineChart,TruthBars,Funnel,TimelineChart});
