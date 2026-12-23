const multer = require('multer');
const crypto = require('crypto');
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const Database = require('better-sqlite3');

const PORT = process.env.PORT || 3000;
const DRAW_COST = 6;   // 每次抽卡消耗点数
const MAX_HOLD = 2;    // 每人同时最多持有张数
const MAX_POINTS = 999999;

/* ------------------ 数据库 ------------------ */
const dbPath = process.env.DB_PATH || path.join(__dirname, 'game.db');
const db = new Database(dbPath);db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS pool (
  type      TEXT PRIMARY KEY,
  total     INTEGER NOT NULL,
  remaining INTEGER NOT NULL,
  returns   INTEGER NOT NULL   -- 1 = 使用后回归卡池
);
CREATE TABLE IF NOT EXISTS users (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,
  points     INTEGER NOT NULL DEFAULT 0,
  mercy      INTEGER NOT NULL DEFAULT 0,
  redeemed   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);CREATE TABLE IF NOT EXISTS holdings (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id  TEXT NOT NULL,
  type     TEXT NOT NULL,
  image_name TEXT NOT NULL,
  drawn_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_holdings_user ON holdings(user_id);
`);

/* ------------------ 初始化卡池 ------------------ */
const POOL_CONFIG = [
  // A 卡不用数量，用特定图片池代替
  { type: 'B',     total: 20, returns: 0 }, 
  { type: 'C',     total: -1, returns: 0 }, 
  { type: 'BLANK', total: -1, returns: 0 }  
];

// 👇 新增：12张武器的具体名单
const WEAPON_LIST = [
  '钥匙牌1.png', '钥匙牌2.png', '钥匙牌3.png', '钥匙牌4.png', 
  '钥匙牌5.png', '钥匙牌6.png', '钥匙牌7.png', '钥匙牌8.png', 
  '钥匙牌9.png', '钥匙牌10.png', '钥匙牌11.png', '钥匙牌12.png'
];
const initPool = db.transaction(() => {
  for (const c of POOL_CONFIG) {
    const exists = db.prepare('SELECT type FROM pool WHERE type = ?').get(c.type);
    if (!exists) {
      const initRemaining = c.total === -1 ? 999999 : c.total; 
      db.prepare('INSERT INTO pool (type, total, remaining, returns) VALUES (?, ?, ?, ?)')
        .run(c.type, c.total, initRemaining, c.returns);
    }
  }
});
initPool();

/* ------------------ 预编译语句 ------------------ */
const stmt = {
  getUserById:   db.prepare('SELECT * FROM users WHERE id = ?'),
  getUserByName: db.prepare('SELECT * FROM users WHERE name = ?'),
insertUser: db.prepare('INSERT INTO users (id, name, points, mercy, created_at) VALUES (?, ?, ?, ?, ?)'),  setPoints:     db.prepare('UPDATE users SET points = ? WHERE id = ?'),
  deductPoints:  db.prepare('UPDATE users SET points = points - ? WHERE id = ?'),
  countHold:     db.prepare('SELECT COUNT(*) AS c FROM holdings WHERE user_id = ?'),
  listHold: db.prepare('SELECT id, type, image_name, drawn_at FROM holdings WHERE user_id = ? ORDER BY drawn_at ASC'),
  getHold:       db.prepare('SELECT * FROM holdings WHERE id = ? AND user_id = ?'),
  delHold:       db.prepare('DELETE FROM holdings WHERE id = ?'),
  insertHold: db.prepare('INSERT INTO holdings (user_id, type, image_name, drawn_at) VALUES (?, ?, ?, ?)'),
  poolAvail:     db.prepare('SELECT type, remaining FROM pool WHERE remaining > 0'),
  poolAll:       db.prepare('SELECT type, total, remaining, returns FROM pool'),
  decPool:       db.prepare('UPDATE pool SET remaining = remaining - 1 WHERE type = ?'),
  incPool:       db.prepare('UPDATE pool SET remaining = remaining + 1 WHERE type = ?'),
  getPoolType:   db.prepare('SELECT * FROM pool WHERE type = ?')
};

/* ------------------ 状态读取 ------------------ */
function getPoolState() {
  const rows = stmt.poolAll.all();
  
  // 👇 新增：实时计算武器（A卡）的剩余数量和总数
  const usedWeapons = db.prepare("SELECT image_name FROM holdings WHERE type = 'A'").all().map(h => h.image_name);
  const aRemaining = 12 - usedWeapons.length;
  
  const totalRemaining = rows.reduce((s, r) => s + (r.remaining > 0 && r.remaining < 999999 ? r.remaining : 0), 0) + aRemaining;
  
  // 把 A 卡虚拟组装进返回的列表里
  const result = [
    { type: 'A', total: 12, remaining: aRemaining, returns: true, ratio: totalRemaining === 0 ? 0 : +(aRemaining / totalRemaining * 100).toFixed(1) }
  ];

  rows.forEach(r => {
    const isInfinite = r.total === -1;
    const displayRemaining = isInfinite ? '∞' : r.remaining;
    
    result.push({
      type: r.type,
      total: isInfinite ? '∞' : r.total,
      remaining: displayRemaining,
      returns: r.returns === 1,
      ratio: (isInfinite || totalRemaining === 0) ? 0 : +(r.remaining / totalRemaining * 100).toFixed(1) 
    });
  });
  
  return result;
}
function getUserState(userId) {
  const user = stmt.getUserById.get(userId);
  if (!user) return null;
  
  const holdings = stmt.listHold.all(userId)
    .map(h => ({ id: Number(h.id), type: h.type, imageName: h.image_name, drawnAt: h.drawn_at }));
    
  // 👇 修复：必须把用户数据返回出去！而且合并了之前漏掉的 maxHold 逻辑
  return { id: user.id, name: user.name, points: user.points, mercy: user.mercy, holdings, maxHold: user.mercy === 5 ? 3 : MAX_HOLD };
}

/* ------------------ 抽卡事务（原子） ------------------ */
const drawTx = db.transaction((userId) => {
  const user = stmt.getUserById.get(userId);
  if (!user) throw Object.assign(new Error('用户不存在，请重新登录'), { status: 404 });
  if (user.points < DRAW_COST) throw Object.assign(new Error('点数不足，无法抽卡'), { status: 400 });

  const held = stmt.countHold.get(userId).c;
  const dynamicMaxHold = user.mercy === 5 ? 3 : MAX_HOLD;
  if (held >= dynamicMaxHold) throw Object.assign(new Error(`最多持有 ${dynamicMaxHold} 张，请先使用一张`), { status: 400 });

  const bStock = stmt.getPoolType.get('B')?.remaining || 0;
  const usedWeapons = db.prepare("SELECT image_name FROM holdings WHERE type = 'A'").all().map(h => h.image_name);
  const availableWeapons = WEAPON_LIST.filter(w => !usedWeapons.includes(w));
  const aStock = availableWeapons.length;

  let wA = 20, wB = 30, wC = 40, wBlank = 10;
  if (aStock <= 0) { wA = 0; wC += 16; wBlank += 4; }
  if (bStock <= 0) { wB = 0; wC += 24; wBlank += 6; }

  const totalWeight = wA + wB + wC + wBlank;
  let rand = Math.random() * totalWeight;
  let picked = 'BLANK';
  let pickedImage = '感谢参与.png';

  if (rand < wA) {
    picked = 'A';
    pickedImage = availableWeapons[Math.floor(Math.random() * availableWeapons.length)];
  } else if (rand < wA + wB) {
    picked = 'B';
    pickedImage = '医疗卡.png';
  } else if (rand < wA + wB + wC) {
    picked = 'C';
    pickedImage = '线索卡.png';
  }

  stmt.deductPoints.run(DRAW_COST, userId);
  if (picked === 'B') stmt.decPool.run('B');
  
  const info = stmt.insertHold.run(userId, picked, pickedImage, Date.now());

  return { holdingId: Number(info.lastInsertRowid), type: picked, imageName: pickedImage };
});

/* ------------------ 使用/消耗卡牌事务（原子） ------------------ */
const useTx = db.transaction((userId, holdingId) => {
  const h = stmt.getHold.get(holdingId, userId);
  if (!h) throw Object.assign(new Error('没有这张卡'), { status: 404 });
  stmt.delHold.run(holdingId);
  return { type: h.type, returned: h.type === 'A' };
});

/* ------------------ HTTP 服务 ------------------ */
const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const IMAGE_HASH_REWARDS = {
  '04fcc1126e6cf134fcdffff23166e5d8': 1,
  'c4ff4c40002de73cebd9b99fd5690f9': 2,
  'fdd97ebdf69e910a6403246e8b5bb0f0': 3,
  'd8bdaea5d0f8e7fcdcf784642c82daae': 4,
  '720a00c36bafc6e7609e896c3c3dfd59': 6,
  '0f47c4f8786ac03f2befe72cb67d20ef': 8,
  'dcdee336e711e035528854a2ae60ef89': 10,
  '4a28e2de77bd8b1da0b1ae352c345802': 20,
  '34b8029a0ccc6c24fd70c136326c8246': 30,
  '86538c5721dc00085aa91956873931c9': 40,
  '1c931c61439ae4568ee59ce264cea22a': 50,
  'f0ca55fa718ab4fd9852b611201bf566': 100
};

const upload = multer({ storage: multer.memoryStorage() });

app.post('/api/redeem-image', upload.single('image'), (req, res) => {
  const { userId } = req.body;
  const user = stmt.getUserById.get(userId);
  if (!user) return res.status(404).json({ error: '用户不存在' });
  if (!req.file) return res.status(400).json({ error: '请上传图片' });

  const hash = crypto.createHash('md5').update(req.file.buffer).digest('hex');
  const rewardPoints = IMAGE_HASH_REWARDS[hash];

  if (!rewardPoints) {
    return res.status(400).json({ error: '未知的图片，无法兑换' });
  }

  const newPoints = user.points + rewardPoints;
  db.prepare('UPDATE users SET points = ? WHERE id = ?').run(newPoints, userId);
  res.json({ success: true, newPoints, added: rewardPoints });
});
function configPayload() {
  return { drawCost: DRAW_COST, maxHold: MAX_HOLD };
}

/* 登录 / 更新点数 */
app.post('/api/login', (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 20);
  const points = Number(req.body.points);
  let mercy = Number(req.body.mercy);
  if (isNaN(mercy) || mercy < 0 || mercy > 5) mercy = 0;

  if (!name) return res.status(400).json({ error: '昵称不能为空' });
  if (!Number.isInteger(points) || points < 0 || points > MAX_POINTS) {
    return res.status(400).json({ error: `点数必须是 0 ~ ${MAX_POINTS} 的整数` });
  }

  let user = stmt.getUserByName.get(name);
  if (user) {
  // 老用户登录：只更新仁慈值，不覆盖点数！
  db.prepare('UPDATE users SET mercy = ? WHERE id = ?').run(mercy, user.id);
} else {
    const id = require('crypto').randomUUID(); // 👈 修复了 crypto 未引入的问题
    stmt.insertUser.run(id, name, points, mercy, Date.now());
    user = { id };
  }

  res.json({
    userId: user.id,
    user: getUserState(user.id),
    pool: getPoolState(),
    config: configPayload()
  });
});

/* 查询状态 */
app.get('/api/state', (req, res) => {
  const userId = String(req.query.userId || '');
  res.json({
    pool: getPoolState(),
    user: userId ? getUserState(userId) : null,
    config: configPayload()
  });
});

/* 抽卡 */
app.post('/api/draw', (req, res) => {
  const { userId } = req.body;
  try {
    const result = drawTx(userId);
    const user = getUserState(userId);
    const pool = getPoolState();
    res.json({ ...result, user, pool, config: configPayload() });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

/* 使用 / 消耗卡牌 */
app.post('/api/use', (req, res) => {
  const { userId } = req.body;
  const holdingId = Number(req.body.holdingId);
  if (!Number.isInteger(holdingId)) return res.status(400).json({ error: '参数错误' });

  try {
    const result = useTx(userId, holdingId);
    const user = getUserState(userId);
    const pool = getPoolState();
    res.json({ ...result, user, pool, config: configPayload() });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

io.on('connection', (socket) => {
  socket.emit('pool', getPoolState());
});

/* ================= 管理员专属接口 ================= */
app.get('/api/admin/users', (req, res) => {
  const adminName = req.query.adminName;
  if (adminName !== '庄园管家组') return res.status(403).json({ error: '无权限访问' });
  
  const users = db.prepare('SELECT id, name, points, created_at FROM users ORDER BY created_at DESC').all();
  const usersWithCards = users.map(user => {
    const holdings = db.prepare('SELECT type FROM holdings WHERE user_id = ?').all(user.id);
    user.cards = holdings.map(h => h.type);
    return user;
  });
  res.json({ users: usersWithCards, pool: getPoolState() });
});

app.post('/api/admin/add-points', (req, res) => {
  const { adminName, targetUserId, points } = req.body;
  if (adminName !== '庄园管家组') return res.status(403).json({ error: '无权限访问' });
  
  const addAmount = Number(points);
  if (!Number.isInteger(addAmount)) return res.status(400).json({ error: '分配的点数必须是整数' });

  const user = stmt.getUserById.get(targetUserId);
  if (!user) return res.status(404).json({ error: '该玩家不存在' });

  let newPoints = user.points + addAmount;
  if (newPoints < 0) newPoints = 0;
  if (newPoints > MAX_POINTS) newPoints = MAX_POINTS;

  stmt.setPoints.run(newPoints, targetUserId);
  res.json({ success: true, newPoints });
});

app.post('/api/admin/delete-user', (req, res) => {
  const { adminName, targetUserId } = req.body;
  if (adminName !== '庄园管家组') return res.status(403).json({ error: '无权限访问' });

  const targetUser = stmt.getUserById.get(targetUserId);
  if (!targetUser) return res.status(404).json({ error: '玩家不存在' });
  if (targetUser.name === '庄园管家组') return res.status(400).json({ error: '不能删除管理员账号！' });

  const deleteTx = db.transaction(() => {
    db.prepare('DELETE FROM holdings WHERE user_id = ?').run(targetUserId);
    db.prepare('DELETE FROM users WHERE id = ?').run(targetUserId);
  });
  
  deleteTx();
  res.json({ success: true });
});

server.listen(PORT, () => {
  console.log(`✅ 抽卡游戏已启动: http://localhost:${PORT}`);
  console.log(`   卡池初始: A=12(回归) B=20 C=无限 空白=无限`);
});