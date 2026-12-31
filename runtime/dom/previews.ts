// A large 2D result card is often drawn once, converted to a Blob and
// attached to the HUD. Mirror the visible canvas locally, independently
// of the Blob callback. Never poll or read the window's GPU surface.
type Canvas = HTMLCanvasElement & { _kind?: string; __trtKey?: number; __trtStage?: boolean; __trtGpuDirty?: boolean; _context?: any };

export const widgetPixels = 256 * 256;
export const widgetSourcePixels = 576 * 576;
const eligible2d = (c: Canvas) => c._kind === "2d" && c.width * c.height > widgetSourcePixels;
const eligibleGpu = (c: Canvas) => c._kind === "webgpu" && !c.__trtStage;

function sampleSignature(width: number, height: number, data: Uint8Array): string {
  let h1 = 0x811c9dc5 >>> 0;
  let h2 = 0x9e3779b9 >>> 0;
  const cols = 32, rows = 16;
  for (let r = 0; r < rows; r++) {
    const y = Math.min(height - 1, Math.floor(((r + 0.5) * height) / rows));
    const rowOff = y * width * 4;
    for (let col = 0; col < cols; col++) {
      const x = Math.min(width - 1, Math.floor(((col + 0.5) * width) / cols));
      const idx = rowOff + x * 4;
      const word = (data[idx] | (data[idx + 1] << 8) | (data[idx + 2] << 16) | (data[idx + 3] << 24)) >>> 0;
      h1 = Math.imul(h1 ^ word, 0x01000193) >>> 0;
      h2 = (Math.imul(h2 + word, 0x85ebca6b) ^ (h1 >>> 13)) >>> 0;
    }
  }
  return `${width}x${height}:${h1.toString(16)}:${h2.toString(16)}`;
}

export class CanvasPreviews {
  private cards = new WeakMap<Canvas, [number, number]>();
  private sent = new WeakSet<Canvas>();
  private queue = new Set<Canvas>();
  private liveGpu = new Set<Canvas>();
  private gpuSignatures = new WeakMap<Canvas, string>();

  get pending() { return this.queue.size !== 0; }

  hasDirtyGpu() {
    for (const c of this.liveGpu) {
      if (!c.isConnected) { this.liveGpu.delete(c); continue; }
      if (c.__trtGpuDirty && c.__trtKey && c.width > 1 && c.height > 1) return true;
    }
    return false;
  }

  watchGpu(c: Canvas) {
    if (eligibleGpu(c)) this.liveGpu.add(c);
  }

  mark(c: Canvas) {
    if (!eligible2d(c)) return;
    this.cards.set(c, [c.width, c.height]);
    this.sent.delete(c);
    this.attach(c);
  }

  attach(c: Canvas) {
    if (eligibleGpu(c)) {
      this.liveGpu.add(c);
      return;
    }
    if (c.isConnected && c.__trtKey && this.cards.has(c) && !this.sent.has(c)) this.queue.add(c);
  }

  /** The view has nothing of this one any more. */
  renew(c: Canvas) {
    this.sent.delete(c);
    if (this.gpuSignatures.delete(c)) c.__trtGpuDirty = true;
    this.attach(c);
  }

  // A newly created HUD needs the still-visible result again.
  reset() {
    this.sent = new WeakSet();
    this.gpuSignatures = new WeakMap();
    for (const c of this.liveGpu) if (c.isConnected) c.__trtGpuDirty = true;
  }

  take(images: Array<[number, string]>) {
    for (const c of this.queue) {
      this.queue.delete(c);
      if (!c.isConnected || !c.__trtKey || !eligible2d(c)) continue;
      const size = this.cards.get(c);
      if (!size || size[0] !== c.width || size[1] !== c.height) continue;
      this.sent.add(c);
      // One image per HUD tick. Limit pixels and the encoded bridge payload.
      const scale = Math.min(1, 448 / Math.max(c.width, c.height),
        Math.sqrt((336 * 448) / (c.width * c.height)));
      try {
        const out = c.ownerDocument.createElement("canvas");
        out.width = Math.max(1, Math.round(c.width * scale));
        out.height = Math.max(1, Math.round(c.height * scale));
        const ctx = out.getContext("2d");
        if (!ctx) return;
        ctx.drawImage(c, 0, 0, out.width, out.height);
        const data = out.toDataURL("image/png");
        if (data.length < 840_000 && data.startsWith("data:image/png;base64,")) images.push([c.__trtKey, data]);
      } catch {
        // Failure to preview a canvas must not block the rest of the HUD.
      }
      return;
    }
  }

