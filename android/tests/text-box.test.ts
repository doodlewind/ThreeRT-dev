import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DOMParser} from 'linkedom';
import {textBox,inherited,approximate,canvasMeasure,type Measure} from '../../runtime/dom/text-box.ts';

const page=(body:string)=>new DOMParser().parseFromString(`<html><body>${body}</body></html>`,'text/html') as any;
// A monospace stand-in: every glyph is half an em, so widths are easy to check.
const mono:Measure=(font,text)=>Array.from(text).length*parseFloat(/([\d.]+)px/.exec(font)![1])*0.5;

test('letter-spacing in em adds after every glyph, at the size of the element that declares it', ()=>{
  // Lockdown's label: 26px, 0.2em tracking, a negative margin that does not change its own box.
  const doc=page('<span id="t" style="font-size:26px;letter-spacing:0.2em;margin-right:-0.2em;white-space:pre">Wave</span>');
  const box=textBox(doc.getElementById('t'),mono)!;
  assert.equal(box.width,4*13+4*5.2);
  assert.equal(Math.round(box.height*10)/10,31.2);
});

test('font size, tracking and line height inherit from ancestors', ()=>{
  const doc=page('<div style="font-size:20px;letter-spacing:2px;line-height:30px"><span id="t">ab cd</span></div>');
  const s=inherited(doc.getElementById('t'));
  assert.equal(s.size,20);
  assert.equal(s.letter,2);
  assert.deepEqual(s.line,{px:30});
  assert.equal(textBox(doc.getElementById('t'),mono)!.width,5*10+5*2);
});

test('an em tracking declared on a parent stays at the parent size', ()=>{
  const doc=page('<div style="font-size:10px;letter-spacing:1em"><span id="t" style="font-size:40px">ab</span></div>');
  assert.equal(inherited(doc.getElementById('t')).letter,10);
});

test('text-transform, word-spacing and preserved lines', ()=>{
  const doc=page('<span id="t" style="font-size:10px;text-transform:uppercase;word-spacing:4px;white-space:pre;line-height:2">ab c\nlonger line</span>');
  const seen:string[]=[];
  const box=textBox(doc.getElementById('t'),(f,t)=>{seen.push(t);return mono(f,t);})!;
  assert.deepEqual(seen,['AB C','LONGER LINE']);
  assert.equal(box.width,11*5+4);
  assert.equal(box.height,2*20);
});

test('collapsed white space, scaleX and padding', ()=>{
  const doc=page('<span id="t" style="font-size:10px;transform:scaleX(0.5);padding:0 6px">  a \n  b  </span>');
  assert.equal(textBox(doc.getElementById('t'),mono)!.width,(3*5+12)*0.5);
});

test('long wrapping text is capped and grows lines; nowrap text is not', ()=>{
  const long='x'.repeat(200);
  const wrap=textBox(page(`<p id="t" style="font-size:10px">${long}</p>`).getElementById('t'),mono)!;
  assert.equal(wrap.width,480);
  assert.equal(wrap.height,Math.ceil(1000/480)*12);
  const nowrap=textBox(page(`<p id="t" style="font-size:10px;white-space:nowrap">${long}</p>`).getElementById('t'),mono)!;
  assert.equal(nowrap.width,1000);
});

test('no text, no box', ()=>{
  assert.equal(textBox(page('<div id="t">  </div>').getElementById('t'),mono),null);
});

test('without a canvas the estimate uses sans-serif advances', ()=>{
  const doc=page('<span id="t" style="font-size:26px;letter-spacing:0.2em">Headshots</span>');
  const box=textBox(doc.getElementById('t'),()=>undefined)!;
  // The old fallback guessed 8px a glyph plus 16 (88px) for a label Chromium draws about 160px wide.
  assert.ok(box.width>140&&box.width<200,String(box.width));
  assert.ok(approximate('700 26px x','Wave')>approximate('400 26px x','Wave'));
  assert.equal(approximate('16px x','中文'),32);
});

test('the canvas measure caches per font and text, and survives a missing context', ()=>{
  let calls=0;
  const ctx={font:'',measureText(t:string){calls++;return {width:t.length*7};}};
  const m=canvasMeasure(()=>ctx);
  assert.equal(m('10px a','abc'),21);
  assert.equal(m('10px a','abc'),21);
  assert.equal(calls,1);
  let fonts=0;
  const later=canvasMeasure(()=>ctx,()=>fonts);
  later('10px a','abc');later('10px a','abc');
  fonts++;
  later('10px a','abc');
  assert.equal(calls,3,'measured again once the fonts have changed');
  assert.equal(canvasMeasure(()=>{throw new Error('no 2d');})('10px a','abc'),undefined);
});

test('arrows and other symbols a CJK web font draws full width count an em each', ()=>{
  const doc=page('<span id="t" style="font-size:20px">↑↓ Select</span>');
  const seen:string[]=[];
  const box=textBox(doc.getElementById('t'),(f,t)=>{seen.push(t);return mono(f,t);})!;
  assert.deepEqual(seen,[' Select']);
  assert.equal(box.width,2*20+7*10);
  assert.equal(approximate('20px x','→'),20);
});

test('CJK text is an em a glyph and only the rest is measured', ()=>{
  const doc=page('<span id="t" style="font-size:20px">波次 Wave</span>');
  const seen:string[]=[];
  const box=textBox(doc.getElementById('t'),(f,t)=>{seen.push(t);return mono(f,t);})!;
  assert.deepEqual(seen,[' Wave']);
  assert.equal(box.width,2*20+5*10);
});
