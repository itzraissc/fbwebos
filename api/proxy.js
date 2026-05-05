import https from 'https';

/**
 * Proxy Reverso Industrial para o WebOS TV - Facebook
 *
 * Problemas resolvidos:
 * 1. m.facebook.com vs www.facebook.com: O login mobile usa m.facebook.com.
 *    Requests que iam parar em www.facebook.com quebravam a session.
 * 2. HEAD 400: O WebAppManager da LG envia HEAD antes de GET para testar
 *    disponibilidade. O nosso handler não tratava isso e o FB retornava 400.
 * 3. Cookie Domain Binding: Cookies setados como Domain=.facebook.com eram
 *    rejeitados pelo browser da TV pois o host é fbwebos.vercel.app.
 * 4. Location Redirect Escape: Após login, o FB redirecionava para
 *    https://m.facebook.com/ (URL absoluta), tirando a TV do proxy.
 * 5. Brotli Encoding: Chromium 53/79 não decodifica Brotli confiável.
 *    Removemos 'br' do Accept-Encoding antes de repassar ao FB.
 * 6. two_step_verification escape: O fluxo de 2FA redirecionava para
 *    www.facebook.com diretamente. Agora interceptamos e reescrevemos.
 */

const FACEBOOK_HOSTS = new Set([
  'm.facebook.com',
  'www.facebook.com',
  'facebook.com',
  'web.facebook.com',
]);

// CRÍTICO: www.facebook.com serve o React/Comet (versão completa)
// m.facebook.com com UA Mobile serve o Facebook Lite (KaiOS) que precisa de WebSocket
// WebSocket NÃO funciona em Vercel Serverless Functions -> usa www + Desktop UA
const DEFAULT_TARGET = 'www.facebook.com';

// UA Desktop força o FB a servir o React Comet completo
// Chromium 79 da TV renderiza React/ES5 sem problemas
const SPOOFED_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function stripBrotli(acceptEncoding) {
  if (!acceptEncoding) return 'gzip, deflate';
  const stripped = acceptEncoding
    .split(',')
    .map(s => s.trim())
    .filter(s => s && !s.startsWith('br'))
    .join(', ');
  return stripped || 'gzip, deflate';
}

function rewriteLocationHeader(location, proxyHost) {
  if (!location) return location;
  // Reescreve qualquer URL absoluta do Facebook para relativa ao proxy
  for (const host of FACEBOOK_HOSTS) {
    const patterns = [
      new RegExp(`^https?://${host.replace('.', '\\.')}`, 'i'),
    ];
    for (const pattern of patterns) {
      if (pattern.test(location)) {
        // Mantém path+query, descarta host
        try {
          const parsed = new URL(location);
          return parsed.pathname + parsed.search + parsed.hash;
        } catch {
          return location.replace(pattern, '');
        }
      }
    }
  }
  return location;
}

function rewriteSetCookieHeaders(cookies, proxyHost) {
  if (!cookies) return cookies;
  const arr = Array.isArray(cookies) ? cookies : [cookies];
  return arr.map(cookie => {
    return cookie
      // Remove Domain= binding do facebook para o proxy aceitar
      .replace(/;\s*Domain=[^;]*/gi, '')
      // Remove Secure se quisermos debugging (comentar em produção real)
      // .replace(/;\s*Secure/gi, '')
      // Remove SameSite=None pois causa problemas em contextos não-HTTPS do WebOS
      .replace(/;\s*SameSite=None/gi, '');
  });
}

function determineTargetHost(reqUrl) {
  // Sempre www.facebook.com - serve React/Comet completo
  // m.facebook.com serve Lite (KaiOS) que requer WebSocket (não suportado em Vercel)
  return DEFAULT_TARGET;
}