  takeGpu(images: Array<[number, string]>) {
    for (const c of this.liveGpu) {
      if (!c.isConnected) { this.liveGpu.delete(c); continue; }
      if (!c.__trtKey || !c.__trtGpuDirty || c.width < 2 || c.height < 2) continue;
      c.__trtGpuDirty = false;
      try {
        const snap = c._context?._readPixelsForExport?.();
        if (!snap || snap.width < 2 || snap.height < 2 || !(snap.data instanceof Uint8Array)) continue;
        const sig = sampleSignature(snap.width, snap.height, snap.data);
        if (this.gpuSignatures.get(c) === sig) continue;
        this.gpuSignatures.set(c, sig);
        const scale = Math.min(1, 640 / Math.max(snap.width, snap.height),
          Math.sqrt((640 * 360) / (snap.width * snap.height)));
        const out = c.ownerDocument.createElement("canvas");
        out.width = Math.max(1, Math.round(snap.width * scale));
        out.height = Math.max(1, Math.round(snap.height * scale));
        const ctx = out.getContext("2d");
        if (!ctx) return;
        const cachedSource = { width: snap.width, height: snap.height, _context: { _readPixelsForExport: () => snap } };
        ctx.drawImage(cachedSource as any, 0, 0, out.width, out.height);
        const data = out.toDataURL("image/png");
        if (data.length < 840_000 && data.startsWith("data:image/png;base64,")) {
          images.push([c.__trtKey, data]);
          return;
        }
      } catch {
        // Failure to preview a secondary WebGPU canvas must not block the HUD.
      }
    }
  }
}

// The game and the inert HUD live in different URL registries. Resolve only
// image handles issued in this realm and actually referenced by the HUD.
// JSC uses blob:threert/<n>. A browser-hosted guest has an origin and UUID.
/** `ready` hears of an address whose image is there now. */
export function installHudBlobs(g:any,ready:(url:string)=>void) {
  const rawHudBlobs=new Map<string,any>();
  const pendingHudBlobs=new Set<string>();
  const blobDataUrls=new Map<string,string>();
  if(g.URL?.createObjectURL&&!g.URL.createObjectURL.__trtHud){
    const origCreate=g.URL.createObjectURL.bind(g.URL);
    const origRevoke=g.URL.revokeObjectURL?.bind(g.URL);
    const wrappedCreate=function(blob:any){
      const u=origCreate(blob);
      if(blob&&typeof blob.type==='string'&&/^image\/[a-z0-9.+-]+$/i.test(blob.type)&&
         (typeof blob.size!=='number'||blob.size<=512*1024)&&
         typeof blob.arrayBuffer==='function'&&typeof g.btoa==='function'){
        rawHudBlobs.set(u,blob);
      }
      return u;
    };
    (wrappedCreate as any).__trtHud=true;
    g.URL.createObjectURL=wrappedCreate;
    if(origRevoke)g.URL.revokeObjectURL=(u:string)=>{
      const k=String(u);
      rawHudBlobs.delete(k);pendingHudBlobs.delete(k);blobDataUrls.delete(k);
      return origRevoke(u);
    };
  }
  const ensureHudBlob=(u:string)=>{
    const known=blobDataUrls.get(u);
    if(known)return known;
    const blob=rawHudBlobs.get(u);
    if(blob&&!pendingHudBlobs.has(u)){
      pendingHudBlobs.add(u);
      blob.arrayBuffer().then((buf:ArrayBuffer)=>{
        pendingHudBlobs.delete(u);
        if(rawHudBlobs.get(u)!==blob)return;
        rawHudBlobs.delete(u);
        if(buf.byteLength>512*1024)return;
        const bytes=new Uint8Array(buf);
        let bin='';
        for(let i=0;i<bytes.length;i+=8192)bin+=String.fromCharCode(...bytes.subarray(i,i+8192));
        if(blobDataUrls.size>=128){const first=blobDataUrls.keys().next().value;if(first)blobDataUrls.delete(first);}
        blobDataUrls.set(u,`data:${blob.type};base64,${g.btoa(bin)}`);
        ready(u);
      }).catch(()=>{pendingHudBlobs.delete(u);});
    }
    return u;
  };
  const stripHugeDataUrls=(s:string)=>s.length>262144&&s.includes('data:image/')
    ?s.replace(/url\((["']?)data:image\/[^"')\s]{196608,}\1\)/g,'none'):s;
  return (s:string)=>{
    const out=(blobDataUrls.size||rawHudBlobs.size)&&s.includes('blob:')
      ?s.replace(/blob:(?:threert\/\d+|https?:\/\/[^"')\s,]+)/g,ensureHudBlob):s;
    return stripHugeDataUrls(out);
  };
}
