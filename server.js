#!/usr/bin/env node
// Voxel Hold'em LAN server: serves the game and relays player actions between browsers.
// No dependencies. Run:  node server.js   (optional: PORT=9000 node server.js)
'use strict';
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto'),os=require('os');
const PORT=+process.env.PORT||8080;
const PAGES={'/':'index.html','/index.html':'index.html','/slots.html':'slots.html'}; // the only files served

const server=http.createServer((req,res)=>{
  const u=req.url.split('?')[0],file=PAGES[u];
  if(!file){res.writeHead(404,{'Content-Type':'text/plain'});return res.end('Not found');}
  fs.readFile(path.join(__dirname,file),(err,data)=>{
    if(err){res.writeHead(500);return res.end(file+' missing');}
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});res.end(data);
  });
});

function lanAddrs(){
  const out=[];
  for(const list of Object.values(os.networkInterfaces()))for(const a of list||[])
    if(a.family==='IPv4'&&!a.internal)out.push(`http://${a.address}:${PORT}`);
  return out;
}

// ---- minimal WebSocket (RFC 6455, text frames only) ----
function frame(str){
  const b=Buffer.from(str);let h;
  if(b.length<126)h=Buffer.from([0x81,b.length]);
  else if(b.length<65536){h=Buffer.alloc(4);h[0]=0x81;h[1]=126;h.writeUInt16BE(b.length,2);}
  else{h=Buffer.alloc(10);h[0]=0x81;h[1]=127;h.writeBigUInt64BE(BigInt(b.length),2);}
  return Buffer.concat([h,b]);
}
const clients=new Map();let nextId=1,hostId=null,started=false;
let log=[],startSeats=[],startSeed=0,adminSeatId=null;const taken=new Set(); // game history so late joiners can catch up, and seats used this game
const PREF=[0,3,2,4,1,5];
const seatOwner=new Map(),emptied=new Set(); // seat -> {name,admin}; seats whose player disconnected (they can reclaim them)
const fx={deck:null,style:null,auto:undefined};
const chatLog=[]; // recent chat, sent to anyone who joins
function sysChat(text){const m={t:'chat',sys:true,text,ts:Date.now()};chatLog.push(m);if(chatLog.length>60)chatLog.shift();bcast(m);} // dealer (host) choices: deck style, shuffle style, auto-shuffle

function send(c,m){if(!c.sock.destroyed)c.sock.write(frame(JSON.stringify(m)));}
function bcast(m){const f=frame(JSON.stringify(m));for(const c of clients.values())if(c.name&&!c.sock.destroyed)c.sock.write(f);}
// The admin is whoever plays on the server computer itself (localhost). Only the admin starts games and deals.
const isLocal=a=>a==='127.0.0.1'||a==='::1'||a==='::ffff:127.0.0.1';
const admin=()=>named().find(c=>c.admin)||null;
const named=()=>[...clients.values()].filter(c=>c.name);
function lobby(){
  const players=named().map(c=>({id:c.id,name:c.name}));const addrs=lanAddrs();
  const adminIn=named().some(c=>c.admin);
  for(const c of clients.values())if(c.name)send(c,{t:'lobby',you:c.id,players,hostId,started,addrs,admin:c.admin,adminIn,adminId:admin()?.id??null});
}
// ---- shared casino games: the server runs the rounds and puts every result into the ordered game stream ----
const RG={roulette:{type:'roulette',bet:20000,spin:7000},roulette2:{type:'roulette',bet:20000,spin:7000},wheel:{type:'wheel',bet:20000,spin:7000},dice:{type:'dice',bet:18000,spin:5000},dice2:{type:'dice',bet:18000,spin:5000},roulette3:{type:'roulette',bet:20000,spin:7000},dice3:{type:'dice',bet:18000,spin:5000},dice4:{type:'dice',bet:18000,spin:5000},vipa:{type:'roulette',bet:20000,spin:7000,manual:1},vipb:{type:'roulette',bet:20000,spin:7000,manual:1},vipc:{type:'roulette',bet:20000,spin:7000,manual:1},vipd:{type:'roulette',bet:20000,spin:7000,manual:1},vipe:{type:'roulette',bet:20000,spin:7000,manual:1}};
const rgs={};
function rgRoll(g){g=RG[g].type;if(g==='roulette')return Math.floor(Math.random()*37);if(g==='wheel')return Math.floor(Math.random()*54);return[0,0,0].map(()=>1+Math.floor(Math.random()*6));}
const gsMsg=g=>{const s=rgs[g];return{t:'gs',game:g,round:s.round,phase:s.phase,left:Math.max(0,s.ends-Date.now()),res:s.phase==='spin'?s.res:undefined};};
function rgCycle(g){const s=rgs[g]||(rgs[g]={round:0});
  s.round++;s.phase='bet';s.nb=0;s.res=null;s.ends=Date.now()+(RG[g].manual?864e5:RG[g].bet);bcast(gsMsg(g));
  if(!RG[g].manual)setTimeout(()=>rgSpin(g),RG[g].bet);}
