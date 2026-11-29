const express = require('express');
const crypto = require('crypto');
const { pool, dbOne, dbAll, dbExec } = require('../db');
const { mysqlNow, iso } = require('../helpers');
const { createSession, setSessionCookie, attachLivechatUser, requireLivechatUser } = require('../livechatAuth');
const { userDoc, chatDoc, aiSettingsDoc, messageDoc } = require('../livechatDocs');
const { chatIdToOid } = require('../livechatAdminBridge');
const { ADMIN_ROOM } = require('../socket');

/** Same scrypt scheme as adminAuth.js's hashPassword, but hash.salt (dot-separated, hash first) to match a real captured user.password field exactly - this value is never actually verified against anywhere in the captured contract (livechat users authenticate via mobile+externalId from the trusted app context, not a password login), so it only needs to be present and shaped correctly, not meaningfully secret. */
function makeThrowawayPasswordHash() {
  const salt = crypto.randomBytes(16).toString('hex');
  const password = crypto.randomBytes(24).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${hash}.${salt}`;
}

function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

/** @param {import('socket.io').Server} io */
function createLivechatRouter(io) {
  const router = express.Router();
  router.use(attachLivechatUser);

  // POST /api/livechat/init - find-or-create the livechat_users row for
  // this mobile, start a session, and report any already-active chat or
  // not-yet-rated ended chat (pendingFeedback) - matches a real captured
  // response field-for-field.
  router.post('/livechat/init', asyncRoute(async (req, res) => {
    const mobile = String(req.body?.mobile || '').trim();
    const externalId = String(req.body?.userId || '').trim();
    const username = String(req.body?.username || '').trim() || 'User';
    if (!mobile) { return res.status(400).json({ message: 'mobile is required' }); }

    let row = await dbOne('SELECT * FROM livechat_users WHERE mobile = :m LIMIT 1', { m: mobile });
    const now = mysqlNow();
    if (!row) {
      const passwordHash = makeThrowawayPasswordHash();
      const [result] = await pool.execute(
        `INSERT INTO livechat_users (username, password, role, full_name, mobile, external_id, last_seen, created_at, updated_at)
         VALUES (:u, :p, 'user', :u, :m, :ext, :now, :now, :now)`,
        { u: username, p: passwordHash, m: mobile, ext: externalId, now }
      );
      row = await dbOne('SELECT * FROM livechat_users WHERE id = :id LIMIT 1', { id: result.insertId });
    } else {
      await dbExec(
        'UPDATE livechat_users SET username = :u, full_name = :u, external_id = :ext, last_seen = :now, updated_at = :now WHERE id = :id',
        { u: username, ext: externalId, now, id: row.id }
      );
      row = await dbOne('SELECT * FROM livechat_users WHERE id = :id LIMIT 1', { id: row.id });
    }

    const sessionId = await createSession(row.id);
    setSessionCookie(res, sessionId);

    const activeChatRow = await dbOne(
      "SELECT * FROM livechat_chats WHERE user_id = :uid AND ended_at IS NULL ORDER BY id DESC LIMIT 1",
      { uid: row.id }
    );
    const pendingFeedbackRow = await dbOne(
      "SELECT * FROM livechat_chats WHERE user_id = :uid AND ended_at IS NOT NULL AND feedback_rating IS NULL ORDER BY ended_at DESC LIMIT 1",
      { uid: row.id }
    );
    let pendingFeedback = null;
    if (pendingFeedbackRow) {
      const settings = await dbOne('SELECT feedback_message FROM livechat_ai_settings WHERE id = 1');
      pendingFeedback = {
        chatId: pendingFeedbackRow.id,
        feedbackMessage: settings?.feedback_message || 'We value your feedback!',
      };
    }

    res.json({
      user: userDoc(row),
      activeChat: activeChatRow ? chatDoc(activeChatRow) : null,
      aiCallCount: 0,
      pendingFeedback,
    });
  }));

  // POST /api/users/fcm-token
  router.post('/users/fcm-token', requireLivechatUser, asyncRoute(async (req, res) => {
    const fcmToken = String(req.body?.fcmToken || '');
    await dbExec('UPDATE livechat_users SET fcm_token = :t, updated_at = :now WHERE id = :id', {
      t: fcmToken, now: mysqlNow(), id: req.livechatUser.id,
    });
    res.json({ success: true });
  }));

  // GET /api/groups - support categories, same data for every caller (no auth required, matches reference being freely readable before a chat even starts).
  router.get('/groups', asyncRoute(async (req, res) => {
    const rows = await dbAll('SELECT id, name, description FROM livechat_groups ORDER BY id ASC');
    res.json(rows.map((r) => ({ id: r.id, name: r.name, description: r.description })));
  }));

  // GET /api/ai-settings
  router.get('/ai-settings', asyncRoute(async (req, res) => {
    const row = await dbOne('SELECT * FROM livechat_ai_settings WHERE id = 1');
    res.json(aiSettingsDoc(row));
  }));

  // GET /api/ai-faqs - a real captured session got 403 here (no permission
  // system exists to grant faq:read to an ordinary livechat user) -
  // reproduced exactly rather than inventing a permission model this
  // contract never actually exercises elsewhere.
  router.get('/ai-faqs', (req, res) => {
    res.status(403).json({ message: 'Forbidden: You do not have the required permission', requiredPermission: 'faq:read' });
  });

  // POST /api/livechat/start - queue a new chat for this user under the chosen group. No real agent-assignment system exists, so every chat starts queued/unassigned, matching a real captured response exactly.
  router.post('/livechat/start', requireLivechatUser, asyncRoute(async (req, res) => {
    const groupId = req.body?.groupId != null ? Number(req.body.groupId) : null;
    const now = mysqlNow();
    const [result] = await pool.execute(
      `INSERT INTO livechat_chats (user_id, agent_id, status, priority, group_id, is_ai_enabled, agent_has_joined, started_at, created_at, updated_at)
       VALUES (:uid, NULL, 'queued', 0, :gid, 0, 0, :now, :now, :now)`,
      { uid: req.livechatUser.id, gid: groupId, now }
    );
    const row = await dbOne('SELECT * FROM livechat_chats WHERE id = :id LIMIT 1', { id: result.insertId });
    // So a brand new, still-empty chat shows up in the admin list right
    // away rather than only after its first message (see livechatAdminBridge.js).
    io.to(ADMIN_ROOM).emit('admin:ticket-activity', { ticketId: chatIdToOid(row.id), lastActivity: iso(row.updated_at) });
    res.json({ chat: chatDoc(row), assigned: false, message: 'No agents available. You are queued.' });
  }));

  // GET /api/chats/:id/messages
  router.get('/chats/:id/messages', requireLivechatUser, asyncRoute(async (req, res) => {
    const chatId = Number(req.params.id);
    const chat = await dbOne('SELECT id, user_id FROM livechat_chats WHERE id = :id LIMIT 1', { id: chatId });
    // Same never-confirm-existence-to-a-non-owner pattern used elsewhere
    // in this codebase (see routes/attachments.js) - a chat belonging to
    // someone else reports the same "not found" a nonexistent one would.
    if (!chat || chat.user_id !== req.livechatUser.id) {
      return res.status(404).json({ message: 'Chat not found' });
    }
    const rows = await dbAll(
      `SELECT m.*, u.username AS sender_username, u.role AS sender_role
         FROM livechat_messages m
         LEFT JOIN livechat_users u ON u.id = m.sender_id
        WHERE m.chat_id = :cid AND m.is_deleted = 0
        ORDER BY m.id ASC`,
      { cid: chatId }
    );
    res.json(rows.map(messageDoc));
  }));

  // POST /api/messages
  router.post('/messages', requireLivechatUser, asyncRoute(async (req, res) => {
    const { chatId, content, receiverId, type, replyToId, fileUrl } = req.body || {};
    if (!chatId) { return res.status(400).json({ message: 'chatId is required' }); }
    const chat = await dbOne('SELECT id, user_id FROM livechat_chats WHERE id = :id LIMIT 1', { id: Number(chatId) });
    if (!chat || chat.user_id !== req.livechatUser.id) {
      return res.status(404).json({ message: 'Chat not found' });
    }
    const now = mysqlNow();
    const [result] = await pool.execute(
      `INSERT INTO livechat_messages (chat_id, sender_id, receiver_id, content, type, file_url, reply_to_id, created_at, updated_at)
       VALUES (:cid, :sid, :rid, :content, :type, :fileUrl, :replyToId, :now, :now)`,
      {
        cid: Number(chatId), sid: req.livechatUser.id, rid: receiverId ?? null,
        content: content || '', type: type || 'text', fileUrl: fileUrl ?? null,
        replyToId: replyToId ?? null, now,
      }
    );
    await dbExec('UPDATE livechat_chats SET updated_at = :now WHERE id = :id', { now, id: Number(chatId) });
    const row = await dbOne(
      `SELECT m.*, u.username AS sender_username, u.role AS sender_role
         FROM livechat_messages m
         LEFT JOIN livechat_users u ON u.id = m.sender_id
        WHERE m.id = :id LIMIT 1`,
      { id: result.insertId }
    );
    const doc = messageDoc(row);
    // Broadcast to everyone in this chat's room (customer + any agent) -
    // mirrors a real capture, where the sender's own socket also received
    // message_new for the message it had just POSTed over REST.
    io.to(String(chatId)).emit('message_new', doc);
    // Admin panel's ticket list live-refresh signal (see
    // livechatAdminBridge.js) - without this, a new user message here
    // never nudges the existing admin UI, which only ever listens for
    // this event, not message_new.
    io.to(ADMIN_ROOM).emit('admin:ticket-activity', { ticketId: chatIdToOid(chatId), lastActivity: doc.createdAt });
    res.status(201).json(doc);
  }));

  return router;
}

module.exports = { createLivechatRouter };
