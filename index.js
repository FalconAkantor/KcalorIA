// index.js
// ============================================================================
// BOT WhatsApp • Análisis Nutricional por foto (+texto opcional) + PDF
// Comandos: !comida | !comida editar | !comida ver | !comida borrar <n>
//           !resumen hoy|semana | !ayuda
// Requisitos: Node 18+, whatsapp-web.js, pdfkit, dotenv, qrcode-terminal
// ============================================================================

/* =========================
 * 0) CONFIG
 * ========================= */
try { require("dotenv").config(); } catch(_) {}
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "OpenIA Hardcodeada"; // pon tu API key en .env
const OPENAI_MODEL_VISION = process.env.OPENAI_MODEL_VISION || "gpt-4o";

// Marca/estilo PDF
const BRAND = {
  name: "KcalorIA",
  primary: "#0B6E4F",
  primaryDark: "#094F39",
  accent: "#FFB703",
  bgLight: "#F5F7FA",
  text: "#111",
  subtext: "#555",
};

// Paths
const DATA_DIR = "./data";

/* =========================
 * 1) IMPORTS
 * ========================= */
const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");
const qrcode = require("qrcode-terminal");
const fs = require("fs");
const path = require("path");
const PDFDocument = require("pdfkit");

// Polyfill fetch si Node < 18
if (typeof fetch === "undefined") {
  global.fetch = (...args) => import("node-fetch").then(({ default: f }) => f(...args));
}

/* =========================
 * 2) FS / JSON
 * ========================= */
function ensureDir(p){ if(!fs.existsSync(p)) fs.mkdirSync(p,{recursive:true}); }
ensureDir(DATA_DIR);

function loadJsonSafe(file, fallback){
  try { if(!fs.existsSync(file)) return fallback; return JSON.parse(fs.readFileSync(file,"utf-8")); }
  catch { return fallback; }
}
function saveJson(file,obj){ fs.writeFileSync(file, JSON.stringify(obj,null,2)); }

function userFile(chatId){ return path.join(DATA_DIR, `${chatId}.json`); }
function defaultUser(chatId){
  return {
    id: chatId,
    perfil: { nombre:null, objetivo:"equilibrio", peso_kg:null, kcal_objetivo:null },
    registros: { comidas:[], peso:[] },
  };
}
function userLoad(chatId){ return loadJsonSafe(userFile(chatId), defaultUser(chatId)); }
function userSave(chatId,obj){ saveJson(userFile(chatId), obj); }

/* =========================
 * 3) MINI-UTILS
 * ========================= */
const nowStr=()=>new Date().toISOString().replace("T"," ").slice(0,19);
const shortDate=(d=new Date())=>d.toISOString().slice(0,10);
function asciiBar(v,max,w=20){ if(!isFinite(v)||!isFinite(max)||max<=0) return "["+"-".repeat(w)+"]"; const n=Math.min(w,Math.round((v/max)*w)); return "["+"#".repeat(n)+"-".repeat(w-n)+"]"; }
function kcalOfDaySum(reg,dateStr){ const items=(reg.comidas||[]).filter(x=>x.fecha===dateStr); const total=items.reduce((s,x)=>s+(x.estimacion?.totales?.kcal||x.estimacion?.kcal||0),0); return {total,items}; }

/* =========================
 * 4) OPENAI (visión + texto)
 * ========================= */
async function analyzeMealVisionAndText(imageDataUrl, userText=""){
  if(!OPENAI_API_KEY) throw new Error("Configura OPENAI_API_KEY en .env");

  const schemaHint = `
Devuelve SOLO JSON con esta forma:
{
 "plato": string,
 "racion": [
   { "alimento": string, "gramos": number, "metodo": string, "kcal": number,
     "macros": {"proteina": number, "carbohidratos": number, "grasas": number, "fibra": number}
   }
 ],
 "totales": { "kcal": number, "proteina": number, "carbohidratos": number, "grasas": number, "fibra": number },
 "confianza": "alta"|"media"|"baja",
 "comentarios": [string]
}
- Usa el TEXTO del usuario como verdad sobre *gramos* y *método* si es razonable.
- Si falta algún dato, estima conservador.
- Asegúrate de que sum(racion.kcal) ≈ totales.kcal y sumas de macros.
- UNIDADES: gramos y kcal.
`;

  const body = {
    model: OPENAI_MODEL_VISION,
    temperature: 0.2,
    response_format: { type: "json_object" },
    messages: [{
      role:"user",
      content:[
        {type:"text", text:`Analiza la comida de la imagen + texto del usuario.\n${schemaHint}\n\nTexto del usuario:\n${userText || "(sin texto)"}\n`},
        {type:"image_url", image_url:{url:imageDataUrl}}
      ]
    }]
  };

  const res = await fetch("https://api.openai.com/v1/chat/completions",{
    method:"POST",
    headers:{ Authorization:`Bearer ${OPENAI_API_KEY}`, "Content-Type":"application/json" },
    body: JSON.stringify(body)
  });
  if(!res.ok) throw new Error(`OpenAI vision ${res.status} ${await res.text()}`);
  const j=await res.json();
  return j?.choices?.[0]?.message?.content?.trim()||"";
}

/* =========================
 * 5) Scoring simple de comida
 * ========================= */
function computeMealScore(user, estimacion){
  const tot=estimacion?.totales||{};
  const kcal=tot.kcal||0, p=tot.proteina||0, c=tot.carbohidratos||0, g=tot.grasas||0, fibra=tot.fibra||0;
  let score=100;

  const daily = user?.perfil?.kcal_objetivo || 2000;
  const targetPerMeal = daily / 3;
  const dev = Math.abs(kcal - targetPerMeal) / targetPerMeal;
  if (dev > 0.15) score -= Math.min(25, Math.round((dev-0.15)*100));

  const weight = user?.perfil?.peso_kg || 70;
  const minProtPerMeal = weight*0.26;
  if (p < minProtPerMeal*0.8) score -= 20;
  else if (p < minProtPerMeal) score -= 10;

  const kcalFrom = (xP,xC,xG)=>xP*4+xC*4+xG*9;
  const totalK = kcalFrom(p,c,g)||1;
  const fatShare = (g*9)/totalK;
  if (fatShare > 0.40) score -= 10;
  if (fatShare < 0.15) score -= 5;

  if (fibra < 6) score -= 5;

  score = Math.max(0, Math.min(100, Math.round(score)));
  return { score, targetPerMeal: Math.round(targetPerMeal) };
}

/* =========================
 * 6) PDF helpers (bonito y estable)
 * ========================= */
