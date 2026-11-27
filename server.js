const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const MESSAGE_FILE = path.join(__dirname, 'message.json');

// ========== 消息持久化 ==========
let messages = [];
try {
  if (fs.existsSync(MESSAGE_FILE)) {
    messages = JSON.parse(fs.readFileSync(MESSAGE_FILE, 'utf8'));
  }
} catch (e) {
  console.error('读取消息文件失败:', e);
}

function saveMessages() {
  try {
    fs.writeFileSync(MESSAGE_FILE, JSON.stringify(messages.slice(-500)));
  } catch (e) {
    console.error('保存消息失败:', e);
  }
}

// ========== 用户与角色系统 ==========
const SUPER_ADMIN = { username: 'gugugaga', password: '08130909gM' };
let users = {}; // { socketId: { nickname, role } }
let bannedUsers = {}; // { nickname: { until, permanent } }

function getRole(nickname) {
  if (nickname === SUPER_ADMIN.username) return 'super_admin';
  const user = Object.values(users).find(u => u.nickname === nickname);
  return user ? user.role : 'user';
}

// ========== WebSocket 实现（零依赖） ==========
function handleWebSocket(socket, req) {
  const key = req.headers['sec-websocket-key'];
  const accept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n'
  ];
  socket.write(headers.join('\r\n'));

  let buffer = Buffer.alloc(0);
  let currentUser = null;

  function sendMessage(obj) {
    const data = Buffer.from(JSON.stringify(obj));
    const len = data.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x81, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x81;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    socket.write(Buffer.concat([header, data]));
  }

  function broadcast(obj, excludeSocket) {
    for (const id in users) {
      if (id !== excludeSocket) {
        // 通过全局 clients 发送
        const client = clients.get(id);
        if (client) {
          const data = Buffer.from(JSON.stringify(obj));
          const len = data.length;
          let header;
          if (len < 126) {
            header = Buffer.from([0x81, len]);
          } else if (len < 65536) {
            header = Buffer.alloc(4);
            header[0] = 0x81;
            header[1] = 126;
            header.writeUInt16BE(len, 2);
          } else {
            header = Buffer.alloc(10);
            header[0] = 0x81;
            header[1] = 127;
            header.writeBigUInt64BE(BigInt(len), 2);
          }
          client.write(Buffer.concat([header, data]));
        }
      }
    }
  }

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);

    while (buffer.length >= 2) {
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let payloadLen = buffer[1] & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        payloadLen = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }

      if (buffer.length < offset + (masked ? 4 : 0) + payloadLen) return;

      let maskKey = null;
      if (masked) {
        maskKey = buffer.slice(offset, offset + 4);
        offset += 4;
      }

      let payload = buffer.slice(offset, offset + payloadLen);
      if (masked) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i % 4];
        }
      }

      buffer = buffer.slice(offset + payloadLen);

      if (opcode === 0x8) {
        // 关闭连接
        if (currentUser) {
          delete users[currentUser.socketId];
          broadcast({ type: 'system', content: `${currentUser.nickname} 离开了聊天室` });
          broadcast({ type: 'user_list', users: Object.values(users).map(u => ({ nickname: u.nickname, role: u.role })) });
        }
        socket.end();
        return;
      }

      if (opcode === 0x1) {
        try {
          const data = JSON.parse(payload.toString('utf8'));
          handleClientMessage(data);
        } catch (e) {
          console.error('解析消息失败:', e);
        }
      }
    }
  });

  function handleClientMessage(data) {
    switch (data.type) {
      case 'join_chat': {
        const nickname = data.nickname.trim();
        if (!nickname) {
          sendMessage({ type: 'error', content: '昵称不能为空' });
          return;
        }
        if (bannedUsers[nickname]) {
          const ban = bannedUsers[nickname];
          if (ban.permanent || ban.until > Date.now()) {
            sendMessage({ type: 'error', content: '您已被禁言，无法进入聊天室' });
            return;
          }
          delete bannedUsers[nickname];
        }

        const isSuperAdmin = nickname === SUPER_ADMIN.username;
        const role = isSuperAdmin ? 'super_admin' : 'user';
        currentUser = { socketId: crypto.randomBytes(8).toString('hex'), nickname, role };
        users[currentUser.socketId] = currentUser;

        sendMessage({ type: 'join_success', nickname, role });
        broadcast({ type: 'system', content: `${nickname} 加入了聊天室` });
        broadcast({ type: 'user_list', users: Object.values(users).map(u => ({ nickname: u.nickname, role: u.role })) });

        // 发送历史消息
        messages.forEach(msg => sendMessage(msg));
        break;
      }

      case 'chat_message': {
        if (!currentUser) return;
        if (bannedUsers[currentUser.nickname]) {
          const ban = bannedUsers[currentUser.nickname];
          if (ban.permanent || ban.until > Date.now()) {
            sendMessage({ type: 'error', content: '您已被禁言，无法发送消息' });
            return;
          }
          delete bannedUsers[currentUser.nickname];
        }

        const msg = {
          type: 'chat_message',
          nickname: currentUser.nickname,
          role: currentUser.role,
          content: data.content,
          time: Date.now()
        };
        messages.push(msg);
        saveMessages();
        broadcast(msg);
        break;
      }

      case 'private_message': {
        if (!currentUser) return;
        const target = Object.values(users).find(u => u.nickname === data.target);
        if (!target) {
          sendMessage({ type: 'error', content: '用户不存在或不在线' });
          return;
        }
        const msg = {
          type: 'private_message',
          from: currentUser.nickname,
          to: data.target,
          content: data.content,
          time: Date.now()
        };
        // 发送给接收者
        const targetClient = clients.get(target.socketId);
        if (targetClient) {
          const payload = Buffer.from(JSON.stringify(msg));
          const len = payload.length;
          let header;
          if (len < 126) {
            header = Buffer.from([0x81, len]);
          } else if (len < 65536) {
            header = Buffer.alloc(4);
            header[0] = 0x81;
            header[1] = 126;
            header.writeUInt16BE(len, 2);
          } else {
            header = Buffer.alloc(10);
            header[0] = 0x81;
            header[1] = 127;
            header.writeBigUInt64BE(BigInt(len), 2);
          }
          targetClient.write(Buffer.concat([header, payload]));
        }
        // 发送给发送者
        sendMessage(msg);
        break;
      }

      case 'admin_login': {
        if (!currentUser) return;
        if (currentUser.role !== 'super_admin') {
          sendMessage({ type: 'error', content: '只有超级管理员可以登录管理面板' });
          return;
        }
        if (data.password === SUPER_ADMIN.password) {
          sendMessage({ type: 'admin_login_success' });
        } else {
          sendMessage({ type: 'error', content: '密码错误' });
        }
        break;
      }

      case 'ban_user': {
        if (!currentUser || currentUser.role !== 'super_admin') {
          sendMessage({ type: 'error', content: '没有权限' });
          return;
        }
        const target = data.nickname;
        if (target === SUPER_ADMIN.username) {
          sendMessage({ type: 'error', content: '不能禁言超级管理员' });
          return;
        }
        if (data.duration === 'permanent') {
          bannedUsers[target] = { permanent: true };
        } else {
          bannedUsers[target] = { until: Date.now() + data.duration * 1000 };
        }
        broadcast({ type: 'system', content: `${target} 已被禁言${data.duration === 'permanent' ? '（永久）' : ` ${data.duration} 秒`}` });
        break;
      }

      case 'unban_user': {
        if (!currentUser || currentUser.role !== 'super_admin') {
          sendMessage({ type: 'error', content: '没有权限' });
          return;
        }
        delete bannedUsers[data.nickname];
        broadcast({ type: 'system', content: `${data.nickname} 已被解除禁言` });
        break;
      }

      case 'set_admin': {
        if (!currentUser || currentUser.role !== 'super_admin') {
          sendMessage({ type: 'error', content: '没有权限' });
          return;
        }
        const target = Object.values(users).find(u => u.nickname === data.nickname);
        if (target) {
          target.role = 'admin';
          broadcast({ type: 'system', content: `${data.nickname} 已被任命为管理员` });
          broadcast({ type: 'user_list', users: Object.values(users).map(u => ({ nickname: u.nickname, role: u.role })) });
        }
        break;
      }
    }
  }
}

// ========== HTTP 服务器（同时处理 WebSocket 升级） ==========
const clients = new Map(); // socketId -> socket

const server = http.createServer((req, res) => {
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

server.on('upgrade', (req, socket) => {
  if (req.url === '/ws') {
    handleWebSocket(socket, req);
  } else {
    socket.destroy();
  }
});

server.listen(PORT, () => {
  console.log(`聊天室服务器已启动: http://localhost:${PORT}`);
});
