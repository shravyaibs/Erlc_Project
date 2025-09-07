// server.js
const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const Database = require('better-sqlite3');
const cors = require('cors');
const bodyParser = require('body-parser');
const path = require('path');

const app = express();
app.use(cors());
app.use(bodyParser.json());

// sqlite DB
const db = new Database(path.join(__dirname,'articles.db'));

// initialize tables
db.prepare(
`CREATE TABLE IF NOT EXISTS articles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT,
  author TEXT,
  category TEXT,
  date TEXT,
  tags TEXT,
  img TEXT,
  source TEXT UNIQUE,
  content TEXT,
  fetched_at TEXT
)`).run();

// helper to upsert article
const upsertArticle = db.prepare(`
INSERT OR IGNORE INTO articles (title,author,category,date,tags,img,source,content,fetched_at)
VALUES (@title,@author,@category,@date,@tags,@img,@source,@content,@fetched_at)
`);
const getArticlesStmt = db.prepare('SELECT * FROM articles WHERE 1=1');

// basic scraper for a few known structured pages (Infosys PDF pages or html)
async function scrapeInfosysPdf(url){
  // For PDFs we only store meta (title/source). Full text extraction requires PDF parsing (out of scope)
  return {
    title: url.split('/').pop(),
    author: 'Infosys',
    category: 'policy',
    date: new Date().toISOString().slice(0,10),
    tags: ['infosys','policy'],
    img: 'https://images.unsplash.com/photo-1508385082359-f11d1f35b7d5?q=80&w=800&auto=format&fit=crop',
    source: url,
    content: 'Official policy/document (PDF) — link provided.'
  }
}

async function scrapeArticleHtml(url){
  try {
    const r = await axios.get(url, { timeout: 10000, headers:{'User-Agent':'StandingOrdersBot/1.0 (+your-email)'}});
    const $ = cheerio.load(r.data);
    // best-effort scraping
    const title = $('meta[property="og:title"]').attr('content') || $('title').text() || $('h1').first().text();
    const desc = $('meta[name="description"]').attr('content') || $('p').first().text() || '';
    const author = $('meta[name="author"]').attr('content') || $('.author, .byline').first().text() || 'Unknown';
    let img = $('meta[property="og:image"]').attr('content') || $('img').first().attr('src') || '';
    if(img && img.startsWith('//')) img = 'https:' + img;
    return {
      title: (title||url).trim(),
      author: (author||'Unknown').trim(),
      category: 'news',
      date: new Date().toISOString().slice(0,10),
      tags: ['scraped'],
      img: img || 'https://images.unsplash.com/photo-1508385082359-f11d1f35b7d5?q=80&w=800&auto=format&fit=crop',
      source: url,
      content: (desc||'').trim()
    }
  } catch(err){
    console.error('scrape error',url,err.message);
    return null;
  }
}

// endpoint: fetch + persist article by URL (demo)
app.post('/api/fetch-url', async (req,res)=>{
  const { url } = req.body;
  if(!url) return res.status(400).json({error:'url required'});
  let article = null;
  if(url.toLowerCase().endsWith('.pdf')){
    article = await scrapeInfosysPdf(url);
  } else {
    article = await scrapeArticleHtml(url);
  }
  if(!article) return res.status(500).json({error:'scrape failed'});
  article.fetched_at = new Date().toISOString();
  article.tags = (article.tags||[]).join(',');
  try {
    upsertArticle.run(article);
  } catch(e){ console.warn('upsert fail',e.message) }
  res.json({ok:true,article});
});

// endpoint: /api/articles
// query params: q, category, page, limit
app.get('/api/articles', (req,res)=>{
  const q = req.query.q || '';
  const category = req.query.category || '';
  const page = parseInt(req.query.page||'1');
  const limit = parseInt(req.query.limit||'12');
  let sql = 'SELECT * FROM articles WHERE 1=1';
  let params = {};
  if(category){
    sql += ' AND category = @category';
    params.category = category;
  }
  if(q){
    sql += ` AND (title LIKE @q OR content LIKE @q OR tags LIKE @q OR author LIKE @q)`;
    params.q = `%${q}%`;
  }
  sql += ' ORDER BY date DESC, id DESC';
  sql += ` LIMIT @limit OFFSET @offset`;
  params.limit = limit;
  params.offset = (page-1)*limit;
  const statement = db.prepare(sql);
  const rows = statement.all(params).map(r => ({...r, tags: (r.tags||'').split(',').filter(Boolean)}));
  const total = db.prepare(`SELECT COUNT(*) as c FROM articles WHERE 1=1 ${category? ' AND category=@category':''} ${q? ' AND (title LIKE @q OR content LIKE @q OR tags LIKE @q OR author LIKE @q)':''}`).get(params)?.c || 0;
  res.json({meta:{total,page,limit},data:rows});
});

// analytics endpoint
app.get('/api/analytics', (req,res)=>{
  const total = db.prepare('SELECT COUNT(*) as c FROM articles').get().c;
  const byCategory = db.prepare('SELECT category, COUNT(*) as c FROM articles GROUP BY category').all();
  // top tags
  const rows = db.prepare('SELECT tags FROM articles').all();
  const counts = {};
  rows.forEach(r=>{
    (r.tags||'').split(',').filter(Boolean).forEach(t => counts[t] = (counts[t]||0)+1);
  })
  const tags = Object.entries(counts).map(([tag,c])=>({tag,c})).sort((a,b)=>b.c-a.c);
  res.json({total,byCategory,tags});
});

// simple seed route to add sample articles (for dev)
app.post('/api/seed-sample', (req,res)=>{
  const sample = req.body.sample || [];
  const now = new Date().toISOString();
  const stmt = db.prepare('INSERT OR IGNORE INTO articles (title,author,category,date,tags,img,source,content,fetched_at) VALUES (@title,@author,@category,@date,@tags,@img,@source,@content,@fetched_at)');
  const tx = db.transaction((items)=>{
    items.forEach(i=>{
      stmt.run({
        title:i.title, author:i.author||'Unknown', category:i.category||'news',
        date:i.date || now.slice(0,10), tags:(i.tags||[]).join(','), img:i.img||'', source:i.source||('seed:'+Math.random()), content:i.content||'', fetched_at:now
      });
    })
  });
  tx(sample);
  res.json({ok:true});
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, ()=>console.log(`API server running on http://localhost:${PORT}`));