function dataUrlToBuffer(dataUrl){
  const m = /^data:(.+);base64,(.*)$/.exec(dataUrl||"");
  if(!m) return null;
  return Buffer.from(m[2], "base64");
}
function header(doc, subtitle){
  doc.save();
  doc.rect(0,0,doc.page.width,80).fill(BRAND.primary);
  doc.fillColor("#fff").fontSize(20).text(BRAND.name, 48, 24, {width: doc.page.width-96});
  doc.fontSize(11).fillColor("#E6FFF4").text(subtitle, 48, 52, {width: doc.page.width-96});
  doc.restore();
  doc.moveDown(2);
}
function chip(doc, text, x, y, color=BRAND.accent, size="md"){
  const h   = size==="lg" ? 22 : 18;
  const r   = size==="lg" ? 10 : 8;
  const pad = size==="lg" ? 8  : 6;
  const fs  = size==="lg" ? 12 : 10;
  const minW = size==="lg" ? 100 : 68;
  const w    = Math.max(minW, Math.ceil(doc.widthOfString(text))+pad*2+6);

  doc.save();
  doc.roundedRect(x, y, w, h, r).fill(color);
  doc.fillColor("#111").fontSize(fs)
     .text(text, x+pad, y + Math.round((h-fs)/2)-1, { width: w-pad*2, lineBreak:false });
  doc.restore();
  return { w, h };
}
function sectionTitle(doc, title, x=48, width=null){
  const W = width ?? (doc.page.width - 96);
  doc.moveDown(0.6);
  doc.fillColor(BRAND.primaryDark).fontSize(16).text(title, x, doc.y, { width: W });
  const yLine = doc.y+3;
  doc.moveTo(48, yLine).lineTo(doc.page.width-48, yLine).strokeColor(BRAND.primary).lineWidth(2).stroke();
  doc.moveDown(0.6);
}
function table(doc, rows, opts={}){
  const { colWidths=[], headers=[], align=[], padX=6 } = opts;
  const marginL=48, marginR=48, x0=marginL;
  const availW = doc.page.width - marginL - marginR;
  const lineH  = 16;
  const bottom = doc.page.height - 72;
  let widths = colWidths.length? colWidths.slice()
    : new Array((rows[0]||[]).length || headers.length || 1).fill(Math.floor(availW/((rows[0]||headers).length||1)));
  const sum = widths.reduce((a,b)=>a+b,0)||availW;
  if(sum!==availW){
    const k = availW/sum;
    widths = widths.map(w=>Math.floor(w*k));
    const diff = availW - widths.reduce((a,b)=>a+b,0);
    if(diff) widths[widths.length-1]+=diff;
  }
  function drawHeader(y){
    doc.save();
    doc.fillColor("#fff").rect(x0,y,availW,lineH).fill(BRAND.primary);
    let x=x0;
    headers.forEach((h,i)=>{
      doc.fillColor("#fff").fontSize(10).text(h,x+padX,y+3,{width:widths[i]-padX*2,height:lineH-4,ellipsis:true,align:(align[i]||"left")});
      x+=widths[i];
    });
    doc.restore();
  }
  let y=doc.y+6;
  if(headers.length){ if(y+lineH>bottom){doc.addPage(); y=48;} drawHeader(y); y+=lineH; }
  for(let ri=0; ri<rows.length; ri++){
    if(y+lineH>bottom){ doc.addPage(); y=48; if(headers.length){ drawHeader(y); y+=lineH; } }
    if(ri%2===0){ doc.save(); doc.fillColor(BRAND.bgLight).rect(x0,y,availW,lineH).fill(); doc.restore(); }
    let x=x0;
    (rows[ri]||[]).forEach((cell, ci)=>{
      const isNum = typeof cell === "number" || /(?:^|\s)[\d.,]+(?:g|kg|kcal|%)?$/.test(String(cell));
      const a = align[ci] || (isNum ? "right" : "left");
      doc.fillColor(BRAND.text).fontSize(10).text(String(cell ?? "—"), x+padX, y+3, {width:widths[ci]-padX*2,height:lineH-4,ellipsis:true,align:a});
      x+=widths[ci];
    });
    y+=lineH;
  }
  doc.y = y+6;
}
function addPageIfNeeded(doc, needed=120){
  const bottom = doc.page.height - 72;
  if(doc.y + needed > bottom) doc.addPage();
}

// % de macros por APORTACIÓN CALÓRICA (4/4/9)
function macroPercentsFromGrams({proteina=0, carbohidratos=0, grasas=0}){
  const kcal = proteina*4 + carbohidratos*4 + grasas*9;
  if(kcal<=0) return {p:0,c:0,g:0};
  const p=(proteina*4/kcal)*100, c=(carbohidratos*4/kcal)*100, g=(grasas*9/kcal)*100;
  const k=100/(p+c+g); return {p:p*k, c:c*k, g:g*k};
}

