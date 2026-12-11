const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 6e7 });

const JWT_SECRET = 'change_this_secret_key_in_production_2026';
const PORT = 3000;

// 确保上传目录存在
const uploadDir = path.join(__dirname, 'public/uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

// 配置本地图片与视频存储（单文件最大 50MB）
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.bin';
    cb(null, `${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/') || file.mimetype.startsWith('video/')) {
      cb(null, true);
    } else {
      cb(new Error('仅支持上传图片或视频文件'));
    }
  }
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ================= 1. 初始化 SQLite 本地数据库 =================
const db = new sqlite3.Database('./chat_data.db', (err) => {
  if (err) console.error('数据库连接失败:', err.message);
  else console.log('已连接到本地 SQLite 数据库: chat_data.db');
});

db.serialize(() => {
  // 用户表（邮箱 + 密码）
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  // 好友关系表
  db.run(`CREATE TABLE IF NOT EXISTS friends (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    friend_id INTEGER NOT NULL,
    status TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, friend_id)
  )`);

  // 群聊表
  db.run(`CREATE TABLE IF NOT EXISTS groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    owner_id INTEGER NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  // 群成员表
  db.run(`CREATE TABLE IF NOT EXISTS group_members (
    group_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    PRIMARY KEY (group_id, user_id)
  )`);

  // 消息记录表：msg_type 支持 'text' | 'image' | 'video'
  db.run(`CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender_id INTEGER NOT NULL,
    target_id INTEGER NOT NULL,
    chat_type TEXT NOT NULL,
    msg_type TEXT DEFAULT 'text',
    content TEXT NOT NULL,
    is_recalled INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  // 兼容旧版本数据库，自动补充撤回标记字段
  db.run(`ALTER TABLE messages ADD COLUMN is_recalled INTEGER DEFAULT 0`, () => {});
});

// JWT 鉴权中间件
function authMiddleware(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: '未登录' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: '登录已过期' });
  }
}

const onlineUsers = new Map(); // userId -> socket.id
const groupVoiceRooms = new Map(); // roomKey ('group_1' / 'public_0') -> Map(userId -> { socketId, username })

// ================= 2. 邮箱 + 密码 认证 API =================

app.post('/api/register', async (req, res) => {
  const { email, username, password } = req.body;
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!email || !emailRegex.test(email)) return res.status(400).json({ error: '请输入有效的邮箱地址' });
  if (!username || username.trim().length < 2) return res.status(400).json({ error: '昵称至少2个字符' });
  if (!password || password.length < 6) return res.status(400).json({ error: '密码至少6位' });

  const cleanEmail = email.trim().toLowerCase();
  const cleanName = username.trim();
  const hashed = await bcrypt.hash(password, 10);

  db.run(
    'INSERT INTO users (email, username, password) VALUES (?, ?, ?)',
    [cleanEmail, cleanName, hashed],
    function (err) {
      if (err) {
        if (err.message.includes('users.email')) return res.status(400).json({ error: '该邮箱已注册' });
        if (err.message.includes('users.username')) return res.status(400).json({ error: '该昵称已被占用' });
        return res.status(400).json({ error: '注册失败' });
      }
      const user = { id: this.lastID, email: cleanEmail, username: cleanName };
      const token = jwt.sign(user, JWT_SECRET, { expiresIn: '30d' });
      res.json({ token, user });
    }
  );
});

app.post('/api/login', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: '请输入邮箱和密码' });

  db.get('SELECT * FROM users WHERE email = ?', [email.trim().toLowerCase()], async (err, row) => {
    if (err || !row) return res.status(400).json({ error: '邮箱未注册' });
    const ok = await bcrypt.compare(password, row.password);
    if (!ok) return res.status(400).json({ error: '密码错误' });

    const user = { id: row.id, email: row.email, username: row.username };
    const token = jwt.sign(user, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, user });
  });
});

// ================= 3. 初始化数据与社交接口 =================

app.get('/api/init-data', authMiddleware, (req, res) => {
  const userId = req.user.id;
  const friendsSql = `
    SELECT u.id, u.username, u.email FROM users u
    JOIN friends f ON (f.user_id = u.id OR f.friend_id = u.id)
    WHERE (f.user_id = ? OR f.friend_id = ?) AND f.status = 'accepted' AND u.id != ?
  `;
  const requestsSql = `
    SELECT f.id as request_id, u.id as user_id, u.username, u.email FROM friends f
    JOIN users u ON f.user_id = u.id
    WHERE f.friend_id = ? AND f.status = 'pending'
  `;
  const groupsSql = `
    SELECT g.id, g.name, g.owner_id FROM groups g
    JOIN group_members gm ON g.id = gm.group_id
    WHERE gm.user_id = ?
  `;

  db.all(friendsSql, [userId, userId, userId], (err, friends) => {
    if (err) return res.status(500).json({ error: err.message });
    const formattedFriends = friends.map(f => ({ ...f, online: onlineUsers.has(f.id) }));

    db.all(requestsSql, [userId], (err, requests) => {
      if (err) return res.status(500).json({ error: err.message });
      db.all(groupsSql, [userId], (err, groups) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ friends: formattedFriends, requests, groups });
      });
    });
  });
});

// 发送好友请求
app.post('/api/friends/request', authMiddleware, (req, res) => {
  const userId = req.user.id;
  const keyword = (req.body.keyword || '').trim();
  if (!keyword) return res.status(400).json({ error: '请输入对方邮箱或昵称' });

  db.get('SELECT id, username, email FROM users WHERE email = ? OR username = ?', [keyword.toLowerCase(), keyword], (err, target) => {
    if (!target) return res.status(404).json({ error: '未找到该用户' });
    if (target.id === userId) return res.status(400).json({ error: '不能添加自己' });

    db.get(
      'SELECT * FROM friends WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)',
      [userId, target.id, target.id, userId],
      (err, existing) => {
        if (existing) {
          return res.status(400).json({ error: existing.status === 'accepted' ? '你们已经是好友了' : '申请已发送，请等待验证' });
        }
        db.run('INSERT INTO friends (user_id, friend_id, status) VALUES (?, ?, "pending")', [userId, target.id], function (err) {
          if (err) return res.status(500).json({ error: '发送失败' });
          const targetSocket = onlineUsers.get(target.id);
          if (targetSocket) {
            io.to(targetSocket).emit('friend_request', {
              request_id: this.lastID,
              user_id: userId,
              username: req.user.username,
              email: req.user.email
            });
          }
          res.json({ message: '好友请求已发送' });
        });
      }
    );
  });
});

// 同意/拒绝好友请求
app.post('/api/friends/respond', authMiddleware, (req, res) => {
  const { requestId, action } = req.body;
  const userId = req.user.id;

  db.get('SELECT * FROM friends WHERE id = ? AND friend_id = ?', [requestId, userId], (err, request) => {
    if (!request) return res.status(404).json({ error: '请求不存在' });
    if (action === 'accept') {
      db.run('UPDATE friends SET status = "accepted" WHERE id = ?', [requestId], () => {
        const senderSocket = onlineUsers.get(request.user_id);
        if (senderSocket) {
          io.to(senderSocket).emit('friend_accepted', {
            id: userId,
            username: req.user.username,
            email: req.user.email,
            online: true
          });
        }
        res.json({ message: '已同意好友申请' });
      });
    } else {
      db.run('DELETE FROM friends WHERE id = ?', [requestId], () => res.json({ message: '已拒绝' }));
    }
  });
});

// 创建群聊
app.post('/api/groups/create', authMiddleware, (req, res) => {
  const { name, memberIds } = req.body;
  const ownerId = req.user.id;
  if (!name || !name.trim()) return res.status(400).json({ error: '请输入群名称' });

  const allMembers = Array.from(new Set([ownerId, ...(memberIds || []).map(Number)]));
  db.run('INSERT INTO groups (name, owner_id) VALUES (?, ?)', [name.trim(), ownerId], function (err) {
    if (err) return res.status(500).json({ error: '创建群聊失败' });
    const groupId = this.lastID;
    const stmt = db.prepare('INSERT INTO group_members (group_id, user_id) VALUES (?, ?)');
    allMembers.forEach(uid => stmt.run(groupId, uid));
    stmt.finalize(() => {
      const groupObj = { id: groupId, name: name.trim(), owner_id: ownerId };
      allMembers.forEach(uid => {
        const sid = onlineUsers.get(uid);
        if (sid) {
          const sock = io.sockets.sockets.get(sid);
          if (sock) {
            sock.join(`group_${groupId}`);
            sock.emit('group_created', groupObj);
          }
        }
      });
      res.json({ group: groupObj });
    });
  });
});

// 媒体上传接口（图片 & 视频）
app.post('/api/upload', authMiddleware, (req, res) => {
  upload.single('media')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message || '上传失败' });
    if (!req.file) return res.status(400).json({ error: '未选择文件' });
    const msgType = req.file.mimetype.startsWith('video/') ? 'video' : 'image';
    res.json({ url: `/uploads/${req.file.filename}`, msgType });
  });
});

// 获取历史消息
app.get('/api/messages/:chatType/:targetId', authMiddleware, (req, res) => {
  const userId = req.user.id;
  const { chatType } = req.params;
  const targetId = parseInt(req.params.targetId, 10);

  let sql, params;
  if (chatType === 'public') {
    sql = `SELECT m.*, u.username as sender_name FROM messages m JOIN users u ON m.sender_id = u.id WHERE m.chat_type = 'public' ORDER BY m.id DESC LIMIT 60`;
    params = [];
  } else if (chatType === 'group') {
    sql = `SELECT m.*, u.username as sender_name FROM messages m JOIN users u ON m.sender_id = u.id WHERE m.chat_type = 'group' AND m.target_id = ? ORDER BY m.id DESC LIMIT 60`;
    params = [targetId];
  } else {
    sql = `SELECT m.*, u.username as sender_name FROM messages m JOIN users u ON m.sender_id = u.id WHERE m.chat_type = 'private' AND ((m.sender_id = ? AND m.target_id = ?) OR (m.sender_id = ? AND m.target_id = ?)) ORDER BY m.id DESC LIMIT 60`;
    params = [userId, targetId, targetId, userId];
  }

  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows.reverse());
  });
});

// 查询群语音房间当前通话成员
app.get('/api/voice-room/:roomKey', authMiddleware, (req, res) => {
  const room = groupVoiceRooms.get(req.params.roomKey);
  const members = room ? Array.from(room.entries()).map(([id, info]) => ({ id, username: info.username })) : [];
  res.json({ members });
});

// ================= 4. Socket.IO 实时通信、撤回与 WebRTC 信令 =================

io.use((socket, next) => {
  const token = socket.handshake.auth.token;
  if (!token) return next(new Error('认证失败'));
  try {
    socket.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    next(new Error('Token 无效'));
  }
});

io.on('connection', (socket) => {
  const userId = socket.user.id;
  const username = socket.user.username;

  onlineUsers.set(userId, socket.id);
  io.emit('user_status', { userId, online: true });

  // 自动加入所属群聊频道
  db.all('SELECT group_id FROM group_members WHERE user_id = ?', [userId], (err, rows) => {
    if (!err && rows) rows.forEach(r => socket.join(`group_${r.group_id}`));
  });

  // 发送消息
  socket.on('send_message', ({ chatType, targetId, msgType = 'text', content }) => {
    if (!content || !content.trim()) return;
    const cleanContent = content.trim();
    const createdAt = new Date().toISOString();

    db.run(
      'INSERT INTO messages (sender_id, target_id, chat_type, msg_type, content, is_recalled, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
      [userId, targetId, chatType, msgType, cleanContent, createdAt],
      function (err) {
        if (err) return;
        const msgData = {
          id: this.lastID,
          sender_id: userId,
          sender_name: username,
          target_id: targetId,
          chat_type: chatType,
          msg_type: msgType,
          content: cleanContent,
          is_recalled: 0,
          created_at: createdAt
        };

        if (chatType === 'public') {
          io.emit('receive_message', msgData);
        } else if (chatType === 'group') {
          io.to(`group_${targetId}`).emit('receive_message', msgData);
        } else if (chatType === 'private') {
          socket.emit('receive_message', msgData);
          const targetSocket = onlineUsers.get(targetId);
          if (targetSocket) io.to(targetSocket).emit('receive_message', msgData);
        }
      }
    );
  });

  // 消息撤回（2分钟内可撤回）
  socket.on('recall_message', ({ messageId }) => {
    db.get('SELECT * FROM messages WHERE id = ?', [messageId], (err, msg) => {
      if (err || !msg || msg.sender_id !== userId || msg.is_recalled) return;

      const diffMs = Date.now() - new Date(msg.created_at).getTime();
      if (diffMs > 2 * 60 * 1000) {
        return socket.emit('recall_error', { message: '发送超过2分钟的消息无法撤回' });
      }

      // 清理服务器本地的图片/视频文件
      if ((msg.msg_type === 'image' || msg.msg_type === 'video') && msg.content.startsWith('/uploads/')) {
        const filePath = path.join(__dirname, 'public', msg.content);
        fs.unlink(filePath, () => {});
      }

      db.run('UPDATE messages SET is_recalled = 1, content = "" WHERE id = ?', [messageId], (err) => {
        if (err) return;
        const payload = {
          messageId: msg.id,
          senderId: userId,
          senderName: username,
          chatType: msg.chat_type,
          targetId: msg.target_id
        };

        if (msg.chat_type === 'public') {
          io.emit('message_recalled', payload);
        } else if (msg.chat_type === 'group') {
          io.to(`group_${msg.target_id}`).emit('message_recalled', payload);
        } else if (msg.chat_type === 'private') {
          socket.emit('message_recalled', payload);
          const targetSocket = onlineUsers.get(msg.target_id);
          if (targetSocket) io.to(targetSocket).emit('message_recalled', payload);
        }
      });
    });
  });

  // -------- 1. 一对一私聊 WebRTC 语音信令 --------
  socket.on('call_user', ({ targetUserId, offer }) => {
    const targetSocket = onlineUsers.get(targetUserId);
    if (!targetSocket) return socket.emit('call_unavailable', { reason: '对方当前不在线' });
    io.to(targetSocket).emit('incoming_call', { fromUserId: userId, fromUsername: username, offer });
  });

  socket.on('answer_call', ({ targetUserId, answer }) => {
    const targetSocket = onlineUsers.get(targetUserId);
    if (targetSocket) io.to(targetSocket).emit('call_answered', { fromUserId: userId, answer });
  });

  socket.on('ice_candidate', ({ targetUserId, candidate }) => {
    const targetSocket = onlineUsers.get(targetUserId);
    if (targetSocket) io.to(targetSocket).emit('ice_candidate', { fromUserId: userId, candidate });
  });

  socket.on('hangup_call', ({ targetUserId }) => {
    const targetSocket = onlineUsers.get(targetUserId);
    if (targetSocket) io.to(targetSocket).emit('call_ended', { fromUserId: userId });
  });

  // -------- 2. 群聊 / 大厅多人 WebRTC 语音房间信令 --------
  socket.on('join_voice_room', ({ roomKey }) => {
    if (!groupVoiceRooms.has(roomKey)) groupVoiceRooms.set(roomKey, new Map());
    const room = groupVoiceRooms.get(roomKey);

    const existingMembers = Array.from(room.entries())
      .filter(([uid]) => uid !== userId)
      .map(([uid, info]) => ({ userId: uid, username: info.username }));

    room.set(userId, { socketId: socket.id, username });
    socket.currentVoiceRoom = roomKey;

    socket.emit('voice_room_peers', { roomKey, peers: existingMembers });
    io.emit('voice_room_updated', {
      roomKey,
      members: Array.from(room.entries()).map(([id, info]) => ({ id, username: info.username }))
    });
  });

  socket.on('group_rtc_offer', ({ targetUserId, roomKey, offer }) => {
    const targetSocket = onlineUsers.get(targetUserId);
    if (targetSocket) {
      io.to(targetSocket).emit('group_rtc_offer', { fromUserId: userId, fromUsername: username, roomKey, offer });
    }
  });

  socket.on('group_rtc_answer', ({ targetUserId, roomKey, answer }) => {
    const targetSocket = onlineUsers.get(targetUserId);
    if (targetSocket) {
      io.to(targetSocket).emit('group_rtc_answer', { fromUserId: userId, roomKey, answer });
    }
  });

  socket.on('group_rtc_ice', ({ targetUserId, candidate }) => {
    const targetSocket = onlineUsers.get(targetUserId);
    if (targetSocket) {
      io.to(targetSocket).emit('group_rtc_ice', { fromUserId: userId, candidate });
    }
  });

  function leaveVoiceRoom() {
    const roomKey = socket.currentVoiceRoom;
    if (!roomKey) return;
    const room = groupVoiceRooms.get(roomKey);
    if (room) {
      room.delete(userId);
      room.forEach((info) => {
        io.to(info.socketId).emit('group_rtc_peer_left', { userId });
      });
      io.emit('voice_room_updated', {
        roomKey,
        members: Array.from(room.entries()).map(([id, info]) => ({ id, username: info.username }))
      });
      if (room.size === 0) groupVoiceRooms.delete(roomKey);
    }
    socket.currentVoiceRoom = null;
  }

  socket.on('leave_voice_room', leaveVoiceRoom);

  socket.on('disconnect', () => {
    leaveVoiceRoom();
    onlineUsers.delete(userId);
    io.emit('user_status', { userId, online: false });
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`聊天室 Pro v4.0 已启动: http://0.0.0.0:${PORT}`);
});
