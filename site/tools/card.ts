// Takes the three pictures of the landing page's hero that have ThreeRT's mark in them (again whenever the mark or the
// hero changes):  bun site/tools/card.ts
//   site/brand/card.jpg             1200 x 630   the share card (Open Graph)
//   docs/images/hero.webp           2560 x 1400  the README's picture
//   docs/images/social-preview.jpg  1280 x 640   GitHub's; uploaded by hand in the repository's settings (no API sets it)
// The headline, the line under it and the three cards; without the bar's links, the buttons and the footnote marks.
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import sharp from "sharp";

const root = resolve(import.meta.dir, "../.."), port = 4198;
const server = Bun.spawn(["bun", join(root, "site/serve.ts"), String(port)], { stdout: "ignore", stderr: "inherit" });
const browser = await chromium.launch({ channel: "chrome", args: ["--enable-gpu", "--use-angle=metal"] });
try {
  for (const [file, width, height, scale] of [["site/brand/card.jpg", 1200, 630, 1], ["docs/images/hero.webp", 1280, 700, 2], ["docs/images/social-preview.jpg", 1280, 640, 1]] as const) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 });
    for (let i = 0; ; i++) try { await page.goto(`http://localhost:${port}/`, { waitUntil: "load" }); break; } catch (e) { if (i > 20) throw e; await Bun.sleep(200); }
    await page.addStyleTag({ content: `
      .nav { position: absolute; left: 0; right: 0; background: none !important; border: 0 !important; backdrop-filter: none !important; }
      .nav .links, .hx .cta, .hx sup { display: none !important; }
      .hx { padding: 84px 0 0 !important; height: ${height}px; box-sizing: border-box; }
      .hx .wrap { height: 100%; display: flex; flex-direction: column; }
      .hx h1 { font-size: 78px !important; }
      .hx-sub { margin-top: 18px !important; font-size: 20px !important; max-width: 66ch !important; }
      .x3 { margin: 26px 0 ${height > 660 ? 48 : 30}px !important; min-height: 0 !important; flex: 1; }` });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(2500);
    const shot = sharp(await page.screenshot()).resize(width * scale, height * scale);
    await (file.endsWith(".webp") ? shot.webp({ quality: 86 }) : shot.jpeg({ quality: 88, chromaSubsampling: "4:4:4" })).toFile(join(root, file));
    console.log(file);
    await page.close();
  }
} finally {
  await browser.close();
  server.kill();
}