/* ======== GRÁFICA DE BARRAS (sustituye al rosco) ======== */
function macrosBars(doc, x, y, w, h, perc, tot){
  const prevX = doc.x, prevY = doc.y; // no ensuciar cursor

  // marco + rejilla
  doc.save();
  doc.lineWidth(1).strokeColor("#D1D5DB").rect(x, y, w, h).stroke();
  for(let i=1;i<5;i++){
    const yy = y + h - (i/5)*h;
    doc.moveTo(x, yy).lineTo(x+w, yy).strokeColor("#E5E7EB").lineWidth(0.5).stroke();
  }
  doc.restore();

  const cats = [
    { key:"p", label:"Proteína", color:"#7AD3FF", pct: +perc.p||0, grams: Math.round(tot.proteina||0) },
    { key:"c", label:"Carbo",    color:"#FFD166", pct: +perc.c||0, grams: Math.round(tot.carbohidratos||0) },
    { key:"g", label:"Grasas",   color:"#EF476F", pct: +perc.g||0, grams: Math.round(tot.grasas||0) },
  ];

  const padX = 20;
  const innerW = w - padX*2;
  const minBarW = 44;                         // evitar cortes de texto
  let barW = Math.floor(innerW / (cats.length*2));
  barW = Math.max(minBarW, barW);
  const totalBarsW = cats.length*barW;
  const gap  = Math.max(24, Math.floor((innerW - totalBarsW)/(cats.length-1 || 1)));

  let px = x + padX + Math.max(0, Math.floor((innerW - (totalBarsW + gap*(cats.length-1)))/2));

  cats.forEach(c=>{
    const hBar = Math.max(0, Math.min(h, Math.round(h*(c.pct/100))));
    const bx = px, by = y + (h - hBar);

    doc.save().fillColor(c.color).rect(bx, by, barW, hBar).fill().restore();

    // % arriba de la barra
    doc.fillColor(BRAND.text).fontSize(10)
       .text(`${Math.round(c.pct)}%`, bx, by - 14, { width: barW, align:"center", lineBreak:false });

    // etiquetas y gramos debajo (sin saltos raros)
    doc.fillColor(BRAND.text).fontSize(10)
       .text(c.label, bx, y + h + 4, { width: barW, align:"center", lineBreak:false });
    doc.fillColor(BRAND.subtext).fontSize(9)
       .text(`${c.grams} g`, bx, y + h + 18, { width: barW, align:"center", lineBreak:false });

    px += barW + gap;
  });

  // restaurar cursor
  doc.x = prevX; doc.y = prevY;

  return y + h + 36; // devuelve el "bottom" consumido
}

/* =========================
 * 7) PDF de COMIDA
 * ========================= */
function pdfMealPath(chatId, ts){ return path.join(DATA_DIR, `${chatId}_comida_${ts}.pdf`); }

