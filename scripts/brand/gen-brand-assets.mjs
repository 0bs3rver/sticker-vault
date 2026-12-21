#!/usr/bin/env node
/**
 * scripts/brand/gen-brand-assets.mjs
 *
 * B27-B1 品牌素材生成器（26 件 PNG）。
 * 规格正本 = docs/design/v1-brand-distribution-design.md §3.2 / §3.3 / §3.4。
 *
 * 做法（照设计档 §3.2）：内联 SVG 几何 → Playwright chromium 逐尺寸截图 → 落 res/**。
 * 零新依赖（Playwright 已在 devDependencies）· 无外部图片 / 字体 / 网络 / 图像库。
 * 幂等：同一 Chromium 版本下重跑，产出逐字节一致（AC-B1-5）。
 *
 * 用法：node scripts/brand/gen-brand-assets.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..', '..');
const RES = path.join(REPO, 'android', 'app', 'src', 'main', 'res');
const SHA_FILE = path.join(__dirname, 'assets.sha256');

/* ── §3.3 图形语言：单个放大镜（108 单位设计网格） ───────────────────────
 * 纯几何 · 无文字 · 无渐变 · 无阴影。2026-10-09 用户裁定换图（原「两张叠放贴纸卡」被读成换机/迁移类 app）。 */
const LENS = { cx: 45, cy: 45, r: 15, stroke: 6.5 };
const HANDLE = { x1: 56, y1: 56, x2: 70, y2: 70, stroke: 8 };
/** 图形外接框（**真外接框** = 镜环外缘 ∪ 柄末端圆头）：
 * 左右/上下各 26.75 → 74 —— 26.75 = 45 − (15 + 6.5/2)；74 = 柄末端 70 + 笔宽 8/2。
 * 2026-10-14 修正（B39）：原框 = 以 108 网格正中 (54,54) 为心的对称方框 [26.75, 81.25]²（宽 54.5 · 左/上边取镜环外缘）⇒ 代码把 (54,54) 当中心摆画布正中，〔父侧机械修正〕
 * 而图形真中心是 (50.375,50.375) ⇒ 整个图形向左上偏 3.625 单位（用户肉眼发现「放大镜偏左上」）。
 * 修正后 (50.375,50.375) 恰为真中心；各组尺寸口径（0.62N 宽等）不动 ⇒ 图形比修正前大约 15%（修正前实际渲染宽 = 0.5375N）。 */
const UNION = { x: 26.75, y: 26.75, w: 47.25, h: 47.25 };
/** 图标主色 = 橙（用户 2026-10-09 裁定：摆脱系统工具感；界面强调色仍为品牌蓝 #4F8CFF，二者不同面） */
const BRAND = '#FF8A3D';
const WHITE = '#FFFFFF';

/** §3.4 落盘规格：26 件（尺寸逐文件与现行一致 · 密度桶显式给出，不按像素猜） */
const GROUPS = {
  /** 自适应前台层 5 件：透明底 + 放大镜（108 网格原样） */
  foreground: [
    ['mdpi', 108],
    ['hdpi', 162],
    ['xhdpi', 216],
    ['xxhdpi', 324],
    ['xxxhdpi', 432],
  ].map(([d, n]) => ({
    file: `mipmap-${d}/ic_launcher_foreground.png`,
    size: { w: n, h: n },
    kind: 'cards-transparent',
  })),
  /** 传统方标 5 件：橙底圆角方块 r=0.22N + 外接框缩放到 0.62N 宽、居中、白 */
  legacy: [
    ['mdpi', 48],
    ['hdpi', 72],
    ['xhdpi', 96],
    ['xxhdpi', 144],
    ['xxxhdpi', 192],
  ].map(([d, n]) => ({ file: `mipmap-${d}/ic_launcher.png`, size: { w: n, h: n }, kind: 'cards-on-rounded-rect' })),
  /** 圆形标 5 件：橙底满幅圆 r=N/2 + 外接框缩放到 0.56N 宽、居中、白 */
  round: [
    ['mdpi', 48],
    ['hdpi', 72],
    ['xhdpi', 96],
    ['xxhdpi', 144],
    ['xxxhdpi', 192],
  ].map(([d, n]) => ({ file: `mipmap-${d}/ic_launcher_round.png`, size: { w: n, h: n }, kind: 'cards-on-circle' })),
  /** 启动图（默认）1 件：白底 + 外接框缩放到 0.18×min(w,h) 宽、居中、橙 */
  splashDefault: [{ file: 'drawable/splash.png', size: { w: 480, h: 320 }, kind: 'splash' }],
  /** 启动图（竖屏）5 件 */
  splashPort: [
    ['mdpi', 320, 480],
    ['hdpi', 480, 800],
    ['xhdpi', 720, 1280],
    ['xxhdpi', 960, 1600],
    ['xxxhdpi', 1280, 1920],
  ].map(([d, w, h]) => ({ file: `drawable-port-${d}/splash.png`, size: { w, h }, kind: 'splash' })),
  /** 启动图（横屏）5 件 */
  splashLand: [
    ['mdpi', 480, 320],
    ['hdpi', 800, 480],
    ['xhdpi', 1280, 720],
    ['xxhdpi', 1600, 960],
    ['xxxhdpi', 1920, 1280],
  ].map(([d, w, h]) => ({ file: `drawable-land-${d}/splash.png`, size: { w, h }, kind: 'splash' })),
};

