/**
 * Makes /api/livechat/* conversations (livechat_chats/livechat_messages -
 * see routes/livechat.js) visible in the EXISTING admin panel's ticket
 * list/view/reply flow (routes/admin.js, docs.js's ticketDoc/messageDoc
 * shapes), which was built entirely around chat_tickets/chat_messages and
 * has no idea the livechat_* tables exist. Rather than build a second,
 * disconnected admin UI, each livechat_chats row is reshaped into the
 * exact same ticketDoc/messageDoc contract the admin frontend already
 * consumes, under a synthetic-but-stable "virtual oid" so it slots into
 * the same list/detail/reply calls with zero frontend changes.
 */
const { pool, dbOne, dbAll, dbExec } = require('./db');
const { iso, mysqlNow } = require('./helpers');

/**
 * Deterministic, reversible 24-char "oid" for a livechat_chats.id (a
 * plain int) - lets it flow through every admin.js code path that
 * expects an oid-shaped ticket id string. "lc" + chatId zero-padded to
 * fill the remaining 22 chars, always exactly 24 total. A real ticket
 * oid (newObjectId()) is 24 random LOWERCASE HEX chars - 'l' is not a
 * valid hex digit, so this prefix can never collide with a real one,
 * not even astronomically rarely.
 */
function chatIdToOid(chatId) {
  return 'lc' + String(chatId).padStart(22, '0');
}

function isLivechatOid(oid) {
  if (typeof oid !== 'string' || oid.length !== 24 || !oid.startsWith('lc')) { return false; }
  const chatId = oidToChatId(oid);
  return chatId > 0 && chatIdToOid(chatId) === oid;
}

function oidToChatId(oid) {
  return Number(oid.slice(2).replace(/^0+/, '') || '0');
}

function groupNameOrDefault(groupName) {
  return groupName || 'Live Chat';
}

/** livechat_chats row (+ its user, + its group name already joined in) -> ticketDoc-compatible shape, plus the same customer_* extras adminTicketDoc() adds for real tickets. */
function chatAsAdminTicketDoc(row) {
  const oid = chatIdToOid(row.id);
  return {
    customerId: `livechat-user-${row.user_id}`,
    assignedTo: row.agent_id ? `livechat-admin-${row.agent_id}` : '',
    status: row.ended_at ? 'closed' : 'open',
    priority: String(row.priority || 0),
    subject: groupNameOrDefault(row.group_name),
    description: '',
    lastActivity: iso(row.updated_at || row.started_at),
    _id: oid,
    id: oid,
    createdAt: iso(row.started_at),
    agentInfo: null,
    customerName: row.username || '',
    customerFullName: row.full_name || '',
    customerProfilePic: row.avatar || '',
    customerPhone: row.mobile || '',
  };
}

/** livechat_messages row (+ sender's username/role already joined in) -> messageDoc-compatible shape. sender_id NULL means an admin reply (see insertLivechatAdminMessage) - shown with role 'agent' and the display name stored at send time, not a livechat_users join (admins aren't livechat_users rows). */
function messageAsAdminMessageDoc(row) {
  const isAgent = row.sender_id === null;
  const senderName = isAgent ? (row.sender_display_name || 'Support') : (row.sender_username || '');
  return {
    _id: `livechat-msg-${row.id}`,
    sender: {
      _id: isAgent ? `livechat-admin-${row.sender_display_name || 'agent'}` : `livechat-user-${row.sender_id}`,
      userName: senderName,
      fullName: senderName,
      profilePic: '',
    },
    receiver: null,
    ticketId: chatIdToOid(row.chat_id),
    content: String(row.content || ''),
    caption: '',
    messageType: row.type === 'text' ? 1 : 2,
    readStatus: !!row.is_read,
    deliveryStatus: 'delivered',
    mentionIds: [],
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    __v: 0,
    attachmentUrl: row.type !== 'text' ? row.file_url : null,
    attachmentType: row.type !== 'text' ? row.type : '',
    attachmentName: '',
    attachmentSize: null,
    duration: null,
    videoImage: null,
  };
}

const CHAT_SELECT = `
  SELECT c.*, u.username, u.full_name, u.avatar, u.mobile, g.name AS group_name
    FROM livechat_chats c
    LEFT JOIN livechat_users u ON u.id = c.user_id
    LEFT JOIN livechat_groups g ON g.id = c.group_id
`;

