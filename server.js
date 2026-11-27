/**
 * 零依赖聊天室服务器
 * 使用 Node.js 内置模块实现，无需 npm install
 * 运行: node server.js
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ========== 配置 ==========
const HTTP_PORT = 3000;
const WS_PORT = 3001;
const SUPER_ADMIN_USERNAME = 'gugugaga';
const SUPER_ADMIN_PASSWORD = '08130909gM';
const MESSAGE_FILE = path.join(__dirname, 'message.json');

// ========== 全局状态 ==========
const clients = new Map(); // socket -> {id, nickname, role}
const userSocketMap = new Map(); // user_id -> socket
let privateMessages = []; // 私信历史
const mutedUsers = new Map(); // user_id -> until (-1 永久)
let nextUserId = 1;

// ========== 消息持久化 ==========
function loadMessages() {
  try {
    if (fs.existsSync(MESSAGE_FILE)) {
      const data = fs.readFileSync(MESSAGE_FILE, 'utf-8');
      return JSON.parse(data);
    }
  } catch (e) {
    console.error('加载消息失败:', e.message);
  }
  return [];
}

function saveMessages(messages) {
  try {
    fs.writeFileSync(MESSAGE_FILE, JSON.stringify(messages, null, 2), 'utf-8');
  } catch (e) {
    console.error('保存消息失败:', e.message);
  }
}

// 加载历史消息
let messageHistory = loadMessages();

// ========== WebSocket 工具函数 ==========
function websocketHandshake(socket, headers) {
  const keyMatch = headers.match(/Sec-WebSocket-Key:\s*(.+)/i);
  if (!keyMatch) return false;

  const key = keyMatch[1].trim();
  const acceptKey = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  const response = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey}`,
    '\r\n'
  ].join('\r\n');

  socket.write(response);
  return true;
}

function websocketEncode(data) {
  const payload = Buffer.from(data, 'utf-8');
  const length = payload.length;
  let header;

  if (length < 126) {
    header = Buffer.from([0x81, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }

  return Buffer.concat([header, payload]);
}

function websocketDecode(buffer) {
  if (buffer.length < 2) return null;

  const opcode = buffer[0] & 0x0F;
  const masked = buffer[1] & 0x80;
  let length = buffer[1] & 0x7F;
  let offset = 2;

  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    length = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }

  if (masked) {
    if (buffer.length < offset + 4) return null;
    const maskKey = buffer.slice(offset, offset + 4);
    offset += 4;
    const payload = Buffer.from(buffer.slice(offset, offset + length));
    for (let i = 0; i < payload.length; i++) {
      payload[i] ^= maskKey[i % 4];
    }
    return payload.toString('utf-8');
  } else {
    return buffer.slice(offset, offset + length).toString('utf-8');
  }
}

function sendToClient(socket, data) {
  try {
    socket.write(websocketEncode(JSON.stringify(data)));
  } catch (e) {
    // 忽略发送错误
  }
}

function broadcast(data) {
  for (const socket of clients.keys()) {
    sendToClient(socket, data);
  }
}

function broadcastUserList() {
  const users = [];
  for (const [socket, user] of clients.entries()) {
    users.push({
      id: user.id,
      nickname: user.nickname,
      role: user.role
    });
  }
  broadcast({ type: 'user_list', users });
}

function broadcastSystemMessage(content) {
  const msg = {
    type: 'system',
    content,
    timestamp: Date.now()
  };
  messageHistory.push(msg);
  if (messageHistory.length > 500) messageHistory.shift();
  saveMessages(messageHistory);
  broadcast({ type: 'chat_message', message: msg });
}

function isMuted(userId) {
  if (!mutedUsers.has(userId)) return false;
  const until = mutedUsers.get(userId);
  if (until === -1) return true;
  if (until < Date.now()) {
    mutedUsers.delete(userId);
    return false;
  }
  return true;
}

// ========== 处理客户端消息 ==========
function handleMessage(socket, rawData) {
  let data;
  try {
    data = JSON.parse(rawData);
  } catch (e) {
    return;
  }

  const msgType = data.type;
  const user = clients.get(socket);

  // ---------- 加入聊天室 ----------
  if (msgType === 'join_chat') {
    const nickname = (data.nickname || '').trim().slice(0, 20);
    if (!nickname) {
      sendToClient(socket, { type: 'join_error', message: '昵称不能为空' });
      return;
    }

    // 检查昵称是否被占用
    for (const [sock, u] of clients.entries()) {
      if (u.nickname === nickname && sock !== socket) {
        sendToClient(socket, { type: 'join_error', message: '该昵称已被使用' });
        return;
      }
    }

    const userId = `u_${nextUserId++}`;
    const newUser = { id: userId, nickname, role: 'user' };

    clients.set(socket, newUser);
    userSocketMap.set(userId, socket);

    // 发送历史消息
    sendToClient(socket, {
      type: 'message_history',
      history: messageHistory.slice(-100)
    });

    // 发送自己的信息
    sendToClient(socket, {
      type: 'self_info',
      id: userId,
      nickname,
      role: 'user'
    });

    broadcastSystemMessage(`${nickname} 加入了聊天室`);
    broadcastUserList();
  }

  // ---------- 发送公共消息 ----------
  else if (msgType === 'chat_message') {
    if (!user) return;

    if (isMuted(user.id)) {
      sendToClient(socket, { type: 'mute_notice', message: '您已被禁言，无法发送消息' });
      return;
    }

    const content = (data.content || '').trim().slice(0, 500);
    if (!content) return;

    const msg = {
      type: 'user',
      userId: user.id,
      nickname: user.nickname,
      role: user.role,
      content,
      timestamp: Date.now()
    };

    messageHistory.push(msg);
    if (messageHistory.length > 500) messageHistory.shift();
    saveMessages(messageHistory);

    broadcast({ type: 'chat_message', message: msg });
  }

  // ---------- 管理员登录 ----------
  else if (msgType === 'admin_login') {
    const username = data.username || '';
    const password = data.password || '';

    if (username === SUPER_ADMIN_USERNAME && password === SUPER_ADMIN_PASSWORD) {
      if (user) {
        user.role = 'superadmin';
        sendToClient(socket, { type: 'admin_login_success', role: 'superadmin' });
        broadcastSystemMessage(`${user.nickname} 已登录为超级管理员`);
        broadcastUserList();
      } else {
        sendToClient(socket, { type: 'admin_login_error', message: '请先加入聊天室' });
      }
    } else {
      sendToClient(socket, { type: 'admin_login_error', message: '用户名或密码错误' });
    }
  }

  // ---------- 任命管理员 ----------
  else if (msgType === 'assign_admin') {
    if (!user || user.role !== 'superadmin') {
      sendToClient(socket, { type: 'permission_error', message: '只有超级管理员可以执行此操作' });
      return;
    }

    const targetUserId = data.userId;
    for (const [sock, targetUser] of clients.entries()) {
      if (targetUser.id === targetUserId) {
        targetUser.role = 'admin';
        sendToClient(sock, { type: 'role_changed', role: 'admin' });
        broadcastSystemMessage(`${targetUser.nickname} 已被任命为管理员`);
        broadcastUserList();
        return;
      }
    }
  }

  // ---------- 撤销管理员 ----------
  else if (msgType === 'revoke_admin') {
    if (!user || user.role !== 'superadmin') {
      sendToClient(socket, { type: 'permission_error', message: '只有超级管理员可以执行此操作' });
      return;
    }

    const targetUserId = data.userId;
    for (const [sock, targetUser] of clients.entries()) {
      if (targetUser.id === targetUserId && targetUser.role === 'admin') {
        targetUser.role = 'user';
        sendToClient(sock, { type: 'role_changed', role: 'user' });
        broadcastSystemMessage(`${targetUser.nickname} 已被撤销管理员身份`);
        broadcastUserList();
        return;
      }
    }
  }

  // ---------- 禁言 ----------
  else if (msgType === 'mute_user') {
    if (!user || (user.role !== 'admin' && user.role !== 'superadmin')) {
      sendToClient(socket, { type: 'permission_error', message: '没有禁言权限' });
      return;
    }

    const targetUserId = data.userId;
    const duration = data.duration || 60000;

    for (const [sock, targetUser] of clients.entries()) {
      if (targetUser.id === targetUserId) {
        if (targetUser.role === 'superadmin') {
          sendToClient(socket, { type: 'admin_error', message: '不能禁言超级管理员' });
          return;
        }
        if (targetUser.role === 'admin' && user.role !== 'superadmin') {
          sendToClient(socket, { type: 'admin_error', message: '管理员不能禁言其他管理员' });
          return;
        }

        const until = duration === -1 ? -1 : Date.now() + duration;
        mutedUsers.set(targetUserId, until);
        sendToClient(sock, { type: 'muted', until });

        const durationText = duration === -1 ? '永久' : `${Math.round(duration / 60000)} 分钟`;
        broadcastSystemMessage(`${targetUser.nickname} 已被禁言（${durationText}）`);
        return;
      }
    }
  }

  // ---------- 解除禁言 ----------
  else if (msgType === 'unmute_user') {
    if (!user || (user.role !== 'admin' && user.role !== 'superadmin')) {
      sendToClient(socket, { type: 'permission_error', message: '没有解除禁言权限' });
      return;
    }

    const targetUserId = data.userId;
    if (mutedUsers.has(targetUserId)) {
      mutedUsers.delete(targetUserId);
      for (const [sock, targetUser] of clients.entries()) {
        if (targetUser.id === targetUserId) {
          sendToClient(sock, { type: 'unmuted' });
          broadcastSystemMessage(`${targetUser.nickname} 已被解除禁言`);
          return;
        }
      }
    }
  }

  // ---------- 发送私信 ----------
  else if (msgType === 'private_message') {
    if (!user) return;

    const targetUserId = data.targetUserId;
    const content = (data.content || '').trim().slice(0, 500);
    if (!content) return;

    const targetSocket = userSocketMap.get(targetUserId);
    if (!targetSocket) {
      sendToClient(socket, { type: 'private_error', message: '对方不在线' });
      return;
    }

    const msg = {
      senderId: user.id,
      senderNickname: user.nickname,
      receiverId: targetUserId,
      content,
      timestamp: Date.now()
    };

    privateMessages.push(msg);
    if (privateMessages.length > 1000) privateMessages.shift();

    sendToClient(targetSocket, { type: 'private_message', message: msg });
    sendToClient(socket, { type: 'private_message_sent', message: msg });
  }

  // ---------- 获取私信历史 ----------
  else if (msgType === 'get_private_history') {
    if (!user) return;

    const targetUserId = data.targetUserId;
    const history = privateMessages.filter(
      m => (m.senderId === user.id && m.receiverId === targetUserId) ||
           (m.senderId === targetUserId && m.receiverId === user.id)
    );
    sendToClient(socket, {
      type: 'private_history',
      targetUserId,
      history: history.slice(-50)
    });
  }
}

// ========== WebSocket 服务器 ==========
const wsServer = http.createServer();

wsServer.on('upgrade', (req, socket) => {
  // WebSocket 握手
  if (!websocketHandshake(socket, req.headers)) {
    socket.destroy();
    return;
  }

  console.log(`新连接: ${req.socket.remoteAddress}`);

  let buffer = Buffer.alloc(0);

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);

    // 尝试解码消息
    const message = websocketDecode(buffer);
    if (message) {
      buffer = Buffer.alloc(0);
      handleMessage(socket, message);
    }
  });

  socket.on('close', () => {
    const user = clients.get(socket);
    if (user) {
      userSocketMap.delete(user.id);
      clients.delete(socket);
      broadcastSystemMessage(`${user.nickname} 离开了聊天室`);
      broadcastUserList();
    }
    console.log('连接断开');
  });

  socket.on('error', () => {
    socket.destroy();
  });
});

wsServer.listen(WS_PORT, () => {
  console.log(`WebSocket 服务器已启动: ws://localhost:${WS_PORT}`);
});

// ========== HTTP 服务器（提供 index.html） ==========
const httpServer = http.createServer((req, res) => {
  // 只提供 index.html
  if (req.url === '/' || req.url === '/index.html') {
    fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) {
        res.writeHead(500);
        res.end('Error loading index.html');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
  } else {
    res.writeHead(404);
    res.end('Not Found');
  }
});

httpServer.listen(HTTP_PORT, () => {
  console.log(`HTTP 服务器已启动: http://localhost:${HTTP_PORT}`);
  console.log(`超级管理员: ${SUPER_ADMIN_USERNAME}`);
  console.log('按 Ctrl+C 停止服务器');
});
