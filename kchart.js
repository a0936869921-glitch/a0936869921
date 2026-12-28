// CK誌台股天書 K線三區塊圖表＋技術指標設定（由 index.html 載入）
/* ===== K線三區塊圖表＋週期切換＋技術指標設定（仿券商 app 圖一/圖二） ===== */
const K_PERIODS = [["d","日"],["w","週"],["m","月"],["1","1分"],["5","5分"],["15","15分"],["30","30分"],["60","60分"]];
const IND_CATALOG = {
  kline:{name:"K線",params:[],labels:[]},
  ma:{name:"均價",params:[5,20,60],labels:["均價1","均價2","均價3"]},
  boll:{name:"布林通道",params:[20,2],labels:["週期","倍數"]},
  volume:{name:"成交量",params:[5,20,60],labels:["均量1","均量2","均量3"]},
  macd:{name:"MACD",params:[12,26,9],labels:["快線","慢線","訊號"]},
  kd:{name:"KD",params:[9,3,3],labels:["週期","K平滑","D平滑"],flag:"顯示RSV線"},
  kdj:{name:"KDJ",params:[9,3,3],labels:["週期","K平滑","D平滑"],flag:"顯示J線"},
  dmi:{name:"DMI",params:[14,6],labels:["週期","ADX平滑"]},
  rsi:{name:"RSI",params:[6,12],labels:["RSI1","RSI2"]},
  obv:{name:"OBV",params:[10],labels:["均線"]},
  cci:{name:"CCI",params:[24],labels:["週期"]},
  mtm:{name:"MTM",params:[10,25],labels:["週期","均線"]},
  bias:{name:"均線乖離",params:[5,20,60],labels:["乖離1","乖離2","乖離3"]},
};
/* 線圖一/二/三可新增內容一致：全部指標任一線圖都能加 */
const ALL_IDS = Object.keys(IND_CATALOG);
function indDefaultSettings(){
  const mk=onIds=>ALL_IDS.map(id=>({id,on:onIds.includes(id),params:[...IND_CATALOG[id].params],flag:id==="kdj"}));
  return {panels:[
    {enabled:true,items:mk(["kline","ma","boll"])},
    {enabled:true,items:mk(["volume"])},
    {enabled:true,items:mk(["dmi"])},
  ]};
}
/* 量級分組：不同組在同一線圖用各自量尺（雙軸），不共用錯誤軸 */
const IND_GROUP={kline:"price",ma:"price",boll:"price",volume:"volume",macd:"macd",
  kd:"pct",kdj:"pct",rsi:"pct",dmi:"pct",obv:"obv",cci:"cci",mtm:"mtm",bias:"bias"};
const IND_KEY="ck-indicator-settings-v1";
let indSettings;
try{indSettings=JSON.parse(localStorage.getItem(IND_KEY)||"null");}catch(e){indSettings=null;}
(function mergeIndSettings(){
  const def=indDefaultSettings();
  if(!indSettings||!Array.isArray(indSettings.panels)){indSettings=def;return;}
  indSettings.panels=def.panels.map((dp,pi)=>{
    const sp=indSettings.panels[pi]||{};
    const saved=Array.isArray(sp.items)?sp.items:[];
    const items=[];
    for(const s of saved){const d=dp.items.find(x=>x.id===s.id);if(d&&!items.some(x=>x.id===s.id))
      items.push({id:s.id,on:!!s.on,params:Array.isArray(s.params)&&s.params.length===d.params.length?s.params.map(Number):[...d.params],flag:!!s.flag});}
    for(const d of dp.items)if(!items.some(x=>x.id===d.id))items.push(d);
    return {enabled:pi===0?true:sp.enabled!==false,items};
  });
  /* 遷移去重：同一指標同時出現在兩格（如線圖二成交量+DMI、線圖三又DMI）
     保留在最後一格、前面格關閉，避免重複畫線與數值列重複；不動其他自訂組合 */
  let migrated=false;
  for(const id of ALL_IDS){
    const onPanels=indSettings.panels.map((p,pi)=>p.items.some(i=>i.id===id&&i.on)?pi:-1).filter(pi=>pi>=0);
    if(onPanels.length>1){
      const keep=Math.max(...onPanels);
      indSettings.panels.forEach((p,pi)=>{if(pi!==keep)p.items.forEach(i=>{if(i.id===id&&i.on){i.on=false;migrated=true;}});});
    }
  }
  if(migrated){try{localStorage.setItem(IND_KEY,JSON.stringify(indSettings));}catch(e){}}
})();
function saveIndSettings(){try{localStorage.setItem(IND_KEY,JSON.stringify(indSettings));}catch(e){}}
/* 入口覆蓋（2026-12-17 使用者決定）：只有 OBV 名單入口第三格強制 OBV；
   布林／DMI／其他入口全部照齒輪設定。覆蓋不寫回齒輪存檔，
   OBV 參數取齒輪中 OBV 的設定值（任一格），標籤隨參數顯示。 */
