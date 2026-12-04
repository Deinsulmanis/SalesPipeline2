// Security HOLD re-check crawl (free). Plain headless Chromium, no bot-check evasion.
// Homepage with a longer wait (network idle up to 15 s, then 6 s), then the best "services" link and the best "about"
// link on the same host (3 s wait each). Sites already in <run>/sitecache2 are skipped, so a rerun resumes.
// Usage: node sec_deep.js <run_dir> <concurrency> dom1 dom2 ...   -> <run_dir>/sitecache2/<domain>.json
const { chromium } = require('playwright');
const fs = require('fs'); const path = require('path');
const run = process.argv[2]; const conc = parseInt(process.argv[3], 10) || 6; const doms = process.argv.slice(4);
const out = path.join(run, 'sitecache2'); fs.mkdirSync(out, { recursive: true });
const SVC = /servic|guard|patrol|security-officer|what-we-do|solutions|industr|commercial/i;
const ABOUT = /about|who-we|our-company|company|history|team/i;
const SITE_MS = 120000;

async function grab(p, url, idleMs, waitMs) {
  const r = await p.goto(url, { timeout: 45000, waitUntil: 'domcontentloaded' });
  try { await p.waitForLoadState('networkidle', { timeout: idleMs }); } catch {}
  await p.waitForTimeout(waitMs);
  const text = await p.evaluate(() => document.body ? document.body.innerText : '');
  return { url, final_url: p.url(), status: r ? r.status() : null, title: await p.title(), text: text.slice(0, 20000) };
}

async function site(b, d) {
  const file = path.join(out, d + '.json');
  if (fs.existsSync(file)) return;
  const ctx = await b.newContext(); const p = await ctx.newPage();
  const rec = { domain: d, pages: [], error: null, renderer: 'sec-deep' };
  let timer;
  const work = (async () => {
    let home = null;
    for (const start of ['https://' + d, 'https://www.' + d, 'http://' + d]) {
      try { home = await grab(p, start, 15000, 6000); if (home.text.length > 200) break; }
      catch (e) { rec.error = e.name + ': ' + String(e.message).slice(0, 100); }
    }
    if (!home) return;
    rec.pages.push(home); rec.error = null;
    const host = new URL(home.final_url).hostname.replace(/^www\./, '');
    const links = await p.evaluate(() => [...document.querySelectorAll('a[href]')].map(a => [a.href, (a.innerText || '').slice(0, 60)]));
    const same = links.filter(([h]) => { try { const u = new URL(h); return u.hostname.replace(/^www\./, '') === host && u.pathname.length > 1 && !/\.(pdf|jpe?g|png|gif)$/i.test(u.pathname); } catch { return false; } });
    const pick = [];
    for (const rx of [SVC, ABOUT]) {
      const hit = same.find(([h, t]) => rx.test(new URL(h).pathname + ' ' + t) && !pick.includes(h.split('#')[0]));
      if (hit) pick.push(hit[0].split('#')[0]);
    }
    for (const l of pick) {
      try { rec.pages.push(await grab(p, l, 8000, 3000)); } catch (e) { rec.pages.push({ url: l, status: null, error: e.name }); }
    }
  })();
  try {
    await Promise.race([work, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('site watchdog')), SITE_MS); })]);
  } catch (e) { rec.error = rec.error || (e.name + ': ' + String(e.message).slice(0, 100)); }
  finally { clearTimeout(timer); ctx.close().catch(() => {}); }
  fs.writeFileSync(file, JSON.stringify(rec));
  console.log(d, '->', rec.error || rec.pages.length + ' pages', rec.pages[0] ? (rec.pages[0].text || '').length : 0);
}

(async () => {
  const b = await chromium.launch();
  const queue = doms.slice();
  await Promise.all(Array.from({ length: conc }, async () => { while (queue.length) { await site(b, queue.shift()); } }));
  await b.close();
})();
