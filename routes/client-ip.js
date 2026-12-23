'use strict';

const net = require('net');

// Cloudflare'in yayımladığı kenar sunucu aralıkları (https://www.cloudflare.com/ips/).
const CLOUDFLARE_RANGES = {
  ipv4: ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
    '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
    '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'],
  ipv6: ['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32',
    '2a06:98c0::/29', '2c0f:f248::/32']
};
const cloudflare = new net.BlockList();
CLOUDFLARE_RANGES.ipv4.forEach((cidr) => { const [a, p] = cidr.split('/'); cloudflare.addSubnet(a, Number(p), 'ipv4'); });
CLOUDFLARE_RANGES.ipv6.forEach((cidr) => { const [a, p] = cidr.split('/'); cloudflare.addSubnet(a, Number(p), 'ipv6'); });

function fromCloudflare(ip) {
  const type = net.isIPv4(ip) ? 'ipv4' : net.isIPv6(ip) ? 'ipv6' : '';
  return Boolean(type) && cloudflare.check(ip, type);
}

// İstemci IP'si. Vercel'de istek platformun proxy'sinden gelir; x-real-ip / x-vercel-forwarded-for başlıklarını
// Vercel'in kenar sunucusu kendisi yazar (istemcinin gönderdiği değerin üzerine), bu yüzden yalnız Vercel'de
// güvenilir. Cloudflare arkasında cf-connecting-ip yalnız bağlantı gerçekten Cloudflare aralığından geliyorsa
// okunur. Diğer durumlarda istemcinin uydurabileceği başlıklara bakılmaz; soket adresi kullanılır.
function clientIp(req) {
  if (process.env.VERCEL === '1') {
    const header = req.headers['x-real-ip'] || String(req.headers['x-vercel-forwarded-for'] || '').split(',')[0];
    const value = String(header || '').trim();
    if (value) return value;
  }
  let ip = String((req.socket && req.socket.remoteAddress) || '');
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip && fromCloudflare(ip)) {
    const real = String(req.headers['cf-connecting-ip'] || '').trim();
    if (net.isIP(real)) return real;
  }
  return ip || 'unknown';
}

module.exports = { clientIp };
