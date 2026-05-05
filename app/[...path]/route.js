/**
 * app/[...path]/route.js
 *
 * Catch-all Route Handler (Next.js 14 App Router).
 * Handles ALL paths: /, /watch, /login, /profile, etc.
 *
 * Flow:
 *   LG WebOS TV  →  Vercel Proxy (this file)  →  m.facebook.com
 *
 * The proxy:
 *   1. Replaces the LG webOS User-Agent with Chrome/Windows
 *   2. Forwards cookies (login session)
 *   3. Rewrites HTML response so all links stay inside the proxy
 *   4. Streams non-HTML (images, video, JS, CSS) directly through
 */

const TARGET = 'https://m.facebook.com';

// Same User-Agent strategy as the fixes.py WAF bypass
const PROXY_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/120.0.0.0 Safari/537.36';

const PROXY_HEADERS = {
  'User-Agent': PROXY_UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
  'Sec-Ch-Ua': '"Not:A-Brand";v="99", "Chromium";v="120", "Google Chrome";v="120"',
  'Sec-Ch-Ua-Mobile': '?0',
  'Sec-Ch-Ua-Platform': '"Windows"',
  DNT: '1',
  'Upgrade-Insecure-Requests': '1',
};

// Facebook's CDN domains — these load directly from the TV (no proxy needed)
// They don't do browser-detection, so we don't rewrite them
const CDN_DOMAINS = [
  'fbcdn.net',
  'fbsbx.com',
  'akamaihd.net',
  'fbstatic-a.akamaihd.net',
  'lookaside.fbsbx.com',
];

/**
 * Rewrite all Facebook HTML/URL references to go through this proxy.
 * CDN assets (images, videos, JS bundles) are left as-is (load directly).
 */
function rewriteHtml(html, proxyOrigin) {
  // Absolute HTTPS Facebook URLs → proxy origin
  html = html.replaceAll('https://m.facebook.com', proxyOrigin);
  html = html.replaceAll('https://www.facebook.com', proxyOrigin);
  html = html.replaceAll('https://touch.facebook.com', proxyOrigin);
  html = html.replaceAll('https://free.facebook.com', proxyOrigin);

  // JSON-encoded variants (used in inline <script> tags)
  const encProxyOrigin = proxyOrigin.replace(/\//g, '\\/').replace(/:/g, '\\:');
  html = html.replaceAll('https:\\/\\/m.facebook.com', encProxyOrigin);
  html = html.replaceAll('https:\\/\\/www.facebook.com', encProxyOrigin);

  // Protocol-relative: //m.facebook.com → PROXY_ORIGIN (strip //)
  html = html.replaceAll('//m.facebook.com', proxyOrigin.replace('https:', '').replace('http:', ''));

  return html;
}

/**
 * Build headers to send to Facebook.
 * Forwards cookies (for login sessions) and Content-Type (for POST forms).
 */
function buildFbHeaders(incomingRequest) {
  const headers = { ...PROXY_HEADERS };

  // Forward login cookies
  const cookie = incomingRequest.headers.get('cookie');
  if (cookie) headers['Cookie'] = cookie;

  // Forward content-type for form submissions
  const ct = incomingRequest.headers.get('content-type');
  if (ct) headers['Content-Type'] = ct;

  // Rewrite Referer to Facebook (not the proxy URL)
  const referer = incomingRequest.headers.get('referer');
  if (referer) {
    const url = new URL(incomingRequest.url);
    headers['Referer'] = referer.replace(url.origin, TARGET);
  }

  return headers;
}

/**
 * Build the outgoing response, forwarding relevant headers.
 */
function buildResponse(fbResponse, body, contentType) {
  const responseHeaders = new Headers();

  // Content type
  if (contentType) responseHeaders.set('Content-Type', contentType);

  // Forward Set-Cookie (so login persists on the TV browser)
  const setCookies = fbResponse.headers.getSetCookie?.() ?? [];
  for (const sc of setCookies) {
    responseHeaders.append('Set-Cookie', sc);
  }

  // CORS — allow TV browser (different origin from Vercel) to talk to proxy
  responseHeaders.set('Access-Control-Allow-Origin', '*');
  responseHeaders.set('Access-Control-Allow-Credentials', 'true');

  // Allow framing inside webOS webview
  responseHeaders.set('X-Frame-Options', 'ALLOWALL');

  // Don't enforce HTTPS-only — TV might hit proxy over HTTP locally
  responseHeaders.set('Content-Security-Policy', '');

  return new Response(body, {
    status: fbResponse.status,
    headers: responseHeaders,
  });
}

async function handler(request, { params }) {
  const pathParts = params?.path ?? [];
  const path = pathParts.join('/');

  // Preserve query string
  const requestUrl = new URL(request.url);
  const qs = requestUrl.search; // includes leading "?"

  const targetUrl = `${TARGET}/${path}${qs}`;

  const fbHeaders = buildFbHeaders(request);

  let body = undefined;
  if (request.method === 'POST') {
    body = await request.arrayBuffer();
  }

  let fbResponse;
  try {
    fbResponse = await fetch(targetUrl, {
      method: request.method,
      headers: fbHeaders,
      body: body ?? undefined,
      redirect: 'follow',
      // Vercel Edge runtime supports streaming
    });
  } catch (err) {
    return new Response(`Proxy error: ${err.message}`, { status: 502 });
  }

  const contentType = fbResponse.headers.get('content-type') ?? '';

  // HTML: rewrite links to stay inside the proxy
  if (contentType.includes('text/html')) {
    const html = await fbResponse.text();
    const rewritten = rewriteHtml(html, requestUrl.origin);
    return buildResponse(fbResponse, rewritten, contentType);
  }

  // Everything else (images, video, CSS, JS): pass through transparently
  // These load fine on the TV browser without UA spoofing
  return buildResponse(fbResponse, fbResponse.body, contentType);
}

// Export handlers for all HTTP methods
export const GET    = handler;
export const POST   = handler;
export const PUT    = handler;
export const DELETE = handler;
export const HEAD   = handler;
export const OPTIONS = () => new Response(null, {
  status: 204,
  headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,HEAD,OPTIONS' },
});

// Vercel config: run at edge for lowest latency + streaming support
export const runtime = 'edge';
export const dynamic = 'force-dynamic';
