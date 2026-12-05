/**
 * .rename command — Change user's display name.
 */

const { nowWIB } = require('../../../shared/parser');

/**
 * Handle .rename <new_name> command.
 * @param {object} msg - bot message object (see src/core/whatsapp.js)
 * @param {string[]} args
 * @param {import('better-sqlite3').Database} db
 * @param {object} sender - User record { id, wa_user_id, display_name }
 */
function handleRename(msg, args, db, sender) {
  const newName = args.join(' ').trim();
  if (!newName) {
    msg.reply('❌ Gunakan: .rename <nama>\nContoh: .rename Budi');
    return;
  }
  if (newName.length < 3 || newName.length > 20) {
    msg.reply('❌ Nama harus antara 3 sampai 20 karakter.');
    return;
  }

  const ts = nowWIB();
  db.prepare(
    'UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?'
  ).run(newName, ts, sender.id);

  msg.reply(`👤 Nama berhasil diubah menjadi *${newName}*`);
}

module.exports = { handleRename };