/** 单张 SVG（尺寸 = 目标像素；放大镜按 kind 取色/缩放） */
function svgFor({ size, kind }) {
  const { w: W, h: H } = size;
  const isCardsLayer = kind === 'cards-transparent';
  const isSplash = kind === 'splash';

  // 颜色：前台层/方标/圆标 = 白放大镜（橙底）；启动图 = 橙放大镜（白底）
  const markColor = isSplash ? BRAND : WHITE;

  let bg = '';
  let scale = 1;
  let offset = { x: 0, y: 0 };

  if (isCardsLayer) {
    // 108 网格原样铺满前图层（自适应图标前台层：形状须在 108 网格安全区内居中——B39 补：原实现 offset 留 {0,0}，
    // 与旧（错的）外接框配套；外接框修正后此处必须显式居中，否则前图层仍偏左上）
    scale = W / 108;
    offset = centerOffset(W, H, scale);
  } else if (kind === 'cards-on-rounded-rect') {
    bg = `<rect x="0" y="0" width="${W}" height="${H}" rx="${(0.22 * W).toFixed(4)}" ry="${(0.22 * W).toFixed(4)}" fill="${BRAND}"/>`;
    scale = (0.62 * W) / UNION.w;
    offset = centerOffset(W, H, scale);
  } else if (kind === 'cards-on-circle') {
    bg = `<circle cx="${W / 2}" cy="${H / 2}" r="${W / 2}" fill="${BRAND}"/>`;
    scale = (0.56 * W) / UNION.w;
    offset = centerOffset(W, H, scale);
  } else if (isSplash) {
    bg = `<rect x="0" y="0" width="${W}" height="${H}" fill="${WHITE}"/>`;
    scale = (0.18 * Math.min(W, H)) / UNION.w;
    offset = centerOffset(W, H, scale);
  } else {
    throw new Error(`未知 kind：${kind}`);
  }

  const mark =
    `<g transform="translate(${offset.x.toFixed(4)} ${offset.y.toFixed(4)}) scale(${scale.toFixed(6)})">` +
    `<circle cx="${LENS.cx}" cy="${LENS.cy}" r="${LENS.r}" fill="none" stroke="${markColor}" stroke-width="${LENS.stroke}"/>` +
    `<line x1="${HANDLE.x1}" y1="${HANDLE.y1}" x2="${HANDLE.x2}" y2="${HANDLE.y2}" stroke="${markColor}" stroke-width="${HANDLE.stroke}" stroke-linecap="round"/>` +
    `</g>`;

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">` +
    `${bg}${mark}</svg>`
  );
}

/** 把并集外接框缩放到 scale 后，居中所需的平移量 */
function centerOffset(W, H, scale) {
  return { x: (W - UNION.w * scale) / 2 - UNION.x * scale, y: (H - UNION.h * scale) / 2 - UNION.y * scale };
}

/** §3.3 安全区机验：图形极值半径（镜环外缘 / 柄末端圆头，取到中心的最远距离）
 * 改写原因：原实现按「两卡并集四角」硬编码，换单放大镜后必须同步改写，否则断言退化为误报。 */
function unionExtremeRadius() {
  const cx = UNION.x + UNION.w / 2; // 50.375（真外接框中心 · B39 修正）
  const cy = UNION.y + UNION.h / 2; // 50.375（同上）
  const ringEdge = Math.hypot(LENS.cx - cx, LENS.cy - cy) + LENS.r + LENS.stroke / 2;
  const handleEnd = Math.hypot(HANDLE.x2 - cx, HANDLE.y2 - cy) + HANDLE.stroke / 2;
  return Math.max(ringEdge, handleEnd);
}