/** Mirrors store.js's ticketListWhere/getAllTickets/countAllTickets, same status/search semantics, against livechat_chats instead. */
function listWhere({ status, search }) {
  const clauses = [];
  const params = {};
  if (status === 'closed') { clauses.push('c.ended_at IS NOT NULL'); }
  else if (status) { clauses.push('c.ended_at IS NULL'); } // any other non-closed status value (open/queued/...) - this system has no finer-grained status than open/closed
  if (search) {
    clauses.push('(u.username LIKE :search OR u.full_name LIKE :search OR u.mobile LIKE :search)');
    params.search = `%${search}%`;
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

async function getAllLivechatTicketDocs({ status, search, limit, offset } = {}) {
  const { where, params } = listWhere({ status, search });
  const rows = await dbAll(
    `${CHAT_SELECT} ${where} ORDER BY c.updated_at DESC, c.id DESC LIMIT ${Number(limit || 50)} OFFSET ${Number(offset || 0)}`,
    params
  );
  return rows.map(chatAsAdminTicketDoc);
}

async function countLivechatTickets({ status, search } = {}) {
  const { where, params } = listWhere({ status, search });
  const row = await dbOne(
    `SELECT COUNT(*) AS n FROM livechat_chats c LEFT JOIN livechat_users u ON u.id = c.user_id ${where}`,
    params
  );
  return Number(row?.n || 0);
}

async function getLivechatTicketDocByOid(oid) {
  const row = await dbOne(`${CHAT_SELECT} WHERE c.id = :id LIMIT 1`, { id: oidToChatId(oid) });
  return row ? chatAsAdminTicketDoc(row) : null;
}

async function getLivechatMessageDocsByOid(oid) {
  const rows = await dbAll(
    `SELECT m.*, u.username AS sender_username
       FROM livechat_messages m
       LEFT JOIN livechat_users u ON u.id = m.sender_id
      WHERE m.chat_id = :cid AND m.is_deleted = 0
      ORDER BY m.id ASC`,
    { cid: oidToChatId(oid) }
  );
  return rows.map(messageAsAdminMessageDoc);
}

/** Admin reply to a livechat chat - sender_id NULL (no livechat_users row exists for an admin), display name cached directly on the row (same "don't join for a name, cache it" convention chat_tickets/chat_messages already use for customer_name etc). Returns the created row re-shaped as both a messageDoc (for the admin's own REST response/broadcast) and the raw livechat message doc (for the user-facing socket event). */
async function insertLivechatAdminMessage(admin, oid, body) {
  const chatId = oidToChatId(oid);
  const now = mysqlNow();
  const content = String(body?.message || body?.content || '');
  const displayName = admin.display_name || admin.username || 'Support';
  const [result] = await pool.execute(
    `INSERT INTO livechat_messages (chat_id, sender_id, receiver_id, content, type, sender_display_name, created_at, updated_at)
     VALUES (:cid, NULL, NULL, :content, 'text', :displayName, :now, :now)`,
    { cid: chatId, content, displayName, now }
  );
  await dbExec('UPDATE livechat_chats SET updated_at = :now, agent_has_joined = 1 WHERE id = :id', { now, id: chatId });
  const row = await dbOne(
    `SELECT m.*, u.username AS sender_username FROM livechat_messages m LEFT JOIN livechat_users u ON u.id = m.sender_id WHERE m.id = :id LIMIT 1`,
    { id: result.insertId }
  );
  return row;
}

/** Admin manually ends a livechat chat (see admin.js's POST /tickets/:oid/close) - sets ended_at + the optional rating/feedback this system already has columns for, same fields the old chat_tickets close path writes. */
async function closeLivechatChat(oid, { rating, feedback } = {}) {
  const chatId = oidToChatId(oid);
  const now = mysqlNow();
  await dbExec(
    `UPDATE livechat_chats SET ended_at = :now, feedback_rating = :rating, feedback_comment = :feedback, updated_at = :now WHERE id = :id`,
    { now, rating: rating ?? null, feedback: feedback ?? null, id: chatId }
  );
  const row = await dbOne(`${CHAT_SELECT} WHERE c.id = :id LIMIT 1`, { id: chatId });
  return row ? chatAsAdminTicketDoc(row) : null;
}

module.exports = {
  isLivechatOid, chatIdToOid, oidToChatId,
  getAllLivechatTicketDocs, countLivechatTickets, getLivechatTicketDocByOid, getLivechatMessageDocsByOid,
  insertLivechatAdminMessage, closeLivechatChat, messageAsAdminMessageDoc, chatAsAdminTicketDoc,
};
