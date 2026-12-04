window.SIG = (() => {
const businesses = [
 {id:'gempro',name:'Gempro',color:'#3B6FD8',contacts:18420,sent:9640,delivered:9402,hard:61,soft:177,rawOpens:5110,humanOpens:2290,rawClicks:1388,human:296,auto:902,unc:190,uniq:241,replies:188,unsubs:41,complaints:3,conv:52,spark:[22,25,24,27,26,29,28,31,30,33,32,34]},
 {id:'aivaco',name:'AiVACO',color:'#7B5BD6',contacts:12960,sent:7420,delivered:7188,hard:84,soft:148,rawOpens:4380,humanOpens:1720,rawClicks:1624,human:241,auto:1146,unc:237,uniq:197,replies:121,unsubs:39,complaints:4,conv:31,spark:[18,17,19,21,20,19,22,21,23,22,24,25]},
 {id:'escapaholics',name:'Escapaholics',color:'#E0703C',contacts:26310,sent:14200,delivered:13910,hard:96,soft:194,rawOpens:8120,humanOpens:4410,rawClicks:1912,human:688,auto:944,unc:280,uniq:571,replies:96,unsubs:118,complaints:9,conv:144,spark:[31,30,33,35,34,37,36,38,40,39,41,43]},
 {id:'triark',name:'Triark',color:'#C2477E',contacts:6180,sent:3120,delivered:2988,hard:71,soft:61,rawOpens:1660,humanOpens:640,rawClicks:702,human:84,auto:521,unc:97,uniq:70,replies:43,unsubs:22,complaints:5,conv:9,spark:[14,15,13,12,13,12,11,12,11,10,11,10]},
 {id:'pqp',name:'PQP Group',color:'#5E8A3A',contacts:9050,sent:4880,delivered:4790,hard:29,soft:61,rawOpens:2690,humanOpens:1310,rawClicks:806,human:221,auto:463,unc:122,uniq:186,replies:77,unsubs:19,complaints:1,conv:27,spark:[20,21,22,21,23,24,23,25,26,25,27,27]},
 {id:'nxt',name:'NXT',color:'#4A5568',contacts:4210,sent:2140,delivered:2106,hard:12,soft:22,rawOpens:1230,humanOpens:590,rawClicks:418,human:102,auto:244,unc:72,uniq:88,replies:38,unsubs:8,complaints:0,conv:14,spark:[9,10,12,11,13,14,13,15,16,17,16,18]}
];
const weeks = ['6 Oct','13 Oct','20 Oct','27 Oct','3 Nov','10 Nov','17 Nov','24 Nov','1 Dec'];
const trend = {
 rawOpen:[54.1,55.8,57.2,56.4,58.9,57.7,59.3,58.2,60.1],
 humanOpen:[27.2,26.8,27.9,26.1,27.4,26.9,28.3,27.6,28.8],
 rawClick:[13.9,14.6,15.2,14.1,16.3,15.8,16.9,15.4,17.2],
 humanClick:[3.1,3.0,3.4,2.9,3.3,3.2,3.6,3.1,3.5]
};
const domains = [
 {d:'mail.gempro.co.uk',b:'gempro',spf:'pass',dkim:'pass',dmarc:'pass',track:'pass',rep:'High',bounce:2.5,compl:0.03},
 {d:'go.gempro.co.uk',b:'gempro',spf:'pass',dkim:'pass',dmarc:'warn',track:'pass',rep:'Medium',bounce:1.9,compl:0.02},
 {d:'outreach.aivaco.com',b:'aivaco',spf:'pass',dkim:'pass',dmarc:'pass',track:'pass',rep:'Medium',bounce:3.1,compl:0.06},
 {d:'hello.escapaholics.com',b:'escapaholics',spf:'pass',dkim:'pass',dmarc:'pass',track:'pass',rep:'High',bounce:2.0,compl:0.07},
 {d:'mail.triark.io',b:'triark',spf:'pass',dkim:'fail',dmarc:'warn',track:'pass',rep:'Low',bounce:4.4,compl:0.17},
 {d:'news.pqpgroup.com',b:'pqp',spf:'pass',dkim:'pass',dmarc:'pass',track:'warn',rep:'High',bounce:1.8,compl:0.02},
 {d:'team.nxt.ai',b:'nxt',spf:'pass',dkim:'pass',dmarc:'pass',track:'pass',rep:'—',bounce:1.6,compl:0.00}
];
const alerts = [
 {sev:'critical',title:'DKIM signature failing',target:'mail.triark.io',b:'triark',when:'38 min ago',action:'Re-publish the selector s2 TXT record. Sending is paused for this domain until it validates.'},
 {sev:'warning',title:'Complaint rate above target',target:'mail.triark.io · 0.17%',b:'triark',when:'3 h ago',action:'Review the last two Triark sends. Target 0.1%, hard limit 0.3%.'},
 {sev:'warning',title:'Volume ahead of warm-up ramp',target:'sam@outreach.aivaco.com',b:'aivaco',when:'Today, 09:12',action:'Day 9 of ramp allows 60/day; 84 queued. Excess will roll to tomorrow.'},
 {sev:'info',title:'DMARC policy is p=none',target:'go.gempro.co.uk',b:'gempro',when:'2 days ago',action:'Move to p=quarantine once aggregate reports are clean for 14 days.'}
];
const campaign = {
 name:'Q1 Ops Leaders Outreach',b:'aivaco',domain:'outreach.aivaco.com',mailbox:'sam.patel@outreach.aivaco.com',status:'Completed',start:'Mon 17 Nov 2025, 09:00',end:'Fri 21 Nov 2025, 17:30',template:'Ops leaders · v3 (multipart)',
 recipients:1240,suppressed:4,attempted:1236,accepted:1198,hard:22,soft:16,
 rawOpens:742,humanOpens:318,mppOpens:301,uncOpens:123,
 rawClicks:412,human:63,auto:291,unc:58,uniqHuman:49,replies:19,unsubs:7,complaints:1,
 links:[
  {url:'aivaco.com/ops-benchmark-2026',label:'Benchmark report',raw:168,human:31,uniq:26,auto:66,first:21,repeat:10},
  {url:'aivaco.com/book-a-call',label:'Book a 20-min call',raw:94,human:17,uniq:14,auto:71,first:14,repeat:3},
  {url:'aivaco.com/case-studies/logistics',label:'Logistics case study',raw:81,human:11,uniq:9,auto:79,first:9,repeat:2},
  {url:'linkedin.com/company/aivaco',label:'LinkedIn (footer)',raw:42,human:4,uniq:4,auto:86,first:4,repeat:0},
  {url:'aivaco.com/preferences',label:'Manage preferences',raw:19,human:0,uniq:0,auto:95,first:0,repeat:0},
  {url:'aivaco.com/_hp/7f3a',label:'Honeypot (hidden)',raw:8,human:0,uniq:0,auto:100,first:0,repeat:0,hp:true}
 ],
 // hours since send, per bucket
 timeline:[
  {h:'0',a:118,h2:2,u:9},{h:'1',a:71,h2:3,u:7},{h:'2',a:34,h2:4,u:6},{h:'3',a:17,h2:5,u:5},{h:'4',a:9,h2:6,u:4},{h:'6',a:8,h2:7,u:4},{h:'8',a:6,h2:6,u:3},{h:'12',a:5,h2:5,u:3},{h:'18',a:4,h2:4,u:3},{h:'24',a:6,h2:8,u:4},{h:'36',a:5,h2:6,u:3},{h:'48',a:4,h2:4,u:3},{h:'72',a:4,h2:3,u:4}
 ]
};
const events = [
 {id:'ev_9f21',who:'d.okafor@northway-logistics.co.uk',org:'Northway Logistics',type:'click',link:'Benchmark report',cls:'human',conf:0.82,t:'18 Nov, 08:41:07',since:'23 h 41 m',ip:'86.142.31.207',asn:'AS2856 · British Telecommunications',ua:'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Version/17.5 Safari/605.1.15',
  reasons:[['+0.40','Residential / business ISP IP (BT)'],['+0.25','First click 23 h after delivery'],['+0.15','Single link, then a second link 2 m 10 s later'],['+0.10','Desktop Safari, consistent with prior opens'],['0.00','Honeypot link not clicked'],['−0.08','Opened through Apple Mail Privacy Protection']],
  history:[['Rules v4','human',0.82,'current'],['Rules v3','human',0.74,'12 Nov'],['Rules v2','uncertain',0.55,'28 Oct']]},
 {id:'ev_9e07',who:'procurement@meridianfreight.com',org:'Meridian Freight',type:'click',link:'4 links',cls:'auto',conf:0.96,t:'17 Nov, 09:00:41',since:'0 h 0 m 38 s',ip:'40.107.22.81',asn:'AS8075 · Microsoft Corporation',ua:'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0',
  reasons:[['−0.60','Multi-link burst: 4 links in 1.2 s'],['−0.45','Datacenter IP (Microsoft Defender for Office 365)'],['−0.30','Clicked 38 s after delivery'],['−0.40','Honeypot link clicked'],['+0.05','Corporate domain recipient']],
  history:[['Rules v4','auto',0.96,'current'],['Rules v3','auto',0.91,'12 Nov'],['Rules v2','auto',0.88,'28 Oct']]},
 {id:'ev_9d55',who:'r.hughes@castellan-group.com',org:'Castellan Group',type:'click',link:'Book a 20-min call',cls:'unc',conf:0.51,t:'17 Nov, 11:16:52',since:'2 h 16 m',ip:'212.58.244.20',asn:'AS9105 · TalkTalk',ua:'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4) AppleWebKit/605.1.15 Mobile/15E148',
  reasons:[['+0.30','Residential ISP IP'],['+0.10','Mobile Safari user agent'],['−0.25','Same /24 range seen in 3 scanner events this week'],['−0.10','No open recorded before click'],['0.00','Honeypot link not clicked']],
  history:[['Rules v4','unc',0.51,'current'],['Rules v3','human',0.63,'12 Nov'],['Rules v2','human',0.66,'28 Oct']]},
 {id:'ev_9c12',who:'ops@hartwell-dc.co.uk',org:'Hartwell DC',type:'click',link:'Benchmark report',cls:'human',conf:0.77,t:'19 Nov, 14:03:29',since:'2 d 5 h',ip:'81.2.69.160',asn:'AS20712 · Andrews & Arnold',ua:'Mozilla/5.0 (Windows NT 10.0) Edg/131.0',
  reasons:[['+0.35','Business ISP IP'],['+0.25','Click 2 days after delivery'],['+0.12','Reply received 40 min later'],['0.00','Honeypot link not clicked']],
  history:[['Rules v4','human',0.77,'current'],['Rules v3','human',0.71,'12 Nov']]},
 {id:'ev_9b88',who:'info@brookfield-stores.com',org:'Brookfield Stores',type:'click',link:'Manage preferences',cls:'auto',conf:0.89,t:'17 Nov, 09:01:12',since:'0 h 1 m 9 s',ip:'35.190.12.4',asn:'AS15169 · Google LLC',ua:'Mozilla/5.0 (compatible; GoogleImageProxy)',
  reasons:[['−0.50','Known proxy user agent'],['−0.35','Datacenter IP (Google)'],['−0.20','Clicked 69 s after delivery']],
  history:[['Rules v4','auto',0.89,'current'],['Rules v3','auto',0.86,'12 Nov']]},
 {id:'ev_9a40',who:'k.mensah@lattice-ops.com',org:'Lattice Ops',type:'click',link:'Logistics case study',cls:'unknown',conf:null,t:'20 Nov, 22:47:15',since:'3 d 13 h',ip:'—',asn:'Tracking domain redirect logged, no request metadata',ua:'—',
  reasons:[['n/a','Request metadata missing (CDN log gap 22:40–23:05)']],
  history:[['Rules v4','unknown',null,'current']]}
];
return {businesses,weeks,trend,domains,alerts,campaign,events};
})();
