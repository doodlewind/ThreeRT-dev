// The size of an element the HUD WebView has not measured, from its text and
// inline styles. The WebView reports boxes only for nodes it has drawn
// (document.ts). A page that builds a node, measures it and removes it in one tick
// (Unity-style layout groups size a label from an off-screen clone) gets this
// estimate. CSS letter-spacing, word-spacing and text-transform change the
// width a lot, so they are applied exactly. Glyph advances come from the native
// 2D canvas, which draws with the page's web fonts too (runtime/js/fonts.ts).

/** Width in px of `text` in a CSS `font` shorthand, without letter or word spacing. */
export type Measure=(font:string,text:string)=>number|undefined;

interface Inherited {
  size:number; family:string; weight:string; style:string;
  letter:number; word:number; transform:string; whiteSpace:string;
  line:{factor:number}|{px:number};
}

const root:Inherited={size:16,family:'sans-serif',weight:'400',style:'normal',letter:0,word:0,
  transform:'none',whiteSpace:'normal',line:{factor:1.2}};

const value=(el:any,key:string):string=>{
  const v=el?.style?.[key];
  return typeof v==='string'?v.trim():'';
};

// A CSS length against a font size. Percentages and unitless numbers are the
// caller's business.
function length(v:string,size:number):number|null{
  const m=/^(-?[\d.]+)(px|em|rem)?$/.exec(v);
  if(!m)return null;
  const n=parseFloat(m[1]);
  if(!Number.isFinite(n))return null;
  return m[2]==='em'?n*size:m[2]==='rem'?n*16:m[2]==='px'||n===0?n:null;
}

function fontSize(v:string,parent:number):number{
  if(!v)return parent;
  if(v.endsWith('%')){const n=parseFloat(v);return Number.isFinite(n)?parent*n/100:parent;}
  const px=length(v,parent);
  return px!==null&&px>0?px:parent;
}

// Computed values are resolved at the element that declares them, as CSS does:
// an em letter-spacing is fixed against that element's font size and inherited in px.
export function inherited(el:any):Inherited{
  const chain:any[]=[];
  for(let n=el;n&&n.nodeType===1;n=n.parentElement)chain.unshift(n);
  let s={...root};
  for(const n of chain){
    const size=fontSize(value(n,'fontSize'),s.size);
    const next:Inherited={...s,size};
    const family=value(n,'fontFamily');if(family)next.family=family;
    const weight=value(n,'fontWeight');if(weight)next.weight=weight;
    const style=value(n,'fontStyle');if(style)next.style=style;
    const letter=value(n,'letterSpacing');
    if(letter)next.letter=letter==='normal'?0:length(letter,size)??s.letter;
    const word=value(n,'wordSpacing');
    if(word)next.word=word==='normal'?0:length(word,size)??s.word;
    const transform=value(n,'textTransform');if(transform)next.transform=transform;
    const ws=value(n,'whiteSpace');if(ws)next.whiteSpace=ws;
    const line=value(n,'lineHeight');
    if(line==='normal')next.line={factor:1.2};
    else if(line&&/^[\d.]+$/.test(line))next.line={factor:parseFloat(line)};
    else if(line){const px=length(line,size);if(px!==null)next.line={px};}
    s=next;
  }
  return s;
}

function transformText(text:string,transform:string){
  if(transform==='uppercase')return text.toUpperCase();
  if(transform==='lowercase')return text.toLowerCase();
  if(transform==='capitalize')return text.replace(/(^|\s)(\S)/g,(_,a,b)=>a+b.toUpperCase());
  return text;
}

function lines(text:string,whiteSpace:string):string[]{
  if(whiteSpace==='pre'||whiteSpace==='pre-wrap'||whiteSpace==='break-spaces')return text.split('\n');
  if(whiteSpace==='pre-line')return text.split('\n').map(l=>l.replace(/[ \t]+/g,' ').trim());
  return [text.replace(/\s+/g,' ').trim()];
}

// An em each: CJK and fullwidth forms, and the arrows, operators, box drawing,
// shapes and CJK punctuation that the CJK web fonts pages pair with Latin ones
// draw full width (a keycap's ↑↓ in Noto Sans TC). The system font the canvas
// measures with draws the symbols narrower; an em leaves room instead.
const WIDE=/[\u1100-\u115f\u2190-\u2bff\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}]/gu;
const wide=(ch:string)=>{WIDE.lastIndex=0;return WIDE.test(ch);};