// Ficha de comida
function renderMealPdf(user, meal, outPath){
  const doc = new PDFDocument({ size:"A4", margin:48 });
  const stream = fs.createWriteStream(outPath);
  doc.pipe(stream);

  const PAGE_LEFT=48, PAGE_RIGHT=doc.page.width-48, CONTENT_W=PAGE_RIGHT-PAGE_LEFT;

  header(doc, `Ficha de comida • ${new Date(meal.ts).toLocaleString()}`);

  const title = meal.estimacion?.plato || "Comida";
  doc.fillColor(BRAND.text).fontSize(24).text(title, PAGE_LEFT, doc.y, { width: CONTENT_W });
  doc.moveDown(0.5);

  // Chips de métricas (compactos y un pelín a la izquierda)
  const tot = meal.estimacion?.totales || {};
  const kcal = Math.round(tot.kcal||0);
  let chipX = PAGE_LEFT - 4;
  const chipY = doc.y;
  const addChip = (t,c)=>{ const {w}=chip(doc, t, chipX, chipY, c); chipX += w + 8; };

  const healthColor = meal.score>=80 ? "#C6F6D5" : meal.score>=60 ? "#FEEBC8" : "#FED7D7";
  addChip(`Saludable: ${meal.score}/100`, healthColor);
  addChip(`Kcal: ${kcal}`, BRAND.accent);
  addChip(`Prot: ${Math.round(tot.proteina||0)}g`, BRAND.accent);
  addChip(`Carb: ${Math.round(tot.carbohidratos||0)}g`, BRAND.accent);
  addChip(`Grasa: ${Math.round(tot.grasas||0)}g`, BRAND.accent);

  doc.moveDown(1.2);
  const startY = doc.y;

  // 2 columnas: Foto (izq) + Barras (der)
  const colGap=28, colLw=270, colRx=PAGE_LEFT+colLw+colGap, colRw=PAGE_RIGHT-colRx;
  const imgMaxH=230;
  let imgBottom=startY;

  const buf = meal.imageDataUrl ? dataUrlToBuffer(meal.imageDataUrl) : null;
  if(buf){
    try{
      doc.image(buf, PAGE_LEFT, startY, { width: colLw, height: imgMaxH, fit: [colLw, imgMaxH] });
      imgBottom = startY + imgMaxH;
    }catch(_){}
  }

  // barras en vez de rosco
  const perc = macroPercentsFromGrams({
    proteina: tot.proteina||0, carbohidratos: tot.carbohidratos||0, grasas: tot.grasas||0
  });

  const barsW = Math.min(colRw, 360);
  const barsH = 180;
  const barsX = colRx + Math.max(0, Math.floor((colRw - barsW)/2));
  const barsY = startY + 8;
  const chartBottom = macrosBars(doc, barsX, barsY, barsW, barsH, perc, tot);

  const blockBottom = Math.max(imgBottom, chartBottom);
  doc.y = blockBottom + 16;

  // Ingredientes
  sectionTitle(doc, "Ingredientes y cantidades", PAGE_LEFT, CONTENT_W);
  const rows = (meal.estimacion?.racion||[]).map(it=>[
    it.alimento||"—",
    `${Math.round(it.gramos||0)} g`,
    it.metodo||"—",
    `${Math.round(it.kcal||0)} kcal`,
    `${Math.round(it.macros?.proteina||0)} g P`,
    `${Math.round(it.macros?.carbohidratos||0)} g C`,
    `${Math.round(it.macros?.grasas||0)} g G`,
  ]);
  table(doc, rows, {
    headers:["Alimento","Cantidad","Método","Energía","Prot.","Carb.","Grasa"],
    colWidths:[170,70,130,80,60,60,60],
    align:["left","right","left","right","right","right","right"]
  });

  // Recomendaciones
  const comentarios = meal.estimacion?.comentarios || [];
  if(comentarios.length){
    addPageIfNeeded(doc, 60 + comentarios.length*16);
    doc.moveDown(0.4);
    doc.save();
    const boxY = doc.y;
    doc.roundedRect(PAGE_LEFT, boxY, CONTENT_W, 22 + comentarios.length*14, 8).fill("#F4FBF6");
    doc.restore();
    doc.fillColor(BRAND.primaryDark).fontSize(13).text("Recomendaciones", PAGE_LEFT+12, boxY+8, { width: CONTENT_W-24 });
    doc.fillColor(BRAND.text).fontSize(11).text(comentarios.map(c=>"• "+c).join("\n"), PAGE_LEFT+12, doc.y+2, { width: CONTENT_W-24 });
  }

  // Footer
  doc.fillColor(BRAND.subtext).fontSize(9)
     .text(`${BRAND.name} • ${new Date().toLocaleDateString()}`, PAGE_LEFT, doc.page.height-60, { width: CONTENT_W });

  doc.end();
  return new Promise(res=>stream.on("finish",res));
}

/* =========================
 * 8) BOT
 * ========================= */
const client=new Client({
  authStrategy:new LocalAuth({dataPath:"./.wwebjs_nutri"}),
  puppeteer:{ headless:true, args:["--no-sandbox","--disable-setuid-sandbox","--disable-dev-shm-usage"] }
});
client.on("qr",(qr)=>{ console.log("Escanea este QR:"); qrcode.generate(qr,{small:true}); });
client.on("ready",()=>console.log(`[${nowStr()}] ✅ Bot listo.`));
client.on("auth_failure",(m)=>console.error("Auth failure:",m));
client.on("disconnected",(r)=>console.warn("Disconnected:",r));