export default async function handler(req, res) {
  // [BUG FIX] Tratamento correto de HEAD requests que o WebAppManager da LG envia
  // O FB retornava 400 em todos os HEAD, fazendo a TV pensar que o proxy estava offline
  if (req.method === 'HEAD') {
    res.writeHead(200, {
      'content-type': 'text/html',
      'cache-control': 'no-cache',
    });
    res.end();
    return;
  }

  try {
    const targetHost = determineTargetHost(req.url, req.headers);
    
    // Preserva path completo incluindo query string
    let targetPath = req.url || '/';
    // Remove o prefixo de rota se houver (quando Next.js ainda estava presente)
    if (targetPath.startsWith('/api/proxy')) {
      targetPath = targetPath.replace('/api/proxy', '') || '/';
    }

    // Build dos headers sem vazar identidade de proxy
    const forwardHeaders = { ...req.headers };
    
    // Headers que revelam infraestrutura Vercel - remover todos
    const headersToDelete = [
      'x-vercel-id',
      'x-vercel-forwarded-for', 
      'x-vercel-deployment-url',
      'x-vercel-trace',
      'x-forwarded-host',
      'connection',
      'upgrade-insecure-requests', // Pode causar redirect loop
    ];
    headersToDelete.forEach(h => delete forwardHeaders[h]);

    // Sobrescreve headers críticos
    forwardHeaders['host'] = targetHost;
    forwardHeaders['origin'] = `https://${targetHost}`;
    forwardHeaders['referer'] = `https://${targetHost}${targetPath}`;
    forwardHeaders['user-agent'] = SPOOFED_UA;
    forwardHeaders['accept-encoding'] = stripBrotli(req.headers['accept-encoding']);
    forwardHeaders['x-forwarded-for'] = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '0.0.0.0';
    
    // Garante que o Facebook sirva versão em Português do Brasil
    if (!forwardHeaders['accept-language']) {
      forwardHeaders['accept-language'] = 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7';
    }

    const options = {
      hostname: targetHost,
      port: 443,
      path: targetPath,
      method: req.method,
      headers: forwardHeaders,
      timeout: 20000,
    };

    await new Promise((resolve, reject) => {
      const proxyReq = https.request(options, (proxyRes) => {
        const resHeaders = { ...proxyRes.headers };

        // Strip de headers de segurança que bloqueiam execução no WebOS
        delete resHeaders['strict-transport-security'];
        delete resHeaders['content-security-policy'];
        delete resHeaders['content-security-policy-report-only'];
        delete resHeaders['x-frame-options'];
        delete resHeaders['x-xss-protection'];

        // [BUG FIX] Reescrever Location para manter TV dentro do proxy
        if (resHeaders['location']) {
          resHeaders['location'] = rewriteLocationHeader(resHeaders['location'], req.headers.host);
        }

        // [BUG FIX] Corrigir Set-Cookie para que o browser da TV aceite
        if (resHeaders['set-cookie']) {
          resHeaders['set-cookie'] = rewriteSetCookieHeaders(resHeaders['set-cookie'], req.headers.host);
        }

        // Adicionar CORS permissivo para assets externos (static.xx.fbcdn.net)
        resHeaders['access-control-allow-origin'] = '*';

        res.writeHead(proxyRes.statusCode, resHeaders);
        
        // Stream não-bloqueante evita acumular payload em RAM (crítico para Vercel free tier)
        proxyRes.pipe(res, { end: true });
        proxyRes.on('end', resolve);
        proxyRes.on('error', reject);
      });

      proxyReq.on('error', (err) => {
        console.error('[ProxyReq Error]', err.message);
        reject(err);
      });

      proxyReq.on('timeout', () => {
        proxyReq.destroy(new Error('upstream_timeout'));
      });

      // Pipe do body para métodos com payload
      if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
        req.pipe(proxyReq, { end: true });
        req.on('error', reject);
      } else {
        proxyReq.end();
      }
    });

  } catch (err) {
    const msg = err.message || 'unknown';
    console.error('[Handler Error]', msg);

    if (!res.headersSent) {
      if (msg === 'upstream_timeout') {
        res.writeHead(504, { 'content-type': 'text/plain' });
        res.end('Gateway Timeout: Facebook demorou mais de 20s para responder.');
      } else {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end(`Bad Gateway: ${msg}`);
      }
    }
  }
}
