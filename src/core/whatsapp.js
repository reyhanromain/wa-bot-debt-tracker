/**
 * WhatsApp connection through Baileys (WhatsApp's multi-device protocol over a WebSocket, no browser).
 *
 * Commands and scheduled jobs never touch Baileys: they get message objects shaped like the ones the bot
 * used under whatsapp-web.js (body, from, author, fromMe, mentionedIds, mentions, reply(), getChat()) and a
 * client with sendMessage(jid, text, { mentions }). Users are identified by their LID (`<digits>@lid`),
 * the form the database already holds; phone-number JIDs are mapped to LIDs where WhatsApp still sends them.
 *
 * Linking: when there is no session, a pairing code (WA_PAIRING_NUMBER set) or else a QR code is sent to
 * Telegram and printed to stdout. The connection
 * reconnects on its own; it alerts on Telegram only when it stays down for a while.
 */

const fs = require('fs');
const path = require('path');
const pino = require('pino');
const qrcodeTerminal = require('qrcode-terminal');
const config = require('../config');
const logger = require('./logger');
const notifier = require('../utils/notifier');

const AUTH_DIR = path.join(__dirname, '..', '..', 'data', 'baileys_auth');

/** Waits before the next pairing code / QR when the previous one expired unused. */
const LINK_BACKOFF_MS = [0, 5, 15, 30, 60].map((m) => m * 60_000);
const RECONNECT_MAX_MS = 60_000;
/** A disconnection is reported on Telegram only when it lasts this long (Baileys reconnects often). */
const DOWN_ALERT_MS = 2 * 60_000;
const GROUP_CACHE_MS = 10 * 60_000;
/** Messages we sent, kept so WhatsApp can ask for a resend (a recipient failed to decrypt). */
const SENT_CACHE_MAX = 500;

// ─── Pure helpers (no Baileys needed; covered by test-init.js) ───

/** user@server without the device part: 123:4@lid → 123@lid. */
function normalizeJid(jid) {
  if (!jid) return null;
  return jid.replace(/:\d+(?=@)/, '');
}

function isLid(jid) {
  return Boolean(jid) && jid.endsWith('@lid');
}

/** The part of a message that carries text and mentions, or undefined. */
function textContent(message) {
  if (!message) return undefined;
  const inner = message.ephemeralMessage?.message || message.viewOnceMessage?.message
    || message.viewOnceMessageV2?.message || message.documentWithCaptionMessage?.message;
  if (inner) return textContent(inner);
  if (typeof message.conversation === 'string') return { text: message.conversation, contextInfo: undefined };
  for (const key of ['extendedTextMessage', 'imageMessage', 'videoMessage', 'documentMessage']) {
    const part = message[key];
    if (part) return { text: part.text ?? part.caption ?? '', contextInfo: part.contextInfo };
  }
  return undefined;
}

/** The sender as WhatsApp sent it: the LID when the key carries one, else the phone-number JID. */
function rawSender(key) {
  const candidates = [key.participant, key.participantAlt];
  if (!key.remoteJid?.endsWith('@g.us')) candidates.push(key.remoteJid, key.remoteJidAlt);
  const ids = candidates.filter(Boolean).map(normalizeJid);
  return ids.find(isLid) || ids[0] || null;
}

// ─── Connection ───