// Advances of a common sans-serif (Roboto, Noto Sans) in em, for a realm without
// a 2D canvas, such as the unit tests.
export function approximate(font:string,text:string):number{
  const size=parseFloat(/([\d.]+)px/.exec(font)?.[1]??'16');
  const bold=/\b(bold|[6-9]00)\b/.test(font)?1.06:1;
  let em=0;
  for(const ch of text){
    if(wide(ch))em+=1;
    else if(ch===' ')em+=0.25;
    else if(/[iljI.,:;'|!]/.test(ch))em+=0.26;
    else if(/[mwMW]/.test(ch))em+=0.86;
    else if(/[A-Z]/.test(ch))em+=0.66;
    else if(/[0-9]/.test(ch))em+=0.56;
    else em+=0.54;
  }
  return em*size*bold;
}

function scale(transform:string):[number,number]{
  let sx=1,sy=1;
  for(const m of transform.matchAll(/(scale[XY]?)\(\s*([-\d.]+)\s*(?:,\s*([-\d.]+)\s*)?\)/g)){
    const a=parseFloat(m[2]),b=m[3]!==undefined?parseFloat(m[3]):a;
    if(!Number.isFinite(a)||!Number.isFinite(b))continue;
    if(m[1]==='scaleX')sx*=a;else if(m[1]==='scaleY')sy*=a;else{sx*=a;sy*=b;}
  }
  return [Math.abs(sx),Math.abs(sy)];
}

const padding=(el:any,side:'Left'|'Right'|'Top'|'Bottom',size:number)=>{
  const own=value(el,'padding'+side);
  if(own)return Math.max(0,length(own,size)??0);
  const all=value(el,'padding').split(/\s+/).filter(Boolean);
  if(!all.length)return 0;
  const index={Top:0,Right:1,Bottom:2,Left:3}[side];
  const pick=all.length===1?all[0]:all.length===2?all[index%2]:all.length===3?all[index===3?1:index]:all[index];
  return Math.max(0,length(pick,size)??0);
};

const WRAP=480;
/** The box of `el`'s text, or null when it has none. */
export function textBox(el:any,measure:Measure):{width:number;height:number}|null{
  const raw=el?.textContent??'';
  if(!raw.trim())return null;
  const s=inherited(el);
  const font=`${s.style} ${s.weight} ${s.size}px ${s.family}`;
  const rows=lines(transformText(raw,s.transform),s.whiteSpace);
  const wraps=!['pre','nowrap'].includes(s.whiteSpace);
  let width=0,count=0;
  for(const row of rows){
    const glyphs=Array.from(row);
    const spaces=glyphs.filter(c=>c===' ').length;
    const ems=row.match(WIDE)?.length??0,rest=ems?row.replace(WIDE,''):row;
    const glyphWidth=rest.trim()?measure(font,rest)??approximate(font,rest):approximate(font,rest);
    const w=glyphWidth+ems*s.size+s.letter*glyphs.length+s.word*spaces;
    const parts=wraps&&w>WRAP?Math.ceil(w/WRAP):1;
    width=Math.max(width,Math.min(w,wraps?WRAP:w));
    count+=parts;
  }
  const lineHeight='px' in s.line?s.line.px:s.line.factor*s.size;
  const [sx,sy]=scale(value(el,'transform'));
  const padX=padding(el,'Left',s.size)+padding(el,'Right',s.size);
  const padY=padding(el,'Top',s.size)+padding(el,'Bottom',s.size);
  return {width:(Math.max(0,width)+padX)*sx,height:(count*lineHeight+padY)*sy};
}

/** A measure over a 2D context made on first use, cached for a version of the fonts; undefined without a context. */
export function canvasMeasure(make:()=>any,version:()=>number=()=>0):Measure{
  let ctx:any,of=version();
  const cache=new Map<string,number>();
  return (font,text)=>{
    if(of!==version()){of=version();cache.clear();}
    const key=font+'\n'+text;
    const hit=cache.get(key);
    if(hit!==undefined)return hit;
    if(ctx===undefined){try{ctx=make()??null;}catch{ctx=null;}}
    if(!ctx)return undefined;
    ctx.font=font;
    const w=ctx.measureText(text)?.width;
    if(typeof w!=='number'||!Number.isFinite(w))return undefined;
    if(cache.size>=1024)cache.clear();
    cache.set(key,w);
    return w;
  };
}
