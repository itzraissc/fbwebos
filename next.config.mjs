/** @type {import('next').NextConfig} */
const nextConfig = {
  // Allow the proxy to fetch from m.facebook.com
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
        ],
      },
    ];
  },
};

export default nextConfig;