function createWhatsApp({ onMessage }) {
  let baileys = null; // the ESM module, loaded in start()
  let sock = null;
  let connected = false;
  let stopped = false;
  let reconnectDelay = 1000;
  let linkAttempts = 0;
  let nextLinkAt = 0;
  let downTimer = null;
  let alertedDown = false;
  let announced = false;

  const groups = new Map(); // jid → { meta, at }
  const sent = new Map(); // message id → proto message
  const pushNames = new Map(); // LID → name the user set in WhatsApp

  function schedule(delayMs) {
    if (stopped) return;
    setTimeout(() => connect().catch((err) => {
      logger.error(`WhatsApp connect failed: ${err.stack || err.message}`);
      schedule(nextReconnectDelay());
    }), delayMs);
  }

  function nextReconnectDelay() {
    const delay = reconnectDelay;
    reconnectDelay = Math.min(delay * 2, RECONNECT_MAX_MS);
    return delay;
  }

  async function connect() {
    if (stopped) return;
    fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
    const { default: makeWASocket, Browsers, useMultiFileAuthState } = baileys;
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const s = makeWASocket({
      auth: state,
      logger: pino({ level: 'warn' }),
      browser: Browsers.ubuntu('Chrome'),
      // Linked to a phone that is also used by a person: do not show it online or mute its notifications.
      markOnlineOnConnect: false,
      syncFullHistory: false,
      getMessage: async (key) => sent.get(key.id),
      cachedGroupMetadata: async (jid) => groups.get(jid)?.meta,
    });
    sock = s;
    let prompted = false; // a pairing code or QR was sent for this socket
    // Linked once WhatsApp has given us an identity (creds.registered is only set by pairing-code linking).
    const linked = () => Boolean(state.creds.me?.id);

    s.ev.on('creds.update', saveCreds);

    s.ev.on('connection.update', (update) => {
      if (s !== sock) return; // an old socket
      if (update.qr && !linked()) {
        if (!prompted && Date.now() < nextLinkAt) {
          // The last code/QR expired unused: wait instead of filling Telegram with codes.
          logger.info(`WhatsApp not linked; next link prompt in ${Math.round((nextLinkAt - Date.now()) / 60_000)} min`);
          sock = null;
          s.end(undefined);
          schedule(nextLinkAt - Date.now());
          return;
        }
        if (config.whatsapp.pairingNumber) {
          if (!prompted) sendPairingCode(s);
        } else {
          showQr(update.qr, !prompted);
        }
        prompted = true;
      }
      if (update.connection === 'open') opened();
      if (update.connection === 'close') {
        const status = update.lastDisconnect?.error?.output?.statusCode;
        closed(status, update.lastDisconnect?.error?.message, linked(), prompted);
      }
    });

    s.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify') return; // 'append' = our own sends and history
      for (const raw of messages) {
        handleIncoming(s, raw).catch((err) => logger.error(`Incoming message error: ${err.stack || err.message}`));
      }
    });

    for (const event of ['groups.update', 'group-participants.update']) {
      s.ev.on(event, (updates) => {
        for (const u of [].concat(updates)) groups.delete(u.id);
      });
    }
  }

  /** Minutes until the next pairing code / QR may be sent; starts the backoff for this one. */
  function startLinkBackoff() {
    const wait = LINK_BACKOFF_MS[Math.min(linkAttempts + 1, LINK_BACKOFF_MS.length - 1)];
    linkAttempts += 1;
    nextLinkAt = Date.now() + wait;
    return Math.round(wait / 60_000);
  }

  function showQr(qr, toTelegram) {
    console.log('🔷 Scan QR code di bawah ini dengan WhatsApp Anda:');
    qrcodeTerminal.generate(qr, { small: true });
    logger.info('QR code displayed — waiting for scan');
    if (!toTelegram) return;
    const waitMin = startLinkBackoff();
    notifier.sendQR(qr, `Berlaku ±1 menit. Kalau terlewat, QR baru dikirim ±${waitMin} menit lagi (atau ./bot.sh restart).`)
      .catch(() => {});
  }

  async function sendPairingCode(s) {
    try {
      // Sent as one monospace word without a dash: tapping it in Telegram copies it, ready to paste in WhatsApp.
      const code = await s.requestPairingCode(config.whatsapp.pairingNumber);
      const waitMin = startLinkBackoff();
      console.log(`🔗 Kode tautan WhatsApp: ${code}`);
      logger.info('Pairing code sent — waiting for it to be entered');
      await notifier.sendText([
        '🔗 Kode tautan WA bot (ketuk untuk menyalin):',
        `\`${code}\``,
        '',
        'Di HP nomor bot: WhatsApp → Perangkat tertaut → Tautkan perangkat → *Tautkan dengan nomor telepon saja* → masukkan kode.',
        `Berlaku beberapa menit. Kalau terlewat, kode baru dikirim ±${waitMin} menit lagi (atau ./bot.sh restart).`,
      ].join('\n'));
    } catch (err) {
      logger.error(`Requesting pairing code failed: ${err.message}`);
    }
  }

  function opened() {
    connected = true;
    reconnectDelay = 1000;
    linkAttempts = 0;
    nextLinkAt = 0;
    clearTimeout(downTimer);
    downTimer = null;
    console.log('✅ Bot siap!');
    logger.info('Bot ready — connected to WhatsApp');
    if (!announced || alertedDown) notifier.alertReady().catch(() => {});
    announced = true;
    alertedDown = false;
  }

  function closed(status, reason, wasLinked, prompted) {
    connected = false;
    sock = null;
    logger.warn(`WhatsApp closed (${status ?? '?'}): ${reason ?? ''}`);
    if (stopped) return;
    const { DisconnectReason } = baileys;
    if (status === DisconnectReason.restartRequired) {
      schedule(0); // normal right after linking
      return;
    }
    if (status === DisconnectReason.loggedOut) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      if (wasLinked) {
        // The linked device was removed on the phone (or WhatsApp ended the session): link again.
        notifier.sendText('⚠️ *WA bot ter-logout* (perangkat tertaut dihapus?). Kode tautan/QR baru menyusul di chat ini.').catch(() => {});
        linkAttempts = 0;
        nextLinkAt = 0;
        schedule(1000);
        return;
      }
    }
    if (!wasLinked) {
      // Not linked (the code/QR expired): come back when the next one is due, no down alerts.
      schedule(prompted ? Math.max(nextLinkAt - Date.now(), 1000) : nextReconnectDelay());
      return;
    }
    if (!downTimer && announced) {
      downTimer = setTimeout(() => {
        alertedDown = true;
        notifier.alertDisconnect(`${status ?? '?'} ${reason ?? ''}`.trim()).catch(() => {});
      }, DOWN_ALERT_MS);
    }
    schedule(nextReconnectDelay());
  }

  /** The LID for a user JID; a phone-number JID that WhatsApp has no LID for is returned as is. */
  async function toLid(s, jid) {
    const user = normalizeJid(jid);
    if (!user || isLid(user) || !user.endsWith('@s.whatsapp.net')) return user;
    const lid = await s.signalRepository.lidMapping.getLIDForPN(user).catch(() => null);
    if (lid) return normalizeJid(lid);
    logger.warn(`No LID known for ${user}; using the phone-number JID`);
    return user;
  }

  async function groupMeta(s, jid) {
    const cached = groups.get(jid);
    if (cached && Date.now() - cached.at < GROUP_CACHE_MS) return cached.meta;
    try {
      const meta = await s.groupMetadata(jid);
      groups.set(jid, { meta, at: Date.now() });
      return meta;
    } catch (err) {
      logger.warn(`groupMetadata ${jid} failed: ${err.message}`);
      return cached?.meta;
    }
  }

  async function send(jid, content, options) {
    const s = sock;
    if (!s || !connected) throw new Error('WhatsApp not connected');
    // linkPreview: null — no server-side fetch of the first URL in the text (an AI answer may contain one).
    const msg = await s.sendMessage(jid, { ...content, linkPreview: null }, options);
    if (msg?.key?.id && msg.message) {
      sent.set(msg.key.id, msg.message);
      if (sent.size > SENT_CACHE_MAX) sent.delete(sent.keys().next().value);
    }
    if (jid.endsWith('@g.us')) {
      const meta = groups.get(jid)?.meta;
      logger.botReply({ groupId: jid, groupName: meta?.subject || jid, text: content.text });
    }
    return msg;
  }

  async function handleIncoming(s, raw) {
    const key = raw.key;
    if (!key?.remoteJid || !raw.message) return;
    const content = textContent(raw.message);
    if (!content) return;

    const from = key.remoteJid;
    const author = await toLid(s, rawSender(key));
    if (author && raw.pushName) pushNames.set(author, raw.pushName);

    const mentionedIds = [];
    for (const jid of content.contextInfo?.mentionedJid || []) {
      mentionedIds.push(await toLid(s, jid));
    }

    const msg = {
      id: key.id,
      body: content.text,
      from,
      to: from,
      author: from.endsWith('@g.us') ? author : undefined,
      fromMe: Boolean(key.fromMe),
      mentionedIds,
      mentions: mentionedIds.map((id) => ({ id, pushname: pushNames.get(id) })),
      reply: (text) => send(from, { text }, { quoted: raw })
        .catch((err) => logger.error(`reply to ${from} failed: ${err.message}`)),
      getChat: async () => {
        const meta = from.endsWith('@g.us') ? await groupMeta(s, from) : undefined;
        return {
          name: meta?.subject || from,
          sendStateTyping: () => s.sendPresenceUpdate('composing', from),
          clearState: () => s.sendPresenceUpdate('paused', from),
        };
      },
    };
    await onMessage(msg);
  }

  return {
    async start() {
      baileys = await import('baileys');
      await connect();
    },
    stop() {
      stopped = true;
      clearTimeout(downTimer);
      sock?.end(undefined);
    },
    isConnected: () => connected,
    /** Same shape as whatsapp-web.js: throws when the message cannot be sent. */
    async sendMessage(jid, text, options = {}) {
      return send(jid, { text, ...(options.mentions ? { mentions: options.mentions } : {}) });
    },
  };
}

module.exports = { createWhatsApp, normalizeJid, textContent, rawSender };