// manual tables (VIP rooms) spin when a player presses Spin
function rgSpin(g){const s=rgs[g];if(s.phase!=='bet')return;s.phase='spin';s.res=rgRoll(g);s.ends=Date.now()+RG[g].spin;bcast(gsMsg(g));
  setTimeout(()=>{if(started&&s.nb>0){const out={t:'gift',g:{op:'res',game:g,round:s.round,res:s.res}};log.push(out);bcast(out);}rgCycle(g);},RG[g].spin);}
let rgDelay=0;for(const g in RG){setTimeout(()=>rgCycle(g),rgDelay);rgDelay+=4500;}
const SEATMAP={1:[0],2:[0,3],3:[0,2,4],4:[0,1,3,4],5:[0,1,2,3,4],6:[0,1,2,3,4,5]};

function onMsg(c,m){
  if(m.t==='hello')setTimeout(()=>{for(const g in rgs)send(c,gsMsg(g));},300);
  if(m.t==='hello'){
    const isNew=!c.name;
    const name=String(m.name||'Player').replace(/[<>&"]/g,'').trim().slice(0,16)||'Player';
    if(!c.name&&started){ // one room: late joiners watch now and are dealt in at the next hand
      c.name=name;c.spect=true;if(c.admin){hostId=c.id;bcast({t:'left',seat:null,hostId});} // the admin is always the dealer
      if(c.admin)adminSeatId=c.id; // the admin is back: the D chip follows them once they are dealt in
      send(c,{t:'start',seed:startSeed,fx,seats:startSeats,spectate:true,log,you:c.id,hostId,admin:c.admin,adminId:adminSeatId,away:[...emptied]});
      send(c,{t:'chatlog',msgs:chatLog});sysChat(`${name} joined`);
      console.log(`${name} is watching, joins next hand`);return;
    }
    if(!c.name){
      if(named().length>=6){send(c,{t:'busy',msg:'The table is full (6 players).'});return;}
    }
    const old=c.name;c.name=name;if(c.admin)hostId=c.id;lobby();
    if(isNew){send(c,{t:'chatlog',msgs:chatLog});sysChat(`${name} joined`);}else if(old!==name)sysChat(`${old} is now ${name}`);
  }else if(m.t==='start'){
    if(!c.admin||c.id!==hostId||started||named().length<2)return;
    const ps=named();const seats=SEATMAP[ps.length];started=true;
    const seed=crypto.randomInt(1,2**31-1);
    ps.forEach((p,i)=>p.seat=seats[i]);
    log=[];taken.clear();seats.forEach(x=>taken.add(x));seatOwner.clear();emptied.clear();ps.forEach(p=>seatOwner.set(p.seat,{name:p.name,admin:p.admin}));startSeed=seed;startSeats=ps.map(p=>({id:p.id,name:p.name,seat:p.seat}));
    adminSeatId=admin()?.id??null;
    bcast({t:'start',seed,fx,seats:startSeats,adminId:adminSeatId});
    console.log(`Game started: ${ps.map(p=>p.name).join(', ')}`);
  }else if(m.t==='act'){
    if(!started)return; // the dealer may be watching (seatless) after a reload: their auto/shuffle acts must still go through
    const turn=m.turn|0,seat=m.seat|0;
    let out;
    if(m.auto){if(c.id!==hostId)return;out={t:'act',turn,seat,auto:true};}
    else if(seat===-1){if(c.id!==hostId)return; // dealer's shuffle choice starts each hand: seat anyone who is waiting
      const joins=[];for(const w of named())if(w.spect&&w.seat==null){
        // a returning player takes back their own seat (and chips) instead of getting a second one
        const back=[...emptied].find(x=>{const o=seatOwner.get(x);return o&&((w.admin&&o.admin)||o.name===w.name);});
        if(back!==undefined){emptied.delete(back);w.seat=back;w.spect=false;seatOwner.set(back,{name:w.name,admin:w.admin});joins.push({id:w.id,name:w.name,seat:back,rejoin:true});continue;}
        const s=PREF.find(x=>!taken.has(x));if(s===undefined)continue;taken.add(s);w.seat=s;w.spect=false;seatOwner.set(s,{name:w.name,admin:w.admin});joins.push({id:w.id,name:w.name,seat:s});}
      if(joins.length)console.log('Dealt in: '+joins.map(j=>j.name).join(', '));
      out={t:'act',turn,seat,a:m.a,joins};}
    else{if(c.seat==null||seat!==c.seat)return;out={t:'act',turn,seat,a:m.a};}
    log.push(out);bcast(out);
  }else if(m.t==='fx'){
    if(c.id!==hostId)return; // only the dealer (host) controls the deck
    const out={t:'fx'};
    if(typeof m.deck==='string'&&/^[a-z]{1,12}$/.test(m.deck))fx.deck=out.deck=m.deck;
    if(typeof m.style==='string'&&/^[a-z]{1,12}$/.test(m.style))fx.style=out.style=m.style;
    if(typeof m.auto==='boolean')fx.auto=out.auto=m.auto;
    if(typeof m.map==='string'&&/^[a-z]{1,12}$/.test(m.map))fx.map=out.map=m.map;
    if(typeof m.shuffle==='string'&&/^[a-z]{1,12}$/.test(m.shuffle))out.shuffle=m.shuffle;
    if(started)bcast(out);else send(c,out);
  }else if(m.t==='gift'){
    // relayed straight away in the same ordered stream as the actions, so every client applies it at the same point in the game
    if(!started)return;
    const now=Date.now();c.giftTs=(c.giftTs||[]).filter(t=>now-t<5000);if(c.giftTs.length>=20)return;c.giftTs.push(now);
    let g;const to=m.to|0;
    if(typeof m.op==='string'){ // lounge: buy/sell items, order drinks, blackjack/slots results, take a break, walk somewhere
      if(c.seat==null||!['buy','sell','drink','game','rest','go','bet','vip','vpk'].includes(m.op))return;g={from:c.seat,op:m.op};
      if(m.item!=null){if(typeof m.item!=='string'||!/^[a-z]{1,12}$/.test(m.item))return;g.item=m.item;}
      if(m.op==='game'){const d=Math.round(+m.delta);if(!Number.isFinite(d)||Math.abs(d)>1e8)return;g.delta=d;g.game=['slots','bj','ch'].includes(m.game)?m.game:'bj';}
      if(m.op==='rest')g.on=!!m.on;
      if(m.op==='go'){if(typeof m.spot!=='string'||!/^[a-z]{1,8}$/.test(m.spot))return;g.spot=m.spot;if(Number.isInteger(m.idx)&&m.idx>=0&&m.idx<300)g.idx=m.idx;}
      if(m.op==='vpk'){if(!Number.isInteger(m.room)||m.room<0||m.room>4||!['deal','act','tout'].includes(m.a))return;g.room=m.room;g.a=m.a;
        if(m.a!=='deal'){if(!Number.isInteger(m.k)||m.k<0||m.k>5||!Number.isInteger(m.hn))return;g.k=m.k;g.hn=m.hn;}
        if(m.a==='act'){if(!['fold','check','call','raise'].includes(m.kind))return;g.kind=m.kind;if(m.kind==='raise'){const a=Math.floor(+m.amt);if(!(a>0&&a<=1e10))return;g.amt=a;}}}
      if(m.op==='vip'){if(!Number.isInteger(m.room)||m.room<0||m.room>4)return;g.room=m.room;g.on=!!m.on;if(m.join)g.join=true;if(m.h!==undefined){if(!Number.isInteger(m.h)||m.h<0||m.h>0xffffffff)return;g.h=m.h;}}
      if(m.op==='bet'){const s=rgs[m.game];const amt=Math.floor(+m.amt);
        if(!s||s.phase!=='bet'||m.round!==s.round||typeof m.kind!=='string'||!/^[a-z0-9]{1,8}$/.test(m.kind)||!(amt>0&&amt<=1e8))return;
        Object.assign(g,{game:m.game,round:s.round,kind:m.kind,amt});s.nb++;}
    }
    else if(to<0||to>5)return;
    else if(m.amt!=null){if(!c.admin)return;const amt=Math.max(0,Math.min(1e7,m.amt|0));if(!amt)return;g={grant:true,to,amt};} // only the admin can create chips
    else{if(c.seat==null||to===c.seat||typeof m.item!=='string'||!/^[a-z]{1,12}$/.test(m.item))return;g={from:c.seat,to,item:m.item};}
    const out={t:'gift',g};log.push(out);bcast(out);
  }else if(m.t==='spin'){
    if(c.seat==null||!RG[m.game]||!RG[m.game].manual||!rgs[m.game])return;rgSpin(m.game);
  }else if(m.t==='ping'){
    if(typeof m.ts==='number')send(c,{t:'pong',ts:m.ts});
  }else if(m.t==='chat'){
    if(!c.name)return;
    const text=String(m.text||'').replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,200);if(!text)return;
    const now=Date.now();c.chatTs=(c.chatTs||[]).filter(x=>now-x<5000);
    if(c.chatTs.length>=5){send(c,{t:'chat',sys:true,text:'Slow down: max 5 messages in 5 seconds.',ts:now});return;}
    c.chatTs.push(now);
    const out={t:'chat',id:c.id,name:c.name,text,ts:now};chatLog.push(out);if(chatLog.length>60)chatLog.shift();bcast(out);
  }else if(m.t==='pos'){ // where someone is walking: relayed to the others, not kept
    if(!started||c.seat==null)return;const x=+m.x,z=+m.z,yaw=+m.yaw,y=Math.max(0,Math.min(6,+m.y||0));if(![x,z,yaw].every(Number.isFinite))return;
    const f=frame(JSON.stringify({t:'pos',seat:c.seat,x,y,z,yaw}));for(const o of clients.values())if(o!==c&&o.name&&!o.sock.destroyed)o.sock.write(f);
  }else if(m.t==='pose'){
    if(started&&c.seat!=null)bcast({t:'pose',seat:c.seat,hold:!!m.hold});
  }else if(m.t==='newTable'){
    if(!started||!c.admin)return;started=false;for(const x of clients.values()){x.seat=null;x.spect=false;}
    bcast({t:'reset'});if(!c.name)send(c,{t:'reset'});console.log('Table reset by a new player');
  }else if(m.t==='reset'){
    if(!started||!c.name||!(c.admin||c.seat!=null))return; // only players at the table (or the admin) can end the gamestarted=false;for(const x of clients.values()){x.seat=null;x.spect=false;}
    bcast({t:'reset'});console.log('Back to lobby');
  }
}

function drop(c){
  if(!clients.has(c.id))return;clients.delete(c.id);
  if(c.name)sysChat(`${c.name} left`);
  if(hostId===c.id){const a=admin();const n=started?named().find(x=>x.seat!=null):null;hostId=a?a.id:n?n.id:null;}
  if(!named().length){started=false;hostId=null;}
  if(started&&![...clients.values()].some(x=>x.seat!=null)){started=false;console.log('Everyone left, table is open again');}
  if(started&&c.seat!=null){emptied.add(c.seat);bcast({t:'left',seat:c.seat,hostId});console.log(`${c.name} left (seat ${c.seat}, sits out)`);}
  else{if(hostId!==null)bcast({t:'left',seat:null,hostId});lobby();}
}

setInterval(()=>{
  const now=Date.now();
  for(const c of clients.values()){
    if(now-c.seen>20000){c.sock.destroy();drop(c);continue;}
    if(!c.sock.destroyed)c.sock.write(Buffer.from([0x89,0]));
  }
},5000);

server.on('upgrade',(req,sock)=>{
  if(req.url.split('?')[0]!=='/ws'||!req.headers['sec-websocket-key']){sock.destroy();return;}
  // only pages served by this server may connect: otherwise any website open on the server computer could join as the admin
  const origin=req.headers.origin;
  if(origin){let ok=false;try{ok=new URL(origin).host===req.headers.host;}catch{}if(!ok){sock.destroy();return;}}
  const accept=crypto.createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
  sock.setNoDelay(true);
  const c={id:nextId++,sock,name:null,seat:null,seen:Date.now(),admin:isLocal(sock.remoteAddress)};clients.set(c.id,c);
  let buf=Buffer.alloc(0);
  sock.on('data',d=>{
    c.seen=Date.now();buf=Buffer.concat([buf,d]);
    while(buf.length>=2){
      const op=buf[0]&15,masked=buf[1]&128;let len=buf[1]&127,off=2;
      if(len===126){if(buf.length<4)return;len=buf.readUInt16BE(2);off=4;}
      else if(len===127){if(buf.length<10)return;len=Number(buf.readBigUInt64BE(2));off=10;}
      if(len>65536||!masked){sock.destroy();return;} // browsers always mask their frames (RFC 6455 5.1)
      const mk=off;if(masked)off+=4;
      if(buf.length<off+len)return;
      const pl=Buffer.from(buf.subarray(off,off+len));
      if(masked)for(let i=0;i<pl.length;i++)pl[i]^=buf[mk+(i&3)];
      buf=buf.subarray(off+len);
      if(op===8){sock.end();return;}
      if(op===9){sock.write(Buffer.concat([Buffer.from([0x8a,pl.length]),pl]));continue;}
      if(op===1){let m;try{m=JSON.parse(pl.toString('utf8'));}catch{continue;}if(m&&typeof m==='object')onMsg(c,m);}
    }
  });
  sock.on('close',()=>drop(c));sock.on('error',()=>drop(c));
});

server.listen(PORT,'0.0.0.0',()=>{
  console.log(`Voxel Hold'em server running.\n  This computer:  http://localhost:${PORT}`);
  for(const a of lanAddrs())console.log(`  Friends (LAN): ${a}`);
  console.log('Open the address, choose "Play with friends (LAN)". Ctrl+C to stop.');
});