/** 读 PNG 的 IHDR 尺寸（8 字节签名 + 4 字节长度 + 4 字节 "IHDR" ⇒ 宽在 16、高在 20，大端） */
function pngSize(buf) {
  const isPng = buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a;
  if (!isPng) throw new Error('不是 PNG（签名不符）');
  if (buf.toString('latin1', 12, 16) !== 'IHDR') throw new Error('首个 chunk 不是 IHDR');
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

async function main() {
  // 几何断言（§3.3 口径：极值半径 ≤ 安全区半径 33）
  const extreme = unionExtremeRadius();
  if (!(extreme <= 33)) {
    throw new Error(`几何断言失败：极值半径 ${extreme.toFixed(2)} > 安全区半径 33`);
  }
  console.log(`几何 OK：极值半径 ${extreme.toFixed(2)} ≤ 33（余量 ${(33 - extreme).toFixed(2)}）`);

  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch();

  const entries = [];
  for (const [groupName, items] of Object.entries(GROUPS)) {
    for (const item of items) {
      const { file, size, kind } = item;
      const out = path.join(RES, file);
      fs.mkdirSync(path.dirname(out), { recursive: true });

      // 透明底规则（父侧 2026-10-09 修）：**除 splash（白底是设计本身）外一律透明底**——
      // 前台层 + 传统方标/圆标的「形状之外」区域都不得有白底（否则 API<26 的圆形标会显为「白方块 + 橙圆」）。
      const omitBackground = kind !== 'splash';
      const page = await browser.newPage({
        viewport: { width: size.w, height: size.h },
        deviceScaleFactor: 1,
      });
      await page.setContent(
        `<!doctype html><html><head><meta charset="utf-8"><style>` +
          `html,body{margin:0;padding:0;background:transparent;overflow:hidden}` +
          `</style></head><body>${svgFor(item)}</body></html>`,
        { waitUntil: 'load' },
      );
      await page.screenshot({ path: out, omitBackground });

      // 自检 ①：IHDR 尺寸 == 规格表
      const buf = fs.readFileSync(out);
      const got = pngSize(buf);
      if (got.w !== size.w || got.h !== size.h) {
        throw new Error(`${file}：IHDR ${got.w}x${got.h} ≠ 规格 ${size.w}x${size.h}`);
      }

      // 自检 ②：回读 canvas 采样，断言「非单色」（防 SVG 解析失败 / 空白渲染）
      const nonMonochrome = await page.evaluate(async (dataUrl) => {
        const img = new Image();
        await new Promise((res, rej) => {
          img.onload = res;
          img.onerror = rej;
          img.src = dataUrl;
        });
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        const seen = new Set();
        for (let i = 0; i < d.length; i += 4) {
          seen.add(`${d[i]},${d[i + 1]},${d[i + 2]},${d[i + 3]}`);
          if (seen.size > 1) return true;
        }
        return false;
      }, `data:image/png;base64,${buf.toString('base64')}`);
      if (!nonMonochrome) throw new Error(`${file}：渲染为单色（疑似 SVG 解析失败 / 空白）`);

      // 自检 ⑤：形状外透明（除 splash 外逐件四角采样 alpha = 0）——规格 = 设计档 §3.4「形状之外一律透明」
      // 理由：minSdkVersion = 24 ⇒ API 24/25 走传统图标路径，白底会把圆形标显为「白方块 + 橙圆」。
      if (kind !== 'splash') {
        const corners = await page.evaluate(async (dataUrl) => {
          const img = new Image();
          await new Promise((res, rej) => {
            img.onload = res;
            img.onerror = rej;
            img.src = dataUrl;
          });
          const c = document.createElement('canvas');
          c.width = img.width;
          c.height = img.height;
          const x = c.getContext('2d');
          x.drawImage(img, 0, 0);
          const g = x.getImageData(0, 0, c.width, c.height).data;
          const at = (px, py) => {
            const i = (py * c.width + px) * 4;
            return [g[i], g[i + 1], g[i + 2], g[i + 3]];
          };
          return [at(0, 0), at(c.width - 1, 0), at(0, c.height - 1), at(c.width - 1, c.height - 1)];
        }, `data:image/png;base64,${buf.toString('base64')}`);
        const bad = corners.find((p) => p[3] !== 0);
        if (bad) throw new Error(`${file}：形状外非透明（四角 alpha = [${corners.map((p) => p[3]).join(', ')}]）`);
      }

      await page.close();

      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      entries.push({ file, sha256, bytes: buf.length, group: groupName });
    }
  }

  await browser.close();

  // 自适应图标底色（Android）：mipmap-anydpi-v26/ic_launcher.xml 引用 @color/ic_launcher_background，
  // 该色值不在 PNG 里而在 XML ⇒ 必须与 BRAND 同源生成，否则改了图标 PNG 而底色仍留旧色（2026-10-09 实际漏改过）。
  const bgXml = path.join(RES, 'values', 'ic_launcher_background.xml');
  fs.writeFileSync(
    bgXml,
    `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">${BRAND}</color>\n</resources>`,
    'utf8',
  );
  // 自检 ⑥：底色与 BRAND 同源（改色未同步即抛错）
  const bgBack = fs.readFileSync(bgXml, 'utf8');
  if (!bgBack.includes(`>${BRAND}<`)) {
    throw new Error(`自适应图标底色未同步：ic_launcher_background.xml 不含 ${BRAND}`);
  }

  // 自检 ③：sha256 清单（幂等靠它机验：重跑后 git diff --exit-code）
  const lines = entries.map((e) => `${e.sha256}  ${e.file}`).sort();
  fs.writeFileSync(SHA_FILE, `${lines.join('\n')}\n`, 'utf8');

  console.log(`\n已写 ${entries.length} 件素材 → ${path.relative(REPO, RES)}`);
  for (const e of entries) console.log(`  ${e.sha256}  ${e.file}  (${e.bytes} B)`);
  console.log(`\nsha256 清单 → ${path.relative(REPO, SHA_FILE)}（${entries.length} 行）`);
}

/** 优先用 playwright，回落 @playwright/test（两者都导出 chromium） */
async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch {
    return await import('@playwright/test');
  }
}

main().catch((err) => {
  console.error(`\n生成失败：${err.message}`);
  process.exit(1);
});
