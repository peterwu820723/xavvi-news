const express = require('express');
const Database = require('better-sqlite3');
const cron = require('node-cron');
const fetch = require('node-fetch');
const cheerio = require('cheerio');
const path = require('path');

const app = express();
const db = new Database(path.join(__dirname, 'news.db'));

// ── Init DB ──────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS articles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ext_id TEXT UNIQUE,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    category TEXT DEFAULT 'general',
    excerpt TEXT,
    image TEXT,
    author TEXT,
    pub_date TEXT,
    fetched_at DATETIME DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS fetch_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ran_at DATETIME DEFAULT (datetime('now')),
    new_count INTEGER DEFAULT 0,
    status TEXT
  );
`);

// ── Scraper ───────────────────────────────────────────────────────────────
const FEEDS = [
  { url: 'https://scdaily.com/zh-CN/news?category=daily_news',        cat: '今日要闻' },
  { url: 'https://scdaily.com/zh-CN/news?category=international_news', cat: '国际新闻' },
  { url: 'https://scdaily.com/zh-CN/news?category=local_news',         cat: '地方新闻' },
  { url: 'https://scdaily.com/zh-CN/news?category=oversea_chinese_news',cat: '侨社新闻' },
];

async function fetchPage(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; XavviNewsBot/1.0)',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
    },
    timeout: 15000
  });
  return res.text();
}

async function scrapeCategory(feedUrl, cat) {
  const html = await fetchPage(feedUrl);
  const $ = cheerio.load(html);
  const items = [];

  // scdaily article cards — various selectors
  $('a[href*="/post/"], a[href*="/zh-CN/post/"]').each((i, el) => {
    const $el = $(el);
    const href = $el.attr('href');
    if (!href || items.find(x => x.url === href)) return;
    
    // Build full URL
    const fullUrl = href.startsWith('http') ? href : 'https://scdaily.com' + href;
    
    // Extract post ID for dedup
    const m = href.match(/\/post\/(\d+)/);
    if (!m) return;
    const extId = m[1];
    
    // Title: look for h4, h5, h2, or strong inside the link
    let title = $el.find('h1,h2,h3,h4,h5,h6').first().text().trim() ||
                $el.find('strong').first().text().trim() ||
                $el.text().trim().substring(0, 100);
    if (!title || title.length < 5) return;
    
    // Excerpt
    const $parent = $el.parent().parent();
    const excerpt = $parent.find('p').first().text().trim().substring(0, 200);
    
    // Image
    const img = $el.find('img').attr('src') || $el.parent().find('img').attr('src') || '';
    
    // Date
    const dateText = $parent.find('[class*="date"], time').first().text().trim() ||
                     $parent.text().match(/\d{4}-\d{2}-\d{2}/)?.[0] || '';
    
    items.push({ extId, title, url: fullUrl, cat, excerpt, image: img, pubDate: dateText });
  });
  
  return items;
}

async function runScrape() {
  console.log('[scrape] Starting at', new Date().toISOString());
  let totalNew = 0;
  let status = 'ok';
  
  const insert = db.prepare(`
    INSERT OR IGNORE INTO articles (ext_id, title, url, category, excerpt, image, pub_date)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  
  for (const feed of FEEDS) {
    try {
      const items = await scrapeCategory(feed.url, feed.cat);
      console.log(`[scrape] ${feed.cat}: found ${items.length} items`);
      for (const item of items) {
        const info = insert.run(item.extId, item.title, item.url, item.cat, item.excerpt, item.image, item.pubDate);
        if (info.changes > 0) totalNew++;
      }
    } catch (e) {
      console.error(`[scrape] Error fetching ${feed.cat}:`, e.message);
      status = 'partial';
    }
  }
  
  db.prepare('INSERT INTO fetch_log (new_count, status) VALUES (?, ?)').run(totalNew, status);
  console.log(`[scrape] Done. New articles: ${totalNew}`);
  return totalNew;
}

// ── API ────────────────────────────────────────────────────────────────────
app.use(express.static(__dirname));

// Articles list with pagination + filter
app.get('/api/articles', (req, res) => {
  const { cat, q, page = 1, limit = 20 } = req.query;
  const offset = (page - 1) * limit;
  let where = '1=1';
  const params = [];
  
  if (cat && cat !== 'all') { where += ' AND category = ?'; params.push(cat); }
  if (q) { where += ' AND (title LIKE ? OR excerpt LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
  
  const total = db.prepare(`SELECT COUNT(*) as n FROM articles WHERE ${where}`).get(...params).n;
  const rows = db.prepare(`SELECT * FROM articles WHERE ${where} ORDER BY pub_date DESC, fetched_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  
  res.json({ total, page: +page, limit: +limit, articles: rows });
});

// Stats
app.get('/api/stats', (req, res) => {
  const total = db.prepare('SELECT COUNT(*) as n FROM articles').get().n;
  const byCat = db.prepare('SELECT category, COUNT(*) as n FROM articles GROUP BY category').all();
  const lastFetch = db.prepare('SELECT * FROM fetch_log ORDER BY ran_at DESC LIMIT 5').all();
  const latest = db.prepare("SELECT pub_date FROM articles WHERE pub_date != '' ORDER BY pub_date DESC LIMIT 1").get();
  res.json({ total, byCat, lastFetch, latestDate: latest?.pub_date });
});

// Manual trigger
app.post('/api/fetch-now', async (req, res) => {
  try {
    const n = await runScrape();
    res.json({ ok: true, new: n });
  } catch(e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Cron: every day 08:00 UTC ─────────────────────────────────────────────
cron.schedule('0 8 * * *', () => {
  console.log('[cron] 08:00 UTC — running daily scrape');
  runScrape();
}, { timezone: 'UTC' });

// ── Start ──────────────────────────────────────────────────────────────────
const PORT = 8085;
app.listen(PORT, () => {
  console.log(`Xavvi News running on port ${PORT}`);
  // Run initial scrape on startup
  runScrape().then(n => console.log(`[startup] Loaded ${n} new articles`));
});
