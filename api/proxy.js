import https from 'https';
import http from 'http';

// [PROXY ROBUSTO DE ESCALA DE PRODUÇÃO]
// Este proxy atua como um Anti-WAF intermediário. Resolve 3 problemas Críticos do WebOS:
// 1. Brotli (br) Exception: Chromium 53 engasga em compressões modernas. Forçamos gzip.
// 2. UA Spoofing Real: O Facebook Server-Side verifica o cabeçalho Inicial. Alteramos on-the-fly.
// 3. CORS & Origin Policies: Sobrescrevemos os cabeçalhos de resposta para enganar bloqueios.

export default async function handler(req, res) {
  try {
    const TARGET_HOST = 'www.facebook.com'; // Ou m.facebook.com dependendo da performance alvo
    const url = new URL(req.url, `https://${req.headers.host}`);
    
    // Caminho real da requisição original
    const targetPath = url.search ? `${url.pathname}${url.search}` : url.pathname;

    // Removemos os encodings perigosos para a TV. 
    // Só aceitamos gzip ou identity.
    let acceptEncoding = req.headers['accept-encoding'] || '';
    if (acceptEncoding.includes('br')) {
      acceptEncoding = acceptEncoding.replace(/\bbr\b/g, '').replace(/,\s*,/g, ',').trim();
    }
    if (!acceptEncoding) acceptEncoding = 'gzip, deflate';

    // UA Spoofing Server-side estrito
    // Mentinos para o Facebook que somos um Chrome 110 padrão (estável, flexível, mas sem expor "SmartTV")
    const SPOOFED_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/110.0.0.0 Safari/537.36';

    const headers = {
      ...req.headers,
      'host': TARGET_HOST,
      'origin': `https://${TARGET_HOST}`,
      'referer': `https://${TARGET_HOST}${targetPath}`,
      'user-agent': SPOOFED_UA,
      'accept-encoding': acceptEncoding, // Bypass crítico de Brotli/Gzip exception na TV
      'x-forwarded-for': req.headers['x-forwarded-for'] || req.socket.remoteAddress,
    };

    // Remove headers que entregam que somos um proxy proxy
    delete headers['x-vercel-id'];
    delete headers['x-vercel-forwarded-for'];
    delete headers['connection'];

    const options = {
      hostname: TARGET_HOST,
      port: 443,
      path: targetPath,
      method: req.method,
      headers: headers,
    };

    const proxyReq = https.request(options, (proxyRes) => {
      // Remover cabeçalhos de restrição que possam quebrar iframe ou execução na TV
      const resHeaders = { ...proxyRes.headers };
      delete resHeaders['strict-transport-security'];
      delete resHeaders['content-security-policy'];
      delete resHeaders['content-security-policy-report-only'];
      delete resHeaders['x-frame-options'];

      // [CRÍTICO] Prender o redirecionamento: impedir de pular pro 'm.facebook.com' real
      if (resHeaders.location) {
        resHeaders.location = resHeaders.location
          .replace(/^https?:\/\/(www\.)?facebook\.com/i, '')
          .replace(/^https?:\/\/m\.facebook\.com/i, '');
        if (!resHeaders.location.startsWith('http') && !resHeaders.location.startsWith('/')) {
          resHeaders.location = '/' + resHeaders.location;
        }
      }

      // [CRÍTICO] Prender Cookies Pessoais: corrigir domínio .facebook.com
      if (resHeaders['set-cookie']) {
        let cookies = resHeaders['set-cookie'];
        if (!Array.isArray(cookies)) cookies = [cookies];
        resHeaders['set-cookie'] = cookies.map(c => {
          return c.replace(/Domain=(.*?)(;|$)/gi, `Domain=${req.headers.host}$2`);
        });
      }
      
      res.writeHead(proxyRes.statusCode, resHeaders);
      
      // Streaming non-blocking do corpo da resposta para TV
      proxyRes.pipe(res, { end: true });
    });

    proxyReq.on('error', (err) => {
      console.error('[Proxy Error]', err);
      if (!res.headersSent) {
        res.status(502).send(`Proxy Error: ${err.message}`);
      }
    });

    // Timeout brutal para conexões de TV (prevenir deadlocks async)
    proxyReq.setTimeout(15000, () => {
      proxyReq.destroy(new Error('Proxy connection timeout'));
    });

    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
      req.pipe(proxyReq, { end: true });
    } else {
      proxyReq.end();
    }
  } catch (error) {
    console.error('[Handler Error]', error);
    res.status(500).json({ error: 'Internal Server Proxy Error' });
  }
}
