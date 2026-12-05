const { initDatabase } = require('./core/db');
const { loadFeatures } = require('./core/feature-loader');
const { createRouter } = require('./core/router');
const { RateLimiter } = require('./core/rate-limiter');
const { initScheduler } = require('./core/scheduler');
const { createWhatsApp } = require('./core/whatsapp');
const logger = require('./core/logger');
const notifier = require('./utils/notifier');

const db = initDatabase();
const features = loadFeatures(db);
const rateLimiter = new RateLimiter();
const router = createRouter({ db, features, rateLimiter });

// Reconnecting is handled inside core/whatsapp.js; the process only exits on crashes (systemd respawns it).
const client = createWhatsApp({
  onMessage: (msg) => router.handleMessage(msg)
    .catch((err) => logger.error(`Message handler error: ${err.stack || err.message}`)),
});
initScheduler(db, features, { client });

logger.info(`Features loaded: ${[...features.keys()].join(', ') || '(none)'}`);

let isShuttingDown = false;

async function exit(code, reason) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  if (code === 0) logger.info(`Shutdown: ${reason}`);
  else logger.error(`Exiting (${code}): ${reason}`);
  client.stop();
  try { db.close(); } catch (_) {}
  process.exit(code);
}

process.on('SIGINT', () => { console.log('\n🛑 Menerima SIGINT, mematikan bot...'); exit(0, 'SIGINT'); });
process.on('SIGTERM', () => exit(0, 'SIGTERM'));

process.on('uncaughtException', async (err) => {
  console.error('❌ Uncaught exception:', err.message);
  logger.error(`Uncaught exception: ${err.stack || err.message}`);
  await notifier.alertCrash(`uncaughtException: ${err.message}`).catch(() => {});
  await exit(1, 'uncaughtException');
});

process.on('unhandledRejection', async (err) => {
  const msg = err && err.stack ? err.stack : String(err);
  console.error('❌ Unhandled rejection:', msg);
  logger.error(`Unhandled rejection: ${msg}`);
  await notifier.alertCrash(`unhandledRejection: ${err && err.message ? err.message : String(err)}`).catch(() => {});
  await exit(1, 'unhandledRejection');
});

logger.info('Bot started');
console.log('🚀 Memulai bot...');
client.start().catch(async (err) => {
  logger.error(`WhatsApp start failed: ${err.stack || err.message}`);
  await notifier.alertCrash(`start: ${err.message}`).catch(() => {});
  await exit(1, 'start failed');
});
