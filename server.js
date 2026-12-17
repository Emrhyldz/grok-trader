"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const STARTING_CASH = 100;
const TRADE_SIZE = 10;
const MAX_POSITIONS = 10;
const TAKE_PROFIT = 1.10;
const SCAN_MS = 60_000;

fs.mkdirSync(DATA_DIR, { recursive: true });
let state = loadState();
let autoEnabled = true;
let lastScan = null;
let lastError = null;
let busy = false;

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (Number.isFinite(s.cash) && Array.isArray(s.positions) && Array.isArray(s.history)) {
      return { cash:s.cash, realized:Number(s.realized)||0, positions:s.positions, history:s.history };
    }
  } catch {}
  return { cash:STARTING_CASH, realized:0, positions:[], history:[] };
}
function persist() {
  const tmp = STATE_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}
function json(res, status, data) {
  res.writeHead(status, { "content-type":"application/json; charset=utf-8", "access-control-allow-origin":"*", "access-control-allow-methods":"GET,POST,OPTIONS", "access-control-allow-headers":"content-type" });
  res.end(JSON.stringify(data));
}
function totals() {
  const marketValue = state.positions.reduce((sum,p)=>sum+p.qty*p.price,0);
  const openPnl = state.positions.reduce((sum,p)=>sum+p.qty*p.price-p.cost,0);
  return { cash:state.cash, marketValue, portfolio:state.cash+marketValue, openPnl, realized:state.realized, totalPnl:state.realized+openPnl, openCount:state.positions.length, tradeCount:state.history.length };
}
function snapshot() {
  return { mode:"PAPER", autoEnabled, settings:{startingCash:STARTING_CASH,tradeSize:TRADE_SIZE,maxPositions:MAX_POSITIONS,takeProfitPct:10}, totals:totals(), positions:state.positions, history:state.history.slice(0,50), lastScan, lastError, serverTime:new Date().toISOString() };
}
async function getJson(url) {
  const response = await fetch(url, { headers: { "user-agent":"SilaBot-Paper/1.0" }, signal:AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error("Market API HTTP " + response.status);
  return response.json();
}
async function fetchSolanaTokens() {
  const profiles = await getJson("https://api.dexscreener.com/token-profiles/latest/v1");
  const tokens = profiles.filter(x=>x.chainId==="solana").slice(0,20);
  const rows = await Promise.all(tokens.map(async token => {
    try {
      const data = await getJson("https://api.dexscreener.com/latest/dex/tokens/"+encodeURIComponent(token.tokenAddress));
      const pair = (data.pairs||[]).filter(p=>p.chainId==="solana").sort((a,b)=>(b.liquidity?.usd||0)-(a.liquidity?.usd||0))[0];
      if (!pair || !(Number(pair.priceUsd)>0)) return null;
      return { address:token.tokenAddress, name:pair.baseToken?.symbol||"TOKEN", price:Number(pair.priceUsd), liquidity:Number(pair.liquidity?.usd)||0, volume:Number(pair.volume?.h24)||0, change5m:Number(pair.priceChange?.m5)||0, change1h:Number(pair.priceChange?.h1)||0, buys1h:Number(pair.txns?.h1?.buys)||0, sells1h:Number(pair.txns?.h1?.sells)||0 };
    } catch { return null; }
  }));
  return rows.filter(Boolean);
}
function score(c) {
  if (c.liquidity<1000 || c.volume<1000 || c.price<=0) return -Infinity;
  const momentum=c.change5m*2+c.change1h;
  const activity=Math.min(Math.log10(Math.max(c.volume,1))*2,12);
  const liquidity=Math.min(Math.log10(Math.max(c.liquidity,1))*2,12);
  const tx=c.buys1h+c.sells1h;
  const flow=tx ? c.buys1h/tx*5 : 0;
  return momentum+activity+liquidity+flow;
}
function buy(c, automatic=true) {
  if (!c || state.cash<TRADE_SIZE || state.positions.length>=MAX_POSITIONS) return false;
  if (state.positions.some(p=>p.address===c.address)) return false;
  state.cash-=TRADE_SIZE;
  state.positions.push({address:c.address,name:c.name,entry:c.price,price:c.price,qty:TRADE_SIZE/c.price,cost:TRADE_SIZE,openedAt:new Date().toISOString(),automatic});
  persist();
  return true;
}
function sellAt(index, price, reason) {
  const p=state.positions[index];
  p.price=price;
  const proceeds=p.qty*price;
  const pnl=proceeds-p.cost;
  state.cash+=proceeds;
  state.realized+=pnl;
  state.history.unshift({name:p.name,address:p.address,side:reason,pnl,entry:p.entry,exit:price,closedAt:new Date().toISOString()});
  state.positions.splice(index,1);
  state.history=state.history.slice(0,500);
}
async function cycle() {
  if (busy) return;
  busy=true;
  try {
    const tokens=await fetchSolanaTokens();
    const byAddress=new Map(tokens.map(t=>[t.address,t]));
    for (let i=state.positions.length-1;i>=0;i--) {
      const p=state.positions[i], latest=byAddress.get(p.address);
      if (!latest) continue;
      p.price=latest.price;
      if (p.price>=p.entry*TAKE_PROFIT) sellAt(i,p.price,"AUTO_TAKE_PROFIT");
    }
    if (autoEnabled && state.cash>=TRADE_SIZE && state.positions.length<MAX_POSITIONS) {
      const held=new Set(state.positions.map(p=>p.address));
      const candidate=tokens.filter(t=>!held.has(t.address)).map(t=>({token:t,rank:score(t)})).filter(x=>Number.isFinite(x.rank)).sort((a,b)=>b.rank-a.rank)[0];
      if (candidate) buy(candidate.token,true);
    }
    persist();
    lastScan=new Date().toISOString();
    lastError=null;
  } catch (error) {
    lastError=String(error.message||error).slice(0,240);
  } finally { busy=false; }
}
const server=http.createServer(async(req,res)=>{
  if(req.method==="OPTIONS"){res.writeHead(204,{"access-control-allow-origin":"*","access-control-allow-methods":"GET,POST,OPTIONS","access-control-allow-headers":"content-type"});return res.end();}
  const url=new URL(req.url,"http://localhost");
  if(req.method==="GET" && url.pathname==="/health") return json(res,200,{ok:true,service:"silabot-cloud",mode:"PAPER"});
  if(req.method==="GET" && url.pathname==="/api/state") return json(res,200,snapshot());
  if(req.method==="POST" && url.pathname==="/api/auto") {
    let body=""; req.on("data",c=>body+=c); req.on("end",()=>{try{const parsed=JSON.parse(body||"{}");if(typeof parsed.enabled!=="boolean")return json(res,400,{error:"enabled boolean required"});autoEnabled=parsed.enabled;return json(res,200,snapshot());}catch{return json(res,400,{error:"invalid JSON"});}});
    return;
  }
  if(req.method==="POST" && url.pathname==="/api/reset") {
    state={cash:STARTING_CASH,realized:0,positions:[],history:[]};persist();return json(res,200,snapshot());
  }
  return json(res,404,{error:"not found"});
});
server.listen(PORT,"0.0.0.0",()=>{console.log("SilaBot cloud paper engine listening on "+PORT);cycle();setInterval(cycle,SCAN_MS);});
