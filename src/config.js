require('dotenv').config();

const superAdminUserId = parseInt(process.env.SUPER_ADMIN_USER_ID, 10) || 0;

const aiEnabled = process.env.AI_ENABLED === 'true';
const aiProvider = process.env.AI_PROVIDER || 'ollama';
const aiModel = process.env.AI_MODEL || 'llama3.2';
const aiApiUrl = process.env.AI_API_URL || 'http://localhost:11434/v1';
const aiApiKey = process.env.AI_API_KEY || '';

// Bot's own WhatsApp number (digits, with country code). Set → link with a pairing code instead of a QR.
const waPairingNumber = (process.env.WA_PAIRING_NUMBER || '').replace(/\D/g, '');

const notifyTelegramToken = process.env.NOTIFY_TELEGRAM_TOKEN || '';
const notifyTelegramChatId = process.env.NOTIFY_TELEGRAM_CHAT_ID || '';

module.exports = {
  // Bot config
  commandPrefix: '.',
  timezone: 'Asia/Jakarta',
  locale: 'id-ID',

  // Super admin
  superAdminUserId,

  // AI
  ai: {
    enabled: aiEnabled,
    provider: aiProvider,
    model: aiModel,
    apiUrl: aiApiUrl,
    apiKey: aiApiKey,
  },

  whatsapp: {
    pairingNumber: waPairingNumber,
  },

  // External notifier (Telegram)
  notify: {
    telegram: {
      token: notifyTelegramToken,
      chatId: notifyTelegramChatId,
    },
  },

  // Rate limits
  rateLimits: {
    publicCommand: { max: 1, windowMs: 60_000 },
    futurePublicCommand: { max: 2, windowMs: 60_000 },
    unregisteredRejection: { max: 1, windowMs: 60_000 }
  }
};
