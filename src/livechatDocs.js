const { iso } = require('./helpers');

/** livechat_users row -> the exact "user" shape from a real captured /api/livechat/init response. */
function userDoc(row) {
  if (!row) { return null; }
  return {
    id: row.id,
    username: row.username,
    password: row.password,
    role: row.role,
    roleId: row.role_id,
    avatar: row.avatar,
    fullName: row.full_name,
    email: row.email,
    isOnline: !!row.is_online,
    isBlocked: !!row.is_blocked,
    groupId: row.group_id,
    walletBalance: Number(row.wallet_balance || 0),
    lastSeen: row.last_seen ? iso(row.last_seen) : null,
    mobile: row.mobile,
    externalId: row.external_id,
    assignedAgentId: row.assigned_agent_id,
    fcmToken: row.fcm_token,
  };
}

/** livechat_chats row -> the exact "chat" shape from a real captured /api/livechat/start response. */
function chatDoc(row) {
  if (!row) { return null; }
  return {
    id: row.id,
    userId: row.user_id,
    agentId: row.agent_id,
    status: row.status,
    priority: row.priority,
    startedAt: iso(row.started_at),
    endedAt: row.ended_at ? iso(row.ended_at) : null,
    groupId: row.group_id,
    isAiEnabled: !!row.is_ai_enabled,
    agentHasJoined: !!row.agent_has_joined,
    feedbackRating: row.feedback_rating,
    feedbackComment: row.feedback_comment,
    // No real agent-presence/assignment system exists yet - every chat is
    // unassigned (agentId null) and queued, matching the real captured
    // "No agents available. You are queued." flow exactly.
    agentIsOnline: false,
    agentFullName: 'Support Admin',
  };
}

/** livechat_ai_settings row -> the exact shape from a real captured /api/ai-settings response. */
function aiSettingsDoc(row) {
  if (!row) { return null; }
  return {
    id: row.id,
    appName: row.app_name,
    aiName: row.ai_name,
    aiAvatar: row.ai_avatar,
    greetingMessage: row.greeting_message,
    knowledgeBase: row.knowledge_base,
    isFeedbackEnabled: !!row.is_feedback_enabled,
    feedbackMessage: row.feedback_message,
    updatedAt: iso(row.updated_at),
    isAiEnabled: !!row.is_ai_enabled,
  };
}

/** livechat_messages row (+ sender's username/role already joined in) -> the exact "message" shape from a real captured POST /api/messages response. */
function messageDoc(row) {
  if (!row) { return null; }
  return {
    id: row.id,
    chatId: row.chat_id,
    senderId: row.sender_id,
    receiverId: row.receiver_id,
    content: row.content,
    type: row.type,
    fileUrl: row.file_url,
    metadata: row.metadata,
    isRead: !!row.is_read,
    createdAt: iso(row.created_at),
    replyToId: row.reply_to_id,
    isDeleted: !!row.is_deleted,
    // sender_id NULL = an admin reply (see livechatAdminBridge.js) - no
    // livechat_users row exists for an admin, so there's no join to read
    // a name/role from; sender_display_name was cached directly at send
    // time instead.
    senderName: row.sender_id === null ? (row.sender_display_name || 'Support') : (row.sender_username || ''),
    senderRole: row.sender_id === null ? 'agent' : (row.sender_role || 'user'),
  };
}

module.exports = { userDoc, chatDoc, aiSettingsDoc, messageDoc };