let kChartEntryMode=null;
function setKChartEntryMode(mode){kChartEntryMode=mode==="obv"?"obv":null;}
function effectiveIndSettings(){
  if(kChartEntryMode!=="obv")return indSettings;
  const eff=JSON.parse(JSON.stringify(indSettings));
  const obvItems=eff.panels.map(p=>p.items.find(i=>i.id==="obv")).filter(Boolean);
  const src=obvItems.find(i=>i.on)||eff.panels[2].items.find(i=>i.id==="obv")||obvItems[0];
  eff.panels.forEach((panel,pi)=>{
    panel.items.forEach(item=>{
      if(pi===2)item.on=item.id==="obv";
      else if(item.id==="obv")item.on=false;
    });
  });
  eff.panels[2].enabled=true;
  const target=eff.panels[2].items.find(i=>i.id==="obv");
  if(target&&src){target.params=[...src.params];target.flag=!!src.flag;}
  return eff;
}
let kPeriod="d",kCache={},kMeta=null,kCandles=[],kEnd=null,kCross=null,kLoading=false,kError="",kPointer=null,kFetchedAt=0;
let kView=60; /* 顯示根數預設 60；長按圖表上下滑移縮放 20–200 根（使用者 2026-12-17） */
const K_VIEW_MIN=20,K_VIEW_MAX=200;
let kUpdating=false,kUpdateStatus="";
const K_PAD_L=6,K_PAD_R=56;
function kVisibleRange(){
  const n=kCandles.length;if(!n)return{start:0,end:0};
  const end=kEnd===null?n:Math.max(1,Math.min(n,kEnd));
  const start=Math.max(0,end-kView);
  return{start,end};
}
async function loadKline(code,period,force){
  const key=code+":"+period;
  if(!force&&kCache[key]){applyKline(kCache[key]);return;}
  kLoading=true;kError="";
  try{
    const r=await fetchWithTimeout("/api/kline?code="+encodeURIComponent(code)+"&period="+encodeURIComponent(period)+(force?"&fresh=1":""),20000);
    const d=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(d.error||"HTTP "+r.status);
    kCache[key]=d;kFetchedAt=Date.now();if(period==="d"&&typeof stockLocalCache!=="undefined")stockLocalCache.set(code,{kline:d});
    if(lookupCode===code&&kPeriod===period)applyKline(d);
    return true;
  }catch(e){
    /* 更新失敗保留舊K線，只在更新狀態列提示；無舊資料才顯示載入失敗 */
    if(lookupCode===code&&kPeriod===period&&!kCandles.length){kError=e.message;kMeta=null;}
    return false;
  }finally{
    kLoading=false;
    if(lookupCode===code&&kPeriod===period)renderStockInfo();
  }
}
async function refreshStockLatest(){
  if(kUpdating||!lookupCode)return;
  kUpdating=true;kUpdateStatus="更新最新資訊中…";renderStockInfo();
  const code=lookupCode;
  const [quoteOk,klineOk]=await Promise.all([
    (typeof loadLookup==="function"?loadLookup(code,true):Promise.resolve(false)).catch(()=>false),
    loadKline(code,kPeriod,true).catch(()=>false)]);
  kUpdating=false;
  if(lookupCode!==code)return;
  const t=new Date().toLocaleTimeString("zh-TW",{hour12:false});
  if(quoteOk||klineOk){
    kEnd=null;kCross=null; /* 跳回最新一根 */
    kUpdateStatus=`已更新 ${t}${quoteOk&&klineOk?"":"（部分資料更新失敗，保留舊資料）"}`;
  }else{
    kUpdateStatus=`更新失敗 ${t}，保留舊資料`;
  }
  renderStockInfo();
}
function applyKline(d){
  const prevLen=kCandles.length,wasAtEnd=kEnd===null||kEnd>=prevLen;
  kMeta=d;kCandles=d.candles||[];
  if(wasAtEnd)kEnd=null;
  if(kCross!==null&&kCross>=kCandles.length)kCross=null;
}
function ensureKline(){
  if(!lookupCode)return;
  const key=lookupCode+":"+kPeriod;
  if(kCache[key]){if(kMeta!==kCache[key])applyKline(kCache[key]);return;}
  if(!kLoading)loadKline(lookupCode,kPeriod,false);
}
/* ---- 指標計算（前端，依設定參數即時算） ---- */
const smaArr=(a,n)=>a.map((_,i)=>i+1<n?null:a.slice(i-n+1,i+1).reduce((x,y)=>x+(y||0),0)/n);
function emaArr(a,n){const k=2/(n+1),out=[];let p=null;a.forEach((v,i)=>{
  if(v===null||v===undefined){out.push(p);return;}
  if(i<n-1){out.push(null);return;}
  p=p===null?a.slice(0,n).reduce((x,y)=>x+(y||0),0)/n:v*k+p*(1-k);out.push(p);});return out;}
function rsiArr(closes,n){const out=new Array(closes.length).fill(null);if(closes.length<=n)return out;
  let g=0,l=0;for(let i=1;i<=n;i++){const d=closes[i]-closes[i-1];if(d>0)g+=d;else l-=d;}
  g/=n;l/=n;out[n]=l===0?100:100-100/(1+g/l);
  for(let i=n+1;i<closes.length;i++){const d=closes[i]-closes[i-1];
    g=(g*(n-1)+Math.max(d,0))/n;l=(l*(n-1)+Math.max(-d,0))/n;
    out[i]=l===0?100:100-100/(1+g/l);}return out;}
function kdArr(candles,n,ks,ds){
  const rsv=[],K=[],D=[],J=[];let k=50,d=50;
  candles.forEach((c,i)=>{
    if(i<n-1){rsv.push(null);K.push(null);D.push(null);J.push(null);return;}
    const w=candles.slice(i-n+1,i+1);
    const hh=Math.max(...w.map(x=>x.high??x.close)),ll=Math.min(...w.map(x=>x.low??x.close));
    const r=hh===ll?50:(c.close-ll)/(hh-ll)*100;rsv.push(r);
    k=((ks-1)*k+r)/ks;d=((ds-1)*d+k)/ds;
    K.push(k);D.push(d);J.push(3*k-2*d);});
  return{rsv,K,D,J};}