/* =========================
 * 9) HELP
 * ========================= */
async function sendHelp(chatId){
  const txt = `🥗 *Análisis Nutricional*

Comandos:
• *!comida*  → envíame una *foto* de tu comida (luego puedes detallar gramos/método)
• *!comida editar* → reanaliza la *última* comida con nuevos datos (texto)
• *!comida ver* → lista de comidas *de hoy*
• *!comida borrar <n>* → borra la comida n de la lista de *hoy*
• *!resumen hoy|semana* → total kcal y últimas comidas
• *!ayuda* → este mensaje`;
  await client.sendMessage(chatId, txt);
}

/* =========================
 * 10) FLOWS + HANDLERS
 * ========================= */
const pendingFlows = new Map(); // chatId -> {phase, imageDataUrl, ts}
const editFlows    = new Map(); // chatId -> {baseRec}

const handlers = {
  // Inicia flujo foto
  async comida(msg){
    const chatId=msg.from;
    pendingFlows.set(chatId,{ phase:"await_image", ts:Date.now() });
    await msg.reply("📷 Envíame *una foto* clara de tu comida. Después podrás añadir *gramos/método* para afinar.");
  },

  // Reanaliza última con texto
  async "comida editar"(msg){
    const chatId=msg.from; const u=userLoad(chatId);
    const last = [...(u.registros?.comidas||[])].pop();
    if(!last || !last.imageDataUrl) return await msg.reply("No encontré una comida previa con foto. Usa primero *!comida*.");
    editFlows.set(chatId,{ baseRec:last });
    await msg.reply("📝 Escribe *ingredientes con gramos* y *método de cocción* (ej: \"arroz 150g cocido, pollo 200g plancha, aceite 10g\").");
  },

  // Lista comidas hoy
  async "comida ver"(msg){
    const chatId=msg.from; const u=userLoad(chatId);
    const d=shortDate(); const items=(u.registros?.comidas||[]).filter(x=>x.fecha===d);
    if(!items.length) return msg.reply("Hoy no hay comidas registradas.");
    const lines = items.map((x,i)=>{
      const t=x.estimacion?.totales||{};
      return `*${i+1}.* ${x.estimacion?.plato||"Comida"} • ${Math.round(t.kcal||0)} kcal • ${new Date(x.ts).toLocaleTimeString()}`;
    });
    await msg.reply("🍽 *Comidas de hoy*\n" + lines.join("\n"));
  },

  // Borrar por índice de la lista de hoy
  async "comida borrar"(msg, args){
    const chatId=msg.from; const u=userLoad(chatId); const d=shortDate();
    const items=(u.registros?.comidas||[]).filter(x=>x.fecha===d);
    const n=parseInt(args[0],10);
    if(!items.length) return msg.reply("Hoy no hay comidas registradas.");
    if(!Number.isFinite(n) || n<1 || n>items.length) return msg.reply(`Uso: *!comida borrar <n>* (1-${items.length}). Primero mira *!comida ver*`);
    const target = items[n-1];
    u.registros.comidas = (u.registros.comidas||[]).filter(x=>x.ts!==target.ts);
    userSave(chatId,u);
    await msg.reply(`🗑️ Borrada la comida *${n}* de hoy.`);
  },

  // Resumen
  async resumen(msg,args){
    const chatId=msg.from; const tipo=(args[0]||"").toLowerCase(); const u=userLoad(chatId);
    if(tipo==="hoy"){
      const d=shortDate(); const {total,items}=kcalOfDaySum(u.registros,d);
      const target=u.perfil?.kcal_objetivo||2000; const bar=asciiBar(total,target);
      const lines=items.slice(-5).map(x=>`• ${x.estimacion?.plato||"comida"} ~ ${Math.round(x.estimacion?.totales?.kcal||x.estimacion?.kcal||0)} kcal (score ${x.score??"?"})`);
      await msg.reply(`🗓 *Hoy* (${d})\nKcal: ${Math.round(total)}/${target}\n${bar}\n${lines.length?lines.join("\n"):"(sin comidas registradas hoy)"}`);
    }else if(tipo==="semana"){
      const target=u.perfil?.kcal_objetivo||2000; let out="📅 *Resumen semanal*\n";
      for(let i=6;i>=0;i--){ const dt=new Date(); dt.setDate(dt.getDate()-i);
        const ds=dt.toISOString().slice(0,10); const {total}=kcalOfDaySum(u.registros,ds);
        out+=`${ds}  ${asciiBar(total,target)}  ${Math.round(total)} kcal\n`; }
      await msg.reply(out);
    }else{
      await msg.reply("Uso: *!resumen hoy* | *!resumen semana*");
    }
  },
};

