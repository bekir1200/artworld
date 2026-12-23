require('./config/env');
const http = require('node:http');
const { handleRequest } = require('./site-handler');
const { runScheduledTasks } = require('./routes/scheduled-tasks');

// Vercel bu dosyayı bir işleyici (handler) olarak alır: yalnızca handleRequest dışa aktarılır.
// Sunucu ve zamanlayıcılar yalnızca "npm start" (node server.js) ile doğrudan çalıştırıldığında başlar.
module.exports = handleRequest;

if (require.main === module) {
  const port = Number(process.env.PORT || 3003);
  http.createServer(handleRequest).listen(port, () => console.log(`Art World TV hazır: http://localhost:${port}`));

  // İsteğe bağlı HTTPS (ör. Cloudflare "Full" modunda kaynak sunucuya şifreli bağlantı için).
  // HTTPS_PORT ve TLS_PFX_FILE tanımlıysa açılır; PFX parolası TLS_PFX_PASSPHRASE ile verilir.
  const httpsPort = Number(process.env.HTTPS_PORT || 0);
  if (httpsPort && process.env.TLS_PFX_FILE) {
    const https = require('node:https');
    const fs = require('node:fs');
    const tls = { pfx: fs.readFileSync(process.env.TLS_PFX_FILE), passphrase: process.env.TLS_PFX_PASSPHRASE || '' };
    https.createServer(tls, handleRequest).listen(httpsPort, () => console.log(`HTTPS hazır: port ${httpsPort}`));
  }

  const scheduleTimer = setInterval(() => {
    runScheduledTasks().catch((error) => console.error('Zamanlanmış işler çalıştırılamadı:', error?.stack || error));
  }, 60_000);
  scheduleTimer.unref();
}
