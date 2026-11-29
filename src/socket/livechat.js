/**
 * Real-time side of the /api/livechat/* + /api/* surface (see
 * routes/livechat.js) - a separate event set from the existing
 * send-message/typing/etc. customer-ticket socket handlers in this same
 * directory's index.js, matching a real captured session's exact event
 * names (user_status, typing_start, typing_stop, message_new) instead of
 * reusing the existing ones (user_status_change, typing, stop-typing),
 * which are a different, pre-existing contract this one must not disturb.
 *
 * message_new itself is emitted from routes/livechat.js's POST /messages
 * handler (the one place a message is actually created), not from here -
 * this file only covers the two events a livechat client emits
 * (typing_start/typing_stop) plus presence on connect/disconnect.
 */
function attachLivechatHandlers(io, socket) {
  const userId = socket.livechatUser.id;

  socket.broadcast.emit('user_status', { userId, isOnline: true });
  socket.on('disconnect', () => {
    socket.broadcast.emit('user_status', { userId, isOnline: false });
  });

  socket.on('typing_start', ({ chatId } = {}) => {
    if (!chatId) { return; }
    socket.join(String(chatId));
    socket.to(String(chatId)).emit('typing_start', { chatId, userId });
  });

  socket.on('typing_stop', ({ chatId } = {}) => {
    if (!chatId) { return; }
    socket.to(String(chatId)).emit('typing_stop', { chatId, userId });
  });

  // Auto-join this user's own active chat (if any), same reasoning as the
  // existing customer-ticket flow's auto-join in index.js: without it,
  // message_new/typing events for a chat they didn't just create (e.g.
  // resumed after a reload) would never reach this socket.
  require('../db').dbOne(
    'SELECT id FROM livechat_chats WHERE user_id = :uid AND ended_at IS NULL ORDER BY id DESC LIMIT 1',
    { uid: userId }
  ).then((chat) => { if (chat) { socket.join(String(chat.id)); } })
    .catch((e) => console.error('livechat auto-join failed:', e));
}

module.exports = { attachLivechatHandlers };
