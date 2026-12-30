import type { GuideSpec, QualityLadderSpec, PageFile } from '../catalog/manifest.ts';
import { fire } from '../../runtime/js/core/fire.ts';

// Keep the page's localized actions and key handlers. A changed layout is
// left intact to avoid showing labels for the wrong row.
export function applyGamepadKeycaps(doc: Document, boot: {
  input?: { scheme?: string }; game: { guide?: GuideSpec };
}) {
  const spec = boot.game.guide?.gamepadKeycaps;
  if (!spec || boot.input?.scheme !== 'gamepad') return;
  const panel = doc.getElementById(spec.id);
  if (!panel || panel.children.length !== spec.rows.length) return;
  const groups = Array.from(panel.children, row => Array.from(row.querySelectorAll('kbd')));
  if (groups.some((caps, i) => caps.length < spec.rows[i].length || caps.some(cap => cap.childElementCount))) return;
  groups.forEach((caps, i) => caps.forEach((cap, j) => {
    const label = spec.rows[i][j];
    if (label !== undefined) cap.textContent = label;
    else {
      cap.style.display = 'none';
      const slash = cap.previousElementSibling;
      if (slash?.localName === 'i' && slash.textContent?.trim() === '/') (slash as HTMLElement).style.display = 'none';
    }
  }));
}

export function applyPageQuality(doc: Document, boot: {
  adaptive?: boolean; generic?: boolean; quality?: string; game: { quality?: QualityLadderSpec };
}) {
  const select = boot.game.quality?.pageSelect, mode = boot.quality;
  if (!select || !boot.adaptive || boot.generic || (mode !== 'auto' && mode !== 'quality' && mode !== 'performance')) return;
  const value = select[mode];
  if (value === undefined) return;
  const element = doc.getElementById(select.id);
  if (element?.localName !== 'select') throw Error('Missing page quality selector');
  const menu = element as HTMLSelectElement;
  if (!Array.from(menu.options).some(item => item.value === value)) throw Error('Unsupported page quality option');
  // Initial selection only. Don't fire a change event or touch the save.
  menu.value = value;
}

type Files = Record<string, { kind: string; sha256: string }>;

// A page may attach a group of classic scripts in one turn. Unlike modules,
// these share top-level lexical bindings. Only a group declared in the signed
// plan is executable. Never evaluate script markup from the page or the HUD.
export function installPageScripts(doc: Document, base: string, files: Files | undefined, declared: PageFile[] | undefined,
    verifiedRead: (url: string) => Promise<string>, fail: (error: unknown) => void) {
  // JSON objects can be reordered by a native host. The manifest array
  // defines execution order. The closed plan supplies the verified paths.
  const scripts = declared?.filter(file => file.kind === 'script') ?? [];
  if (!scripts.length) return;
  if (!files || scripts.some(file => files[file.path]?.kind !== 'script') ||
      Object.values(files).filter(file => file.kind === 'script').length !== scripts.length)
    throw Error('Missing verified script plan');
  const urls = scripts.map(file => new URL(file.path, base).href);
  const construct = Function;
  let started = false;
  const observe = new MutationObserver(records => {
    const tags: HTMLScriptElement[] = [];
    for (const record of records) for (const node of Array.from(record.addedNodes)) {
      if (node.nodeType === 1 && (node as Element).tagName === 'SCRIPT') tags.push(node as HTMLScriptElement);
    }
    if (!tags.length) return;
    async function run() {
      const order = tags.map(tag => new URL(tag.getAttribute('src') || '', base).href);
      if (started || order.length !== urls.length || order.some((url, i) => url !== urls[i]) ||
          tags.some(tag => tag.async !== false || (tag.type && tag.type !== 'text/javascript'))) {
        throw Error('Expected the declared group of ordered classic scripts');
      }
      started = true;
      // Native transports verify all declared digests before delivering bytes.
      const sources = await Promise.all(order.map(verifiedRead));
      construct(sources.join('\n;\n')).call(globalThis);
      for (const tag of tags) fire(tag, new Event('load'));
    }
    run().catch(error => {
      fail(error);
      for (const tag of tags) fire(tag, new Event('error'));
    });
  });
  observe.observe(doc.head, { childList: true });
}