function computeIndicator(id,params,flag,candles){
  const closes=candles.map(c=>c.close),vols=candles.map(c=>c.volumeLots||0);
  const C=["#ffd54f","#e040fb","#4dd0e1","#69f0ae","#ff8a65","#90caf9"];
  const line=(name,values,color)=>({name,values,color});
  switch(id){
    case "ma":return{lines:params.filter(p=>p>0).map((p,i)=>line("均價"+p,smaArr(closes,p),C[i%3]))};
    case "boll":{const[n,mult]=params;const mid=smaArr(closes,n);
      const up=[],lo=[];closes.forEach((_,i)=>{if(i<n-1){up.push(null);lo.push(null);return;}
        const w=closes.slice(i-n+1,i+1),sd=Math.sqrt(w.reduce((a,b)=>a+(b-mid[i])**2,0)/n);
        up.push(mid[i]+mult*sd);lo.push(mid[i]-mult*sd);});
      return{lines:[line("布林上"+n+","+mult,up,"#4dd0e1"),line("布林中"+n+","+mult,mid,"#4dd0e1"),line("布林下"+n+","+mult,lo,"#4dd0e1")],band:{upper:up,lower:lo}};}
    case "volume":return{bars:vols,barName:"成交量",unit:(typeof kMeta!=="undefined"&&kMeta&&kMeta.volumeUnit)||"張",intValues:true,lines:params.filter(p=>p>0).map((p,i)=>line("均量"+p,smaArr(vols,p),C[i%3]))};
    case "macd":{const[f,s,sig]=params;const ef=emaArr(closes,f),es=emaArr(closes,s);
      const dif=closes.map((_,i)=>ef[i]!==null&&es[i]!==null?ef[i]-es[i]:null);
      const vals=dif.filter(v=>v!==null),deaV=emaArr(vals,sig),dea=new Array(closes.length).fill(null);
      let di=0;dif.forEach((v,i)=>{if(v!==null)dea[i]=deaV[di++];});
      const hist=dif.map((v,i)=>v!==null&&dea[i]!==null?(v-dea[i])*2:null);
      return{bars:hist,barName:`MACD柱(${f},${s},${sig})`,lines:[line(`DIF${f},${s}`,dif,"#ffd54f"),line(`DEA${sig}`,dea,"#e040fb")]};}
    case "kd":case "kdj":{const[n,ks,ds]=params;const r=kdArr(candles,n,ks,ds);
      const lines=[line(`K${n},${ks}`,r.K,"#ffd54f"),line(`D${n},${ds}`,r.D,"#e040fb")];
      if(id==="kd"&&flag)lines.push(line("RSV"+n,r.rsv,"#90a4ae"));
      if(id==="kdj"&&flag)lines.push(line(`J${n},${ks},${ds}`,r.J,"#4dd0e1"));
      return{lines,fixed:[0,100]};}
    case "rsi":return{lines:params.filter(p=>p>0).map((p,i)=>line("RSI"+p,rsiArr(closes,p),C[i%3])),fixed:[0,100]};
    case "obv":{const obv=[];let acc=0;candles.forEach((c,i)=>{
        if(i>0)acc+=Math.sign(c.close-candles[i-1].close)*(c.volumeLots||0);obv.push(acc);});
      return{lines:[line("OBV",obv,"#4dd0e1"),line("OBV均"+params[0],smaArr(obv,params[0]),"#ffd54f")]};}
    case "cci":{const n=params[0];const tp=candles.map(c=>((c.high??c.close)+(c.low??c.close)+c.close)/3);
      const ma=smaArr(tp,n);const cci=tp.map((v,i)=>{if(i<n-1)return null;
        const w=tp.slice(i-n+1,i+1),md=w.reduce((a,b)=>a+Math.abs(b-ma[i]),0)/n;
        return md===0?0:(v-ma[i])/(0.015*md);});
      return{lines:[line("CCI"+n,cci,"#ffd54f")]};}
    case "mtm":{const[n,m]=params;const mtm=closes.map((v,i)=>i<n?null:v-closes[i-n]);
      const mtmMa=mtm.map((v,i)=>{if(v===null||i-m+1<n)return null;
        const w=mtm.slice(i-m+1,i+1);return w.some(x=>x===null)?null:w.reduce((a,b)=>a+b,0)/m;});
      return{lines:[line("MTM"+n,mtm,"#ffd54f"),line("MTM均"+m,mtmMa,"#e040fb")]};}
    case "dmi":{const n=params[0];const tr=[],pdm=[],mdm=[];
      candles.forEach((c,i)=>{if(i===0){tr.push((c.high??c.close)-(c.low??c.close));pdm.push(0);mdm.push(0);return;}
        const p=candles[i-1];
        tr.push(Math.max((c.high??c.close)-(c.low??c.close),Math.abs((c.high??c.close)-p.close),Math.abs((c.low??c.close)-p.close)));
        const up=(c.high??c.close)-(p.high??p.close),dn=(p.low??p.close)-(c.low??c.close);
        pdm.push(up>dn&&up>0?up:0);mdm.push(dn>up&&dn>0?dn:0);});
      const smooth=a=>{const out=[];let s=null;a.forEach((v,i)=>{
        if(i<n){out.push(null);if(i===n-1)s=a.slice(0,n).reduce((x,y)=>x+y,0);return;}
        s=s-s/n+v;out.push(s);});return out;};
      const str=smooth(tr),sp=smooth(pdm),sm=smooth(mdm);
      const pdi=str.map((v,i)=>v?100*sp[i]/v:null),mdi=str.map((v,i)=>v?100*sm[i]/v:null);
      const dx=pdi.map((v,i)=>v!==null&&mdi[i]!==null&&(v+mdi[i])>0?100*Math.abs(v-mdi[i])/(v+mdi[i]):null);
      const adx=emaArr(dx.map(v=>v||0),params[1]).map((v,i)=>dx[i]===null?null:v);
      return{lines:[line("+DI"+n,pdi,"#ff8a65"),line("-DI"+n,mdi,"#69f0ae"),line("ADX"+params[1],adx,"#ffd54f")],fixed:[0,100]};}
    case "bias":return{lines:params.filter(p=>p>0).map((p,i)=>{const ma=smaArr(closes,p);
      return line("乖離"+p+"%",closes.map((v,j)=>ma[j]?(v-ma[j])/ma[j]*100:null),C[i%3]);})};
    default:return{lines:[]};
  }
}
let kComputed=null;
/* 三格依齒輪設定；唯一例外 OBV 入口第三格強制 OBV（2026-12-17 使用者決定） */
function computeAllIndicators(){
  if(!kCandles.length){kComputed=null;return;}
  kComputed=effectiveIndSettings().panels.map((panel,pi)=>{
    const out={};
    for(const item of panel.items)if(item.on&&item.id!=="kline"){
      out[item.id]=computeIndicator(item.id,item.params,item.flag,kCandles);
      out[item.id].id=item.id;out[item.id].group=IND_GROUP[item.id]||item.id;}
    return out;});
}
function kSelIdx(){
  const{end}=kVisibleRange();
  return kCross!==null?kCross:Math.max(0,end-1);
}
function kArrow(v,prev){
  if(v===null||v===undefined||prev===null||prev===undefined)return"";
  return v>prev?"↑":v<prev?"↓":"";
}
function kCls(v,prev){return v>prev?"si-up":v<prev?"si-down":"si-flat";}
function kValText(panelIdx,idx){
  if(!kComputed)return"";
  const panel=effectiveIndSettings().panels[panelIdx],parts=[];
  for(const item of panel.items){
    if(!item.on)continue;
    if(item.id==="kline")continue;
    const comp=kComputed[panelIdx][item.id];if(!comp)continue;
    const fv=v=>v===null||v===undefined?"—":comp.intValues?fmt(Math.round(v))+" "+(comp.unit||""):fmt(Math.round(v*100)/100);
    if(comp.bars)parts.push(`<span class="kv" style="color:#e8edf5">${comp.barName}: ${fv(comp.bars[idx])}</span>`);
    for(const ln of comp.lines||[]){
      parts.push(`<span class="kv" style="color:${ln.color}">${ln.name}: ${fv(ln.values[idx])}</span>`);
    }
  }
  return parts.join("")||'<span style="color:#8fa3ba">（未勾選指標，點齒輪設定）</span>';
}
function renderStockInfo(){
  if(kPointer)return;
  if(document.activeElement&&document.activeElement.id==="k-date")return; /* 十字線拖曳中不重繪，避免30秒更新打斷 */
  const result=document.getElementById("lookup-result");
  const q=quoteData?quoteData.quote:null;
  const d=techData;
  if(!q&&!d&&!lookupCode)return;
  ensureKline();
  const code=(q&&q.code)||(d&&d.code)||lookupCode;
  const officialName=(typeof stockIndex!=="undefined"&&Array.isArray(stockIndex))
    ? ((stockIndex.find(st=>st.code===code)||{}).name||"") : "";
  const pendingName=(typeof pendingStockName!=="undefined"?pendingStockName:"");
  const hasCjk=(v)=>/[\u3400-\u9fff]/.test(String(v||""));
  const name=officialName||(hasCjk(pendingName)?pendingName:"")||
    [q&&q.name,d&&d.name,kMeta&&kMeta.name,pendingName].find(hasCjk)||
    (q&&q.name)||(d&&d.name)||(kMeta&&kMeta.name)||pendingName;
  const market=(q&&q.market)||(d&&d.market)||(kMeta&&kMeta.market);
  const last=kCandles.length?kCandles[kCandles.length-1]:null;
  const liveQ=(typeof liveByCode!=="undefined")?liveByCode.get(code):null;
  const price=(q&&q.price!==null&&q.price!==undefined)?q.price:(last?last.close:(liveQ&&liveQ.available?liveQ.price:(q?q.prevClose:null)));
  const change=q?q.change:(liveQ&&liveQ.available?liveQ.change:null),changePct=q?q.changePct:(liveQ&&liveQ.available?liveQ.changePct:null);
  const cls=change>0?"si-up":change<0?"si-down":"si-flat";
  const sign=change>0?"+":"";
  const idx=kCandles.length?kSelIdx():null;
  const sel=idx!==null?kCandles[idx]:null;
  const prev=idx!==null&&idx>0?kCandles[idx-1]:null;
  const cell=(label,val,c)=>`<div class="si-cell"><dt>${label}</dt><dd class="${c||""}">${val}</dd></div>`;
  const shortDate=(v)=>{const t=String(v||"");
    const m=t.match(/^(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{2}:\d{2}))?/)||t.match(/^(\d{4})(\d{2})(\d{2})$/);
    return m?`${m[2]}/${m[3]}${m[4]?" "+m[4]:""}`:t;};
  const ohlc=(label,key)=>sel?cell(label,fmt(sel[key])+kArrow(sel[key],prev?prev.close:null),kCls(sel[key],prev?prev.close:null)):cell(label,"—");
  computeAllIndicators();
  const stepHtml=kCandles.length?`<div class="k-step">
          <button type="button" data-kstep="-10" aria-label="往前10根">«</button>
          <button type="button" data-kstep="-1" aria-label="往前1根">‹</button>
          <input type="date" id="k-date" aria-label="選擇日期" value="${sel?esc(sel.date.slice(0,10)):""}"
            min="${esc(kCandles[0].date.slice(0,10))}" max="${esc(kCandles[kCandles.length-1].date.slice(0,10))}">
          <button type="button" data-kstep="1" aria-label="往後1根">›</button>
          <button type="button" data-kstep="10" aria-label="往後10根">»</button>
        </div>
        <div class="k-pos" id="k-pos">${sel?`選取 ${esc(shortDate(sel.date))}（第 ${idx+1}／共 ${kCandles.length} 根）`:""}</div>`:"";
  const effPanels=effectiveIndSettings().panels;
  const panelsHtml=[0,1,2].map(pi=>{
    if(pi>0&&!effPanels[pi].enabled)return"";
    return `<div class="k-panel"><div class="k-values" id="k-values-${pi}">${kCandles.length?kValText(pi,idx):""}</div>
      <canvas class="k-canvas ${pi===0?"k-main":"k-sub"}" id="k-canvas-${pi}" draggable="false"></canvas></div>${pi===0?stepHtml:""}`;
  }).join("");
  preserveScroll(()=>{
    result.innerHTML=`<div class="stock-info" id="stock-info-box">
      <div class="si-back-row">
        <button type="button" class="si-back" id="si-back">‹ 返回原本位置</button>${typeof stockNavHtml==="function"?stockNavHtml():""}
      </div>
      <div class="si-top">
        <span class="si-name">${esc(name)}</span><span class="si-code">${esc(code)}</span><span class="si-market">${marketName(market)}</span>${(typeof stockSource!=="undefined"&&stockSource&&stockSource.label)?`<span class="si-source ${esc(stockSource.cls||"")}">${esc(stockSource.label)}</span>`:""}
      </div>
      <div class="si-price-row"><span class="si-price ${cls}">${fmt(price)}</span>
        <span class="si-change ${cls}">${change===null?"—":sign+change}　${changePct===null?"—":sign+changePct+"%"}</span></div>
      <div class="si-meta">${q?`${esc(quoteData.marketStatus)}｜${esc(shortDate(q.date||""))} ${esc(q.time||"")}｜來源：${esc(q.sourceLabel)}`:"報價載入中…"}${kMeta?`｜${esc(kMeta.periodLabel)}｜${esc(kMeta.sourceLabel)}｜${esc(kMeta.statusLabel)}`:""}</div>
      <nav class="k-periods" id="k-periods">${K_PERIODS.map(([p,label])=>
        `<button type="button" data-kperiod="${p}" class="${p===kPeriod?"active":""}">${label}</button>`).join("")}</nav>
      <div class="k-info-grid">
        ${cell("日期",sel?esc(shortDate(sel.date)):"—","si-date")}${ohlc("開","open")}${ohlc("低","low")}
        <button type="button" class="k-icon-btn" id="k-gear" aria-label="技術指標設定">⚙</button>
        ${cell("量",sel&&sel.volumeLots!==null&&sel.volumeLots!==undefined?fmt(sel.volumeLots)+" "+((kMeta&&kMeta.volumeUnit)||"張")+kArrow(sel.volumeLots,prev?prev.volumeLots:null):"—",sel?kCls(sel.volumeLots,prev?prev.volumeLots:null):"")}
        ${ohlc("高","high")}${ohlc("收","close")}
        <button type="button" class="k-icon-btn" id="k-full" aria-label="全螢幕">⛶</button>
      </div>
      ${kError?`<div class="si-meta error">K線載入失敗：${esc(kError)} <button type="button" id="k-retry">重試</button></div>`:
        kCandles.length?`<div id="k-chart-wrap">${panelsHtml}</div>
        <div class="si-legend">手勢：按住圖表 0.5 秒進入拖曳模式，左右滑移平移、上下滑移放大縮小（目前顯示 <span id="k-view-count">${kView}</span> 根），放開結束；未按住直接上下滑是捲頁。‹ › 一格一格跳、« » 跳 10 根，或選日期跳到該日。紅漲綠跌。</div>`
        :`<div class="si-meta" style="min-height:calc(clamp(198px,30dvh,256px) + clamp(80px,12.5dvh,106px)*2 + 130px);padding-top:16px">${kLoading?"載入K線中…":"尚無K線資料"}</div>`}
    </div>`;
  });
  bindStockInfoEvents();
  if(kCandles.length)drawKCharts();
}
function kEnsureVisible(idx){
  const{start,end}=kVisibleRange();
  if(idx<start)kEnd=Math.min(kCandles.length,idx+Math.min(kView,kCandles.length));
  else if(idx>=end)kEnd=idx+1>=kCandles.length?null:idx+1;
  if(kEnd!==null&&kEnd>=kCandles.length)kEnd=null;
}
function kStep(delta){
  if(!kCandles.length)return;
  const idx=Math.max(0,Math.min(kCandles.length-1,kSelIdx()+delta));
  kCross=idx;kEnsureVisible(idx);updateKCrosshair();
}
function bindStockInfoEvents(){
  const periods=document.getElementById("k-periods");
  if(periods)periods.addEventListener("click",e=>{
    const b=e.target.closest("[data-kperiod]");if(!b||b.dataset.kperiod===kPeriod)return;
    kPeriod=b.dataset.kperiod;kCross=null;kEnd=null;kView=60;
    const cached=kCache[lookupCode+":"+kPeriod];
    if(cached)applyKline(cached);else{kCandles=[];kMeta=null;}
    renderStockInfo();
    if(!cached)loadKline(lookupCode,kPeriod,false);
  });
  const kretry=document.getElementById("k-retry");
  if(kretry)kretry.addEventListener("click",()=>{kError="";renderStockInfo();loadKline(lookupCode,kPeriod,true);});
  const gear=document.getElementById("k-gear");
  if(gear)gear.addEventListener("click",openIndSettings);
  const full=document.getElementById("k-full");
  if(full)full.addEventListener("click",()=>{
    const box=document.getElementById("stock-info-box");
    if(box&&box.requestFullscreen)box.requestFullscreen().catch(()=>{});
  });
  document.querySelectorAll("[data-kstep]").forEach(b=>{
    const delta=Number(b.dataset.kstep);let timer=null,delay=null;
    const stop=()=>{if(timer)clearInterval(timer);if(delay)clearTimeout(delay);timer=delay=null;};
    b.addEventListener("pointerdown",e=>{e.preventDefault();kStep(delta);
      delay=setTimeout(()=>{timer=setInterval(()=>kStep(delta),140);},420);});
    ["pointerup","pointerleave","pointercancel"].forEach(ev=>b.addEventListener(ev,stop));
  });
  const dateIn=document.getElementById("k-date");
  if(dateIn)dateIn.addEventListener("change",()=>{
    if(!dateIn.value)return;
    /* 跳到該日（或之前最近一根）；分鐘線跳到該日第一根 */
    let target=kCandles.findIndex(c=>c.date.slice(0,10)>=dateIn.value);
    if(target<0)target=kCandles.length-1;
    kCross=target;kEnsureVisible(target);updateKCrosshair();
  });
  const wrap=document.getElementById("k-chart-wrap");
  if(wrap){
    /* 長按禁用 iOS 預覽/選取浮層與右鍵選單，只進拖曳模式 */
    ["contextmenu","dragstart","selectstart"].forEach(ev=>
      wrap.addEventListener(ev,e=>e.preventDefault()));
    const idxFromEvent=e=>{
      const rect=wrap.getBoundingClientRect();
      const{start,end}=kVisibleRange(),count=end-start;
      const plotW=rect.width-K_PAD_L-K_PAD_R;
      const i=Math.floor((e.clientX-rect.left-K_PAD_L)/plotW*count);
      return Math.max(start,Math.min(end-1,start+i));
    };
    /* 手勢（使用者 2026-12-17）：按住 0.5 秒進拖曳模式，左右平移、上下縮放
       （上滑放大=根數變少、下滑縮小=根數變多，20–200 根，三格同步）；
       未按住直接上下滑＝捲頁（canvas touch-action:none，手動模擬捲動，
       否則瀏覽器 pan-y 會在長按後把垂直移動當捲頁取消 pointer，無法縮放）。 */
    const setDragMode=on=>{
      wrap.classList.toggle("k-drag-mode",!!on);
      const vc=document.getElementById("k-view-count");
      if(vc)vc.textContent=kView;
    };
    /* 拖曳動畫迴圈：以時間為準平滑（不照 pointermove 事件次數，
       手指微抖/事件頻率不一不會忽大忽小）；整數根數與結束位置加
       緩衝帶，跨過 0.8 才換，避免在兩個整數間來回跳。
       平移倍率 1.6 倍跟手加快（使用者 2026-12-17）。 */
    const startDragAnim=p=>{
      const step=ts=>{
        if(kPointer!==p||!p.drag)return;
        const dt=p.lastFrameT?Math.min(50,ts-p.lastFrameT):16;
        p.lastFrameT=ts;
        const aV=1-Math.exp(-dt/150),aS=1-Math.exp(-dt/55);
        p.smoothView+=(p.targetView-p.smoothView)*aV;
        p.smoothShift+=(p.targetShift-p.smoothShift)*aS;
        let newView=Math.max(K_VIEW_MIN,Math.min(K_VIEW_MAX,Math.round(p.smoothView)));
        if(newView!==kView&&Math.abs(p.smoothView-kView)<0.8)newView=kView;
        const center=p.center-p.smoothShift;
        const fracEnd=center+newView/2;
        const curEnd=kEnd===null?kCandles.length:kEnd;
        let newEnd=Math.round(fracEnd);
        if(newEnd!==curEnd&&Math.abs(fracEnd-curEnd)<0.8)newEnd=curEnd;
        const minEnd=Math.min(newView,kCandles.length);
        newEnd=Math.max(minEnd,Math.min(kCandles.length,newEnd));
        if(newView!==kView||newEnd!==curEnd){
          kView=newView;
          kEnd=newEnd>=kCandles.length?null:newEnd;
          setDragMode(true);
          updateKCrosshair();
        }
        const settled=Math.abs(p.targetView-p.smoothView)<0.02&&
                      Math.abs(p.targetShift-p.smoothShift)<0.02;
        if(p.released&&settled){kPointer=null;setDragMode(false);return;}
        p.animId=requestAnimationFrame(step);
      };
      p.animId=requestAnimationFrame(step);
    };
    wrap.addEventListener("pointerdown",e=>{
      if(e.target.closest(".k-step"))return; /* 箭頭/日期列不觸發十字線 */
      e.preventDefault();
      const{start,end}=kVisibleRange();
      kPointer={startX:e.clientX,startY:e.clientY,lastY:e.clientY,startT:Date.now(),
                moved:false,drag:false,scrolling:false,timer:null,released:false,
                startEnd:end,count:end-start,startView:kView,startScrollY:window.scrollY,
                smoothView:kView,smoothShift:0,targetView:kView,targetShift:0,
                lastClientX:e.clientX,lastFrameT:0,animId:null,
                center:start+(end-start)/2};
      if(wrap.setPointerCapture&&e.pointerId!==undefined){
        try{wrap.setPointerCapture(e.pointerId);}catch(_){}}
      kCross=idxFromEvent(e);updateKCrosshair();
      kPointer.timer=setTimeout(()=>{
        if(!kPointer||kPointer.moved)return;
        kPointer.drag=true;
        /* 啟動瞬間以目前位置為基準，避免跳動 */
        kPointer.startX=kPointer.lastX!==undefined?kPointer.lastX:kPointer.startX;
        kPointer.startY=kPointer.lastY;
        const r=kVisibleRange();
        kPointer.startEnd=r.end;kPointer.count=r.end-r.start;
        kPointer.startView=kView;kPointer.smoothView=kView;kPointer.smoothShift=0;
        kPointer.targetView=kView;kPointer.targetShift=0;kPointer.lastFrameT=0;
        kPointer.center=r.start+(r.end-r.start)/2;
        setDragMode(true);
        startDragAnim(kPointer);
        if(navigator.vibrate)navigator.vibrate(15);
      },500);
    });
    wrap.addEventListener("pointermove",e=>{
      if(!kPointer||kPointer.released)return;
      kPointer.lastX=e.clientX;
      const dx=e.clientX-kPointer.startX,dy=e.clientY-kPointer.startY;
      if(!kPointer.drag){
        if(Math.abs(dx)>10||Math.abs(dy)>10){
          kPointer.moved=true;
          if(kPointer.timer){clearTimeout(kPointer.timer);kPointer.timer=null;}
          if(!kPointer.scrolling&&Math.abs(dy)>Math.abs(dx))kPointer.scrolling=true;
        }
        if(kPointer.scrolling){
          /* 未按住上下滑：捲頁。用絕對位置（起始捲動+位移），
             不用增量 scrollBy 累加，避免畫面忽然往上跳 */
          window.scrollTo(0,kPointer.startScrollY+(kPointer.startY-e.clientY));
          kPointer.lastY=e.clientY;
          return;
        }
        kPointer.lastY=e.clientY;
        if(kPointer.moved){kCross=idxFromEvent(e);updateKCrosshair();}
        return;
      }
      /* 拖曳模式：只更新目標值，實際平移/縮放由動畫迴圈以時間平滑；
         左右平移 1.6 倍加快，上下縮放率更溫和（dy/380） */
      e.preventDefault();
      kPointer.moved=true;
      kPointer.lastClientX=e.clientX;
      const rect=wrap.getBoundingClientRect();
      const plotW=Math.max(1,rect.width-K_PAD_L-K_PAD_R);
      kPointer.targetView=Math.max(K_VIEW_MIN,Math.min(K_VIEW_MAX,
        kPointer.startView*Math.exp(dy/380)));
      kPointer.targetShift=dx*1.6*kPointer.count/plotW;
      kCross=idxFromEvent(e);
    });
    const endPointer=()=>{
      if(!kPointer)return;
      if(kPointer.timer)clearTimeout(kPointer.timer);
      const tap=!kPointer.moved&&Date.now()-kPointer.startT<300;
      const dragged=kPointer.drag,scrolled=kPointer.scrolling;
      if(dragged){kPointer.released=true;return;} /* 動畫滑順收尾到目標後自行結束 */
      kPointer=null;
      setDragMode(false);
      /* 輕點固定該日；拖曳後停在該段；捲頁不動十字線；
         小幅十字線滑動放開回最新段顯示 */
      if(!tap&&!dragged&&!scrolled){kCross=null;updateKCrosshair();}
    };
    wrap.addEventListener("pointerup",endPointer);
    wrap.addEventListener("pointercancel",endPointer);
  }
}
function updateKCrosshair(){
  /* 只更新資訊表數值列與重畫圖，不重建 DOM、不跳頁 */
  const idx=kSelIdx(),sel=kCandles[idx],prev=idx>0?kCandles[idx-1]:null;
  const grid=document.querySelector(".k-info-grid");
  if(grid&&sel){
    const cells=grid.querySelectorAll(".si-cell dd");
    const set=(i,v,c)=>{if(cells[i]){cells[i].textContent=v;cells[i].className=c||"";}};
    set(0,sel.date,"");
    set(1,fmt(sel.open)+kArrow(sel.open,prev?prev.close:null),kCls(sel.open,prev?prev.close:null));
    set(2,fmt(sel.low)+kArrow(sel.low,prev?prev.close:null),kCls(sel.low,prev?prev.close:null));
    set(3,sel.volumeLots===null||sel.volumeLots===undefined?"—":fmt(sel.volumeLots)+" "+((kMeta&&kMeta.volumeUnit)||"張")+kArrow(sel.volumeLots,prev?prev.volumeLots:null),kCls(sel.volumeLots,prev?prev.volumeLots:null));
    set(4,fmt(sel.high)+kArrow(sel.high,prev?prev.close:null),kCls(sel.high,prev?prev.close:null));
    set(5,fmt(sel.close)+kArrow(sel.close,prev?prev.close:null),kCls(sel.close,prev?prev.close:null));
  }
  for(let pi=0;pi<3;pi++){
    const el=document.getElementById("k-values-"+pi);
    if(el)el.innerHTML=kValText(pi,idx);
  }
  const pos=document.getElementById("k-pos");
  if(pos&&sel)pos.textContent=`選取 ${sel.date}（第 ${idx+1}／共 ${kCandles.length} 根）`;
  const dateIn=document.getElementById("k-date");
  if(dateIn&&sel&&document.activeElement!==dateIn)dateIn.value=sel.date.slice(0,10);
  drawKCharts();
}
function drawKCharts(){
  if(!kCandles.length||!kComputed)return;
  const{start,end}=kVisibleRange(),count=end-start;
  const selIdx=kSelIdx();
  const effPanels=effectiveIndSettings().panels;
  for(let pi=0;pi<3;pi++){
    if(pi>0&&!effPanels[pi].enabled)continue;
    const canvas=document.getElementById("k-canvas-"+pi);
    if(!canvas)continue;
    const dpr=window.devicePixelRatio||1,W=canvas.clientWidth,H=canvas.clientHeight;
    if(!W||!H)continue;
    canvas.width=W*dpr;canvas.height=H*dpr;
    const ctx=canvas.getContext("2d");ctx.setTransform(dpr,0,0,dpr,0,0);
    ctx.clearRect(0,0,W,H);ctx.fillStyle="#05080f";ctx.fillRect(0,0,W,H);
    const padT=6,padB=pi===2||(pi===1&&!effPanels[2].enabled)?18:6;
    const plotW=W-K_PAD_L-K_PAD_R,plotH=H-padT-padB;
    const x=i=>K_PAD_L+(i-start+0.5)*(plotW/count);
    const bw=Math.max(1,plotW/count*0.65);
    ctx.font="12px sans-serif";
    const panel=effPanels[pi];
    const showK=panel.items.some(it=>it.id==="kline"&&it.on);
    const comps=panel.items.filter(it=>it.on&&it.id!=="kline")
      .map(it=>kComputed[pi][it.id]).filter(Boolean);
    /* 依量級分組，各組自己的量尺（雙軸）；同組共用（價格組、0-100組） */
    const groups=new Map();
    const grpOf=name=>{if(!groups.has(name))groups.set(name,{name,lo:Infinity,hi:-Infinity,comps:[]});return groups.get(name);};
    if(showK)grpOf("price");
    for(const comp of comps)grpOf(comp.group||comp.id).comps.push(comp);
    for(const g of groups.values()){
      const consider=v=>{if(v!==null&&v!==undefined&&isFinite(v)){g.lo=Math.min(g.lo,v);g.hi=Math.max(g.hi,v);}};
      if(g.name==="price"&&showK)for(let i=start;i<end;i++){
        consider(kCandles[i].high??kCandles[i].close);consider(kCandles[i].low??kCandles[i].close);}
      if(g.name==="price"&&showK){
        /* 軸以K線+均價為主體；布林帶只在主體外擴18%內影響軸，超出部分裁切顯示
           （布林計算與數值列真值不變），避免下緣急跌造成下半空白、K線被壓扁 */
        for(const comp of g.comps)if(comp.id!=="boll")
          for(const ln of comp.lines||[])for(let i=start;i<end;i++)consider(ln.values[i]);
        if(isFinite(g.lo)&&isFinite(g.hi)){
          const span0=Math.max(g.hi-g.lo,Math.abs(g.hi)*0.02,0.01);
          const cLo=g.lo-span0*0.18,cHi=g.hi+span0*0.18;
          for(const comp of g.comps)if(comp.id==="boll")
            for(const ln of comp.lines||[])for(let i=start;i<end;i++){
              const v=ln.values[i];
              if(v!==null&&v!==undefined&&isFinite(v))consider(Math.max(cLo,Math.min(cHi,v)));}
        }
      }else for(const comp of g.comps){
        if(comp.bars)for(let i=start;i<end;i++)consider(comp.bars[i]);
        for(const ln of comp.lines||[])for(let i=start;i<end;i++)consider(ln.values[i]);
      }
      if(!isFinite(g.lo)||!isFinite(g.hi)){g.lo=0;g.hi=1;}
      if(g.name==="pct"){
        /* KD/RSI 用 0-100；只有 DMI 時上限依資料（至少40），不出現105這種假上限 */
        const onlyDmi=g.comps.every(c=>c.id==="dmi");
        g.lo=0;g.hi=onlyDmi?Math.min(100,Math.max(40,Math.ceil(g.hi/10)*10)):100;
      }else if(g.name==="volume"){
        g.lo=0;g.hi*=1.05;if(g.hi===0)g.hi=1;
      }else{
        if(g.hi===g.lo){g.hi+=1;g.lo-=1;}
        const span=g.hi-g.lo;g.hi+=span*0.06;g.lo-=span*0.06;
        if(["macd","bias","mtm","cci"].includes(g.name)){g.lo=Math.min(g.lo,0);g.hi=Math.max(g.hi,0);}
      }
      g.y=v=>padT+(g.hi-v)/(g.hi-g.lo)*plotH;
    }
    const axisFmt=(g,v)=>g.name==="volume"||g.name==="pct"||g.name==="obv"
      ?fmt(Math.round(v)):fmt(Math.round(v*100)/100);
    const primary=groups.values().next().value;
    if(primary){
      ctx.strokeStyle="rgba(255,255,255,.12)";ctx.lineWidth=1;ctx.fillStyle="#9fb0c3";
      for(let gg=0;gg<=3;gg++){const v=primary.lo+(primary.hi-primary.lo)*gg/3,yy=primary.y(v);
        ctx.beginPath();ctx.moveTo(K_PAD_L,yy);ctx.lineTo(K_PAD_L+plotW,yy);ctx.stroke();
        ctx.fillText(axisFmt(primary,v),K_PAD_L+plotW+4,yy+4);}
    }
    /* 次要量級組：右側以該組顏色標上下限，與主軸標籤上下錯開不重疊；
       pct 組加 % 區分（如成交量 37,186 與 DMI 70% 不再疊字） */
    let secRow=0;
    for(const g of groups.values()){
      if(g===primary)continue;
      const color=(g.comps[0]&&g.comps[0].lines&&g.comps[0].lines[0]&&g.comps[0].lines[0].color)||"#ffd54f";
      const suffix=g.name==="pct"?"%":"";
      ctx.fillStyle=color;
      ctx.fillText(axisFmt(g,g.hi)+suffix,K_PAD_L+plotW+4,padT+16+secRow*15);
      ctx.fillText(axisFmt(g,g.lo)+suffix,K_PAD_L+plotW+4,padT+plotH-12-secRow*15);
      secRow++;
    }
    /* 0 軸 */
    for(const g of groups.values()){
      if(["macd","bias","mtm","cci"].includes(g.name)&&g.lo<0&&g.hi>0){
        ctx.strokeStyle="rgba(255,255,255,.45)";ctx.setLineDash([]);
        ctx.beginPath();ctx.moveTo(K_PAD_L,g.y(0));ctx.lineTo(K_PAD_L+plotW,g.y(0));ctx.stroke();
      }
    }
    const drawLine=(values,color,y)=>{
      ctx.strokeStyle=color;ctx.lineWidth=1.3;ctx.setLineDash([]);
      ctx.beginPath();let started=false;
      for(let i=start;i<end;i++){const v=values[i];
        if(v===null||v===undefined||!isFinite(v)){started=false;continue;}
        if(!started){ctx.moveTo(x(i),y(v));started=true;}else ctx.lineTo(x(i),y(v));}
      ctx.stroke();};
    const priceG=groups.get("price");
    ctx.save();ctx.beginPath();ctx.rect(K_PAD_L,padT,plotW,plotH);ctx.clip();
    if(priceG)for(const comp of priceG.comps)if(comp.band){
      ctx.beginPath();let started=false;
      for(let i=start;i<end;i++){const v=comp.band.upper[i];if(v===null)continue;
        if(!started){ctx.moveTo(x(i),priceG.y(v));started=true;}else ctx.lineTo(x(i),priceG.y(v));}
      for(let i=end-1;i>=start;i--){const v=comp.band.lower[i];if(v!==null)ctx.lineTo(x(i),priceG.y(v));}
      ctx.closePath();ctx.fillStyle="rgba(77,208,225,.13)";ctx.fill();}
    if(showK&&priceG){
      const y=priceG.y;
      let hiI=start,loI=start;
      for(let i=start;i<end;i++){
        if((kCandles[i].high??kCandles[i].close)>(kCandles[hiI].high??kCandles[hiI].close))hiI=i;
        if((kCandles[i].low??kCandles[i].close)<(kCandles[loI].low??kCandles[loI].close))loI=i;}
      for(let i=start;i<end;i++){const c=kCandles[i];
        const up=c.close>=(c.open??c.close),color=up?"#ff5252":"#2ee66b";
        ctx.strokeStyle=color;ctx.fillStyle=color;ctx.lineWidth=1;
        ctx.beginPath();ctx.moveTo(x(i),y(c.high??c.close));ctx.lineTo(x(i),y(c.low??c.close));ctx.stroke();
        const top=y(Math.max(c.open??c.close,c.close)),bot=y(Math.min(c.open??c.close,c.close));
        ctx.fillRect(x(i)-bw/2,top,bw,Math.max(1,bot-top));}
      ctx.fillStyle="#ff8a80";
      ctx.fillText(fmt(kCandles[hiI].high??kCandles[hiI].close),Math.max(K_PAD_L,Math.min(x(hiI)-14,K_PAD_L+plotW-44)),Math.max(padT+12,y(kCandles[hiI].high??kCandles[hiI].close)-4));
      ctx.fillStyle="#69f0ae";
      ctx.fillText(fmt(kCandles[loI].low??kCandles[loI].close),Math.max(K_PAD_L,Math.min(x(loI)-14,K_PAD_L+plotW-44)),Math.min(padT+plotH-4,y(kCandles[loI].low??kCandles[loI].close)+14));
    }
    for(const comp of comps)if(comp.bars){
      const g=groups.get(comp.group||comp.id),y=g.y;
      const zeroY=y(Math.max(g.lo,Math.min(g.hi,0)));
      for(let i=start;i<end;i++){const v=comp.bars[i];if(v===null||v===undefined)continue;
        const c=kCandles[i];
        ctx.fillStyle=comp.barName==="成交量"
          ?(c.close>=(c.open??c.close)?"rgba(255,82,82,.8)":"rgba(46,230,107,.8)")
          :(v>=0?"rgba(255,82,82,.8)":"rgba(46,230,107,.8)");
        const top=y(Math.max(v,0));
        ctx.fillRect(x(i)-bw/2,top,bw,Math.max(1,Math.abs(zeroY-top)));}
    }
    for(const comp of comps){
      const g=groups.get(comp.group||comp.id);
      for(const ln of comp.lines||[])drawLine(ln.values,ln.color,g.y);
    }
    ctx.restore();
    if(kCross!==null&&selIdx>=start&&selIdx<end){
      ctx.strokeStyle="rgba(255,255,255,.65)";ctx.setLineDash([4,3]);
      ctx.beginPath();ctx.moveTo(x(selIdx),padT);ctx.lineTo(x(selIdx),padT+plotH);ctx.stroke();
      ctx.setLineDash([]);
    }
    if(padB>=18){
      /* 日期軸 4-5 個刻度（起訖+中間），依寬度跳過會重疊的標籤 */
      ctx.fillStyle="#9fb0c3";
      const tickN=plotW>=300?5:4;
      let lastRight=-Infinity;
      for(let tI=0;tI<tickN;tI++){
        const idx=start+Math.round((count-1)*tI/(tickN-1));
        const d=kCandles[idx].date;
        const label=d.length>10?d.slice(5,16):d.slice(5);
        const w=ctx.measureText(label).width;
        let tx=x(idx)-w/2;
        if(tI===0)tx=K_PAD_L;
        if(tI===tickN-1)tx=K_PAD_L+plotW-w;
        tx=Math.max(K_PAD_L,Math.min(K_PAD_L+plotW-w,tx));
        if(tx<lastRight+6&&tI!==tickN-1)continue;
        ctx.fillText(label,tx,H-4);
        lastRight=tx+w;
      }
    }
  }
}
function drawTechChart(){drawKCharts();}
/* ---- 技術指標設定畫面（圖二） ---- */
let indTab=1,indEditId=null,indDrag=null;
function openIndSettings(){
  document.getElementById("ind-settings").hidden=false;
  document.getElementById("ind-settings").scrollTop=0;
  renderIndSettings();
}
function closeIndSettings(){
  document.getElementById("ind-settings").hidden=true;
  indEditId=null;
  computeAllIndicators();renderStockInfo();
}
function renderIndSettings(){
  document.querySelectorAll("[data-ind-tab]").forEach(b=>
    b.classList.toggle("active",Number(b.dataset.indTab)===indTab));
  const panel=indSettings.panels[indTab];
  const all=document.getElementById("ind-check-all");
  const onCount=panel.items.filter(i=>i.on).length;
  all.checked=onCount===panel.items.length;
  all.indeterminate=onCount>0&&onCount<panel.items.length;
  const en=document.getElementById("ind-enabled");
  en.checked=panel.enabled;en.disabled=indTab===0;
  document.getElementById("ind-rows").innerHTML=panel.items.map((item,i)=>{
    const cat=IND_CATALOG[item.id];
    const paramText=item.params.length?item.params.join(", ")+(cat.flag?`, ${cat.flag}`:""):"";
    const editHtml=indEditId===item.id?`<div class="ind-edit-box">
      ${item.params.map((p,pi)=>`<label>${cat.labels[pi]||"參數"+(pi+1)}
        <input type="number" inputmode="decimal" data-ind-param="${pi}" value="${p}" min="0" step="any"></label>`).join("")}
      ${cat.flag?`<label class="ind-flag"><input type="checkbox" data-ind-flag ${item.flag?"checked":""}> ${cat.flag}</label>`:""}
      ${item.params.length||cat.flag?'<button type="button" class="ind-save-params">儲存參數</button>':"<span>無參數</span>"}
      <div class="ind-edit-msg" role="status"></div></div>`:"";
    return `<div class="ind-row" data-ind-row="${i}">
      <input type="checkbox" data-ind-check="${i}" ${item.on?"checked":""} aria-label="勾選 ${cat.name}">
      <span class="ind-name">${cat.name}${paramText?`<small>${paramText}</small>`:""}</span>
      <button type="button" class="ind-edit" data-ind-edit="${item.id}">編輯</button>
      <button type="button" class="ind-drag" data-ind-drag="${i}" aria-label="拖曳排序 ${cat.name}">≡</button>
      ${editHtml}</div>`;
  }).join("");
}
function indChanged(){saveIndSettings();renderIndSettings();computeAllIndicators();}
document.getElementById("ind-back").addEventListener("click",closeIndSettings);
document.getElementById("ind-reset").addEventListener("click",()=>{
  if(!confirm("還原技術指標設定為預設？"))return;
  indSettings=indDefaultSettings();indEditId=null;indChanged();
});
document.querySelectorAll("[data-ind-tab]").forEach(b=>b.addEventListener("click",()=>{
  indTab=Number(b.dataset.indTab);indEditId=null;renderIndSettings();
}));
document.getElementById("ind-check-all").addEventListener("change",e=>{
  indSettings.panels[indTab].items.forEach(i=>i.on=e.target.checked);indChanged();
});
document.getElementById("ind-enabled").addEventListener("change",e=>{
  indSettings.panels[indTab].enabled=e.target.checked;indChanged();
});
document.getElementById("ind-rows").addEventListener("change",e=>{
  const c=e.target.closest("[data-ind-check]");
  if(c){indSettings.panels[indTab].items[Number(c.dataset.indCheck)].on=c.checked;indChanged();}
});
document.getElementById("ind-rows").addEventListener("click",e=>{
  const ed=e.target.closest("[data-ind-edit]");
  if(ed){indEditId=indEditId===ed.dataset.indEdit?null:ed.dataset.indEdit;renderIndSettings();return;}
  if(e.target.closest(".ind-save-params")){
    const panel=indSettings.panels[indTab];
    const item=panel.items.find(i=>i.id===indEditId);if(!item)return;
    const box=e.target.closest(".ind-edit-box");
    const inputs=[...box.querySelectorAll("[data-ind-param]")];
    const vals=inputs.map(inp=>Number(inp.value));
    const msg=box.querySelector(".ind-edit-msg");
    const bad=vals.some((v,pi)=>{
      if(!isFinite(v)||v<=0)return true;
      if(item.id==="boll"&&pi===1)return v>5;
      return v>500||!Number.isInteger(v);
    });
    if(bad){msg.textContent="參數不正確：週期需為 1–500 整數，布林倍數需大於 0 且不超過 5。";return;}
    item.params=vals;
    const flagBox=box.querySelector("[data-ind-flag]");
    if(flagBox)item.flag=flagBox.checked;
    indEditId=null;indChanged();
  }
});
document.getElementById("ind-rows").addEventListener("pointerdown",e=>{
  const h=e.target.closest("[data-ind-drag]");if(!h)return;e.preventDefault();
  const row=h.closest(".ind-row");
  indDrag={index:Number(h.dataset.indDrag),startY:e.clientY,rowH:row.offsetHeight||64};
  row.classList.add("dragging");
  if(h.setPointerCapture&&e.pointerId!==undefined)h.setPointerCapture(e.pointerId);
});
document.getElementById("ind-rows").addEventListener("pointermove",e=>{
  if(!indDrag)return;
  const steps=Math.round((e.clientY-indDrag.startY)/indDrag.rowH);if(!steps)return;
  const items=indSettings.panels[indTab].items;
  const from=indDrag.index,to=Math.max(0,Math.min(items.length-1,from+steps));
  if(to===from)return;
  const[item]=items.splice(from,1);items.splice(to,0,item);
  indDrag.index=to;indDrag.startY+=steps*indDrag.rowH;
  saveIndSettings();renderIndSettings();
  const rows=document.querySelectorAll(".ind-row");
  if(rows[to])rows[to].classList.add("dragging");
});
const endIndDrag=()=>{indDrag=null;document.querySelectorAll(".ind-row.dragging").forEach(r=>r.classList.remove("dragging"));};
document.getElementById("ind-rows").addEventListener("pointerup",endIndDrag);
document.getElementById("ind-rows").addEventListener("pointercancel",endIndDrag);