/* =========================
 * 11) ROUTER + FLUJOS
 * ========================= */
function parseCommand(text){ const t=(text||"").trim(); if(!t.startsWith("!")) return null; const parts=t.split(/\s+/); const cmd=parts.shift().toLowerCase().slice(1); return {cmd,args:parts}; }

client.on("message", async (msg)=>{
  try{
    const chatId=msg.from;
    const body=(msg.body||"").trim();

    // Ayuda directa
    if(body==="!ayuda") return sendHelp(chatId);

    // Flujo !comida (foto -> opcional texto)
    const pf = pendingFlows.get(chatId);
    if(pf){
      if(pf.phase==="await_image"){
        if(msg.hasMedia){
          const media=await msg.downloadMedia();
          if(!media || !media.mimetype?.toLowerCase().startsWith("image/")){
            await msg.reply("Necesito *una imagen*. Vuelve a enviar la foto.");
            return;
          }
          const dataUrl=`data:${media.mimetype};base64,${media.data}`;
          pf.imageDataUrl=dataUrl; pf.phase="ask_details";
          await msg.reply("🧠 Foto recibida. ¿Quieres añadir *pesos/alimentos faltantes/método*?\nResponde *sí* para detallar, o *no* para analizar solo con la foto.");
          return;
        }
        return;
      }
      if(pf.phase==="ask_details"){
        const txt=body.toLowerCase();
        if(["si","sí","yes","ok","vale"].includes(txt)){
          pf.phase="await_text";
          await msg.reply("📝 Escribe ingredientes *con gramos* y *método*.\nEj.: \"arroz 150g cocido, pollo 200g plancha, aceite 10g\"");
          return;
        }
        if(["no","nop","n"].includes(txt)){
          pendingFlows.delete(chatId);
          await msg.reply("🔎 Analizando solo con la foto…");
          try{
            const raw = await analyzeMealVisionAndText(pf.imageDataUrl, "");
            let est=null; try{ est=JSON.parse(raw); }catch{ est=null; }
            if(!est) throw new Error("No se pudo parsear la respuesta.");
            const u=userLoad(chatId);
            const { score, targetPerMeal } = computeMealScore(u, est);
            const rec = { ts:Date.now(), fecha:shortDate(), estimacion:est, score, imageDataUrl: pf.imageDataUrl };
            u.registros.comidas.push(rec); userSave(chatId,u);

            // PDF
            const cardPath = pdfMealPath(chatId, rec.ts);
            await renderMealPdf(u, rec, cardPath);

            const t=est.totales||{};
            const kPerc=(t.proteina||0)*4 + (t.carbohidratos||0)*4 + (t.grasas||0)*9 || 1;
            const pp=Math.round((t.proteina*4/kPerc)*100), pc=Math.round((t.carbohidratos*4/kPerc)*100), pg=Math.round((t.grasas*9/kPerc)*100);
            const tips=(est.comentarios||[]).slice(0,2).map(x=>"• "+x).join("\n");
            await msg.reply(`✅ *Comida registrada*:
- Kcal: ${Math.round(t.kcal||0)} (objetivo ~${targetPerMeal})
- Prot/Carb/Grasa: ${Math.round(t.proteina||0)}g / ${Math.round(t.carbohidratos||0)}g / ${Math.round(t.grasas||0)}g
- Reparto macros: P ${pp}% • C ${pc}% • G ${pg}%
- Puntuación: *${score}/100*${tips?("\n"+tips):""}`);
            const media = MessageMedia.fromFilePath(cardPath);
            await client.sendMessage(chatId, media, { caption:"📄 Ficha de tu comida" });
            await msg.reply("¿Quieres *editar* ingredientes? Usa: *!comida editar*.");
          }catch(e){
            console.error(e);
            await msg.reply("⚠️ No pude analizar la comida. Repite *!comida*.");
          }
          return;
        }
        await msg.reply("Responde *sí* para detallar, o *no* para analizar solo la foto.");
        return;
      }
      if(pf.phase==="await_text"){
        const userText = body;
        pendingFlows.delete(chatId);
        await msg.reply("🔎 Procesando cantidades, cocción y macros…");
        try{
          const raw = await analyzeMealVisionAndText(pf.imageDataUrl, userText);
          let est=null; try{ est=JSON.parse(raw); }catch{ est=null; }
          if(!est) throw new Error("No se pudo parsear la respuesta.");

          const u=userLoad(chatId);
          const { score, targetPerMeal } = computeMealScore(u, est);
          const rec = { ts:Date.now(), fecha:shortDate(), estimacion:est, score, imageDataUrl: pf.imageDataUrl };
          u.registros.comidas.push(rec); userSave(chatId,u);

          const cardPath = pdfMealPath(chatId, rec.ts);
          await renderMealPdf(u, rec, cardPath);

          const t=est.totales||{};
          const kPerc=(t.proteina||0)*4 + (t.carbohidratos||0)*4 + (t.grasas||0)*9 || 1;
          const pp=Math.round((t.proteina*4/kPerc)*100), pc=Math.round((t.carbohidratos*4/kPerc)*100), pg=Math.round((t.grasas*9/kPerc)*100);
          const tips=(est.comentarios||[]).slice(0,2).map(x=>"• "+x).join("\n");
          await msg.reply(`✅ *Comida registrada*:
- Kcal: ${Math.round(t.kcal||0)} (objetivo ~${targetPerMeal})
- Prot/Carb/Grasa: ${Math.round(t.proteina||0)}g / ${Math.round(t.carbohidratos||0)}g / ${Math.round(t.grasas||0)}g
- Reparto macros: P ${pp}% • C ${pc}% • G ${pg}%
- Puntuación: *${score}/100*${tips?("\n"+tips):""}`);
          const media = MessageMedia.fromFilePath(cardPath);
          await client.sendMessage(chatId, media, { caption:"📄 Ficha de tu comida" });
        }catch(e){
          console.error(e);
          await msg.reply("⚠️ No pude analizar la comida. Repite *!comida* y detalla *gramos y cocción*.");
        }
        return;
      }
    }

    // Router básico
    const pc = parseCommand(body);
    if(!pc) return;

    const {cmd, args} = pc;
    if(cmd==="comida" && args[0]==="editar")  return handlers["comida editar"](msg,args.slice(1));
    if(cmd==="comida" && args[0]==="ver")     return handlers["comida ver"](msg,args.slice(1));
    if(cmd==="comida" && args[0]==="borrar")  return handlers["comida borrar"](msg,args.slice(1));
    if(cmd==="comida")                        return handlers.comida(msg,args);
    if(cmd==="resumen")                       return handlers.resumen(msg,args);
    if(cmd==="ayuda")                         return sendHelp(chatId);

    return sendHelp(chatId);

  }catch(e){
    console.error(`[${nowStr()}] Error onMessage:`, e);
  }
});

/* =========================
 * 12) START
 * ========================= */
(async()=>{
  if(!OPENAI_API_KEY) console.warn("⚠️ ATENCIÓN: no has puesto tu OPENAI_API_KEY.");
  await client.initialize();
})();
