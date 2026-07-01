// Мини-бэкенд для SEO-виджета на paul-liedle.de
// Деплоится отдельно на Railway/Render. Делает 2 вещи:
//  1) /api/fetch?url=...   — скачивает HTML чужого сайта (обход CORS)
//  2) /api/chat            — проксирует запрос к Groq AI за рекомендациями

const http = require('http');
const https = require('https');
const url = require('url');

const GROQ_API_KEY = process.env.GROQ_API_KEY;
const PORT = process.env.PORT || 3000;

// Список доменов, которым разрешено дёргать этот бэкенд (CORS).
// Поставьте сюда свой домен — это базовая защита от чужого паразитного трафика.
const ALLOWED_ORIGINS = [
  'https://paul-liedle.de',
  'https://www.paul-liedle.de',
  'http://localhost:5500', // для локальной разработки/теста
];

function setCors(req, res) {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

// ── Скачать HTML целевого URL ────────────────────────────
function fetchUrl(targetUrl) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(targetUrl); } catch (e) { return reject(new Error('Некорректный URL')); }

    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return reject(new Error('Разрешены только http/https адреса'));
    }

    const isHttps = parsed.protocol === 'https:';
    const lib = isHttps ? https : http;

    const options = {
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'de-DE,de;q=0.9,en;q=0.8',
        'Accept-Encoding': 'identity',
        'Connection': 'close',
        'Cache-Control': 'no-cache',
      },
      timeout: 15000,
    };

    const req = lib.request(options, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        const redirectUrl = res.headers.location.startsWith('http')
          ? res.headers.location
          : `${parsed.protocol}//${parsed.hostname}${res.headers.location}`;
        return fetchUrl(redirectUrl).then(resolve).catch(reject);
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { if (data.length < 2_000_000) data += chunk; });
      res.on('end', () => resolve({ html: data, status: res.statusCode }));
    });

    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout — сайт не отвечает')); });
    req.end();
  });
}

const server = http.createServer((req, res) => {
  const parsed = url.parse(req.url, true);
  setCors(req, res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  // ── /api/fetch ───────────────────────────────────────────
  if (req.method === 'GET' && parsed.pathname === '/api/fetch') {
    const targetUrl = parsed.query.url;
    if (!targetUrl) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Missing url param' }));
    }
    fetchUrl(targetUrl)
      .then(({ html, status }) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ html, status }));
      })
      .catch(err => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
    return;
  }

  // ── /api/chat (Groq proxy для AI-рекомендаций) ──────────
  if (req.method === 'POST' && parsed.pathname === '/api/chat') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      let payload;
      try { payload = JSON.parse(body); } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid JSON' }));
      }

      if (!GROQ_API_KEY) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'GROQ_API_KEY не настроен на сервере' } }));
      }

      const groqBody = JSON.stringify({
        model: 'llama-3.3-70b-versatile',
        max_tokens: payload.max_tokens || 500,
        messages: payload.messages,
        temperature: 0.7,
      });

      const options = {
        hostname: 'api.groq.com',
        path: '/openai/v1/chat/completions',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${GROQ_API_KEY}`,
          'Content-Length': Buffer.byteLength(groqBody),
        },
      };

      const apiReq = https.request(options, (apiRes) => {
        let data = '';
        apiRes.on('data', chunk => data += chunk);
        apiRes.on('end', () => {
          try {
            const groqResponse = JSON.parse(data);
            if (groqResponse.choices && groqResponse.choices[0]) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
                content: [{ type: 'text', text: groqResponse.choices[0].message.content }]
              }));
            } else {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { message: groqResponse.error?.message || 'Groq API error' } }));
            }
          } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Failed to parse Groq response' } }));
          }
        });
      });

      apiReq.on('error', (e) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: e.message } }));
      });

      apiReq.write(groqBody);
      apiReq.end();
    });
    return;
  }

  // ── health check ─────────────────────────────────────────
  if (req.method === 'GET' && parsed.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('SEO widget backend is running ✅');
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, () => {
  console.log(`✅ SEO widget backend — http://localhost:${PORT}`);
});
