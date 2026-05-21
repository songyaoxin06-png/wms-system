const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');
const expressLayouts = require('express-ejs-layouts');
const cookieSession = require('cookie-session');

const app = express();
const db = new Database('wms.db');
db.pragma('foreign_keys = ON');

app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));
app.use(expressLayouts);
app.set('layout', 'layout');
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// ==================== Session ====================
app.use(cookieSession({
  name: 'wms_session',
  secret: 'wms-internal-secret-2024',
  maxAge: 24 * 60 * 60 * 1000,
  httpOnly: true
}));

// ==================== 初始化数据库 ====================

db.exec(`
  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    barcode TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    supplier TEXT NOT NULL DEFAULT '',
    description TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS locations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS inventory (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER NOT NULL,
    location_id INTEGER NOT NULL,
    quantity INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (product_id) REFERENCES products(id),
    FOREIGN KEY (location_id) REFERENCES locations(id),
    UNIQUE(product_id, location_id)
  );

  CREATE TABLE IF NOT EXISTS inbound_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_no TEXT NOT NULL,
    product_id INTEGER NOT NULL,
    quantity INTEGER NOT NULL,
    location_id INTEGER NOT NULL,
    operator TEXT NOT NULL DEFAULT '',
    remark TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (product_id) REFERENCES products(id),
    FOREIGN KEY (location_id) REFERENCES locations(id)
  );

  CREATE TABLE IF NOT EXISTS transfer_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_no TEXT NOT NULL,
    product_id INTEGER NOT NULL,
    quantity INTEGER NOT NULL,
    from_location_id INTEGER NOT NULL,
    to_location_id INTEGER NOT NULL,
    operator TEXT NOT NULL DEFAULT '',
    remark TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (product_id) REFERENCES products(id),
    FOREIGN KEY (from_location_id) REFERENCES locations(id),
    FOREIGN KEY (to_location_id) REFERENCES locations(id)
  );

  CREATE TABLE IF NOT EXISTS outbound_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_no TEXT NOT NULL,
    product_id INTEGER NOT NULL,
    quantity INTEGER NOT NULL,
    location_id INTEGER NOT NULL,
    operator TEXT NOT NULL DEFAULT '',
    remark TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (product_id) REFERENCES products(id),
    FOREIGN KEY (location_id) REFERENCES locations(id)
  );
`);

// 初始化默认库位
const locCount = db.prepare('SELECT COUNT(*) as cnt FROM locations').get();
if (locCount.cnt === 0) {
  const insertLoc = db.prepare('INSERT INTO locations (code, name) VALUES (?, ?)');
  const locations = [
    ['A-01-01', 'A区-01排-01位'], ['A-01-02', 'A区-01排-02位'],
    ['A-02-01', 'A区-02排-01位'], ['B-01-01', 'B区-01排-01位'],
    ['B-01-02', 'B区-01排-02位'],
  ];
  const initLocs = db.transaction((locs) => { for (const l of locs) insertLoc.run(l[0], l[1]); });
  initLocs(locations);
}

// 初始化用户表
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    password TEXT NOT NULL,
    can_delete INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS delete_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    record_type TEXT NOT NULL,
    record_id INTEGER NOT NULL,
    record_info TEXT NOT NULL DEFAULT '',
    deleted_by TEXT NOT NULL,
    deleted_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  );
`);
const userCount = db.prepare('SELECT COUNT(*) as cnt FROM users').get();
if (userCount.cnt === 0) {
  db.prepare('INSERT INTO users (username, display_name, password, can_delete) VALUES (?, ?, ?, ?)')
    .run('admin1', '管理员1', 'admin123', 1);
  db.prepare('INSERT INTO users (username, display_name, password, can_delete) VALUES (?, ?, ?, ?)')
    .run('admin2', '管理员2', 'admin456', 0);
}

// ==================== 辅助函数 ====================
function today() { return new Date().toISOString().slice(0, 10); }
function genOrderNo(prefix) { return prefix + new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14); }

// ==================== 认证中间件 ====================

app.use((req, res, next) => {
  res.locals.user = req.session.user || null;
  next();
});

function requireAuth(req, res, next) {
  if (req.session.user) return next();
  res.redirect('/login');
}

function requireDelete(req, res, next) {
  if (req.session.user && req.session.user.can_delete) return next();
  return res.status(403).send(
    '<script>alert("您没有删除权限，请联系管理员1操作");history.back();</script>'
  );
}

// ==================== 认证路由 ====================

app.get('/login', (req, res) => {
  if (req.session.user) return res.redirect('/');
  res.render('login', { error: null, layout: false });
});

app.post('/login', (req, res) => {
  const { username, password } = req.body;
  const user = db.prepare(
    'SELECT id, username, display_name, can_delete FROM users WHERE username = ? AND password = ?'
  ).get((username || '').trim(), (password || '').trim());

  if (!user) {
    return res.render('login', { error: '用户名或密码错误', layout: false });
  }

  req.session.user = {
    id: user.id,
    username: user.username,
    display_name: user.display_name,
    can_delete: !!user.can_delete
  };

  const returnTo = req.session.returnTo || '/';
  delete req.session.returnTo;
  res.redirect(returnTo);
});

app.get('/logout', (req, res) => {
  req.session = null;
  res.redirect('/login');
});

app.post('/switch-account', requireAuth, (req, res) => {
  const currentUsername = req.session.user.username;
  const targetUsername = (currentUsername === 'admin1') ? 'admin2' : 'admin1';

  const user = db.prepare(
    'SELECT id, username, display_name, can_delete FROM users WHERE username = ?'
  ).get(targetUsername);

  if (user) {
    req.session.user = {
      id: user.id,
      username: user.username,
      display_name: user.display_name,
      can_delete: !!user.can_delete
    };
  }

  const referrer = req.get('Referrer') || '/';
  res.redirect(referrer);
});

// 全局登录保护（登录页和静态资源除外）
app.use((req, res, next) => {
  if (req.session.user || req.path === '/login' || req.path.startsWith('/style.css')) {
    return next();
  }
  req.session.returnTo = req.originalUrl;
  res.redirect('/login');
});

// ==================== 仪表盘 ====================
app.get('/', (req, res) => {
  const productCount = db.prepare('SELECT COUNT(*) as cnt FROM products').get().cnt;
  const totalInventory = db.prepare('SELECT COALESCE(SUM(quantity), 0) as total FROM inventory').get().total;
  const todayStr = today();
  const todayInbound = db.prepare(
    'SELECT COALESCE(SUM(quantity), 0) as total FROM inbound_records WHERE created_at LIKE ?'
  ).get(todayStr + '%').total;
  const todayOutbound = db.prepare(
    'SELECT COALESCE(SUM(quantity), 0) as total FROM outbound_records WHERE created_at LIKE ?'
  ).get(todayStr + '%').total;

  const recentRecords = db.prepare(`
    SELECT '入库' as type, order_no, p.name as product_name, quantity,
           l.code as location, operator, ir.created_at as created_at
    FROM inbound_records ir JOIN products p ON ir.product_id = p.id
    JOIN locations l ON ir.location_id = l.id
    UNION ALL
    SELECT '移库', order_no, p.name, quantity,
           (SELECT code FROM locations WHERE id = tr.from_location_id) || ' -> ' ||
           (SELECT code FROM locations WHERE id = tr.to_location_id),
           operator, tr.created_at
    FROM transfer_records tr JOIN products p ON tr.product_id = p.id
    UNION ALL
    SELECT '出库', order_no, p.name, quantity, l.code,
           operator, obr.created_at
    FROM outbound_records obr JOIN products p ON obr.product_id = p.id
    JOIN locations l ON obr.location_id = l.id
    ORDER BY 7 DESC LIMIT 10
  `).all();

  res.render('dashboard', { productCount, totalInventory, todayInbound, todayOutbound, recentRecords });
});

// ==================== 商品管理 ====================
app.get('/products', (req, res) => {
  const { keyword } = req.query;
  let query = 'SELECT * FROM products';
  const params = [];
  if (keyword) {
    query += ' WHERE name LIKE ? OR barcode LIKE ? OR supplier LIKE ?';
    const kw = `%${keyword}%`;
    params.push(kw, kw, kw);
  }
  query += ' ORDER BY id DESC';
  const products = db.prepare(query).all(...params);
  res.render('products', { products, keyword: keyword || '' });
});

app.get('/product/add', (req, res) => {
  res.render('product_form', { product: null });
});

app.post('/product/add', (req, res) => {
  const { barcode, name, supplier, description } = req.body;
  try {
    db.prepare('INSERT INTO products (barcode, name, supplier, description) VALUES (?, ?, ?, ?)')
      .run(barcode.trim(), name.trim(), supplier.trim(), (description || '').trim());
  } catch (e) {
    return res.send(`<script>alert('条码重复或数据错误');history.back();</script>`);
  }
  res.redirect('/products');
});

app.get('/product/edit/:id', (req, res) => {
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!product) return res.send("<script>alert('商品不存在');history.back();</script>");
  res.render('product_form', { product });
});

app.post('/product/edit/:id', (req, res) => {
  const { barcode, name, supplier, description } = req.body;
  try {
    db.prepare("UPDATE products SET barcode=?, name=?, supplier=?, description=?, updated_at=datetime('now','localtime') WHERE id=?")
      .run(barcode.trim(), name.trim(), supplier.trim(), (description || '').trim(), req.params.id);
  } catch (e) {
    return res.send(`<script>alert('条码重复或数据错误');history.back();</script>`);
  }
  res.redirect('/products');
});

app.post('/product/delete/:id', requireAuth, requireDelete, (req, res) => {
  const productId = req.params.id;
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(productId);
  if (!product) return res.send("<script>alert('商品不存在');history.back();</script>");

  const deleteProductTx = db.transaction(() => {
    db.prepare('DELETE FROM inbound_records WHERE product_id = ?').run(productId);
    db.prepare('DELETE FROM transfer_records WHERE product_id = ?').run(productId);
    db.prepare('DELETE FROM outbound_records WHERE product_id = ?').run(productId);
    db.prepare('DELETE FROM inventory WHERE product_id = ?').run(productId);
    db.prepare('DELETE FROM products WHERE id = ?').run(productId);
    db.prepare('INSERT INTO delete_log (record_type, record_id, record_info, deleted_by) VALUES (?, ?, ?, ?)')
      .run('product', productId, JSON.stringify(product), req.session.user.display_name);
  });
  deleteProductTx();
  res.redirect('/products');
});

// ==================== 入库管理 ====================
app.get('/inbound', (req, res) => {
  const { keyword, date_from, date_to } = req.query;
  let query = `
    SELECT ir.*, p.name as product_name, p.barcode, l.code as location_code
    FROM inbound_records ir
    JOIN products p ON ir.product_id = p.id
    JOIN locations l ON ir.location_id = l.id
    WHERE 1=1
  `;
  const params = [];
  if (keyword) {
    query += ' AND (p.name LIKE ? OR p.barcode LIKE ?)';
    const kw = `%${keyword}%`;
    params.push(kw, kw);
  }
  if (date_from) { query += ' AND ir.created_at >= ?'; params.push(date_from); }
  if (date_to) { query += ' AND ir.created_at <= ?'; params.push(date_to + ' 23:59:59'); }
  query += ' ORDER BY ir.created_at DESC';
  const records = db.prepare(query).all(...params);
  const products = db.prepare('SELECT * FROM products ORDER BY name').all();
  const locations = db.prepare('SELECT * FROM locations ORDER BY code').all();
  res.render('inbound', { records, products, locations, keyword: keyword || '', date_from: date_from || '', date_to: date_to || '' });
});

app.post('/inbound', (req, res) => {
  const { product_id, quantity, location_id, operator, remark } = req.body;
  const orderNo = genOrderNo('IN');

  const insertRecord = db.prepare(
    'INSERT INTO inbound_records (order_no, product_id, quantity, location_id, operator, remark) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const upsertInv = db.prepare(`
    INSERT INTO inventory (product_id, location_id, quantity)
    VALUES (?, ?, ?)
    ON CONFLICT(product_id, location_id) DO UPDATE SET quantity = quantity + ?
  `);

  const inboundTx = db.transaction(() => {
    insertRecord.run(orderNo, product_id, quantity, location_id, operator.trim(), (remark || '').trim());
    upsertInv.run(product_id, location_id, quantity, quantity);
  });
  inboundTx();

  res.redirect('/inbound');
});

app.post('/inbound/delete/:id', requireAuth, requireDelete, (req, res) => {
  const record = db.prepare(`
    SELECT ir.*, p.name as product_name FROM inbound_records ir
    JOIN products p ON ir.product_id = p.id WHERE ir.id = ?
  `).get(req.params.id);
  if (!record) return res.send("<script>alert('记录不存在');history.back();</script>");

  const stock = db.prepare(
    'SELECT quantity FROM inventory WHERE product_id = ? AND location_id = ?'
  ).get(record.product_id, record.location_id);
  const currentQty = stock ? stock.quantity : 0;
  if (currentQty < record.quantity) {
    return res.send("<script>alert('当前库存不足，无法撤销此入库记录（当前库存: " + currentQty + "，入库量: " + record.quantity + "）');history.back();</script>");
  }

  const deleteTx = db.transaction(() => {
    db.prepare('UPDATE inventory SET quantity = quantity - ? WHERE product_id = ? AND location_id = ?')
      .run(record.quantity, record.product_id, record.location_id);
    db.prepare('DELETE FROM inbound_records WHERE id = ?').run(req.params.id);
    db.prepare('INSERT INTO delete_log (record_type, record_id, record_info, deleted_by) VALUES (?, ?, ?, ?)')
      .run('inbound', req.params.id, JSON.stringify(record), req.session.user.display_name);
  });
  deleteTx();
  res.redirect('/inbound');
});

// ==================== 移库管理 ====================
app.get('/transfer', (req, res) => {
  const { keyword, date_from, date_to } = req.query;
  let query = `
    SELECT tr.*, p.name as product_name, p.barcode,
           fl.code as from_code, tl.code as to_code
    FROM transfer_records tr
    JOIN products p ON tr.product_id = p.id
    JOIN locations fl ON tr.from_location_id = fl.id
    JOIN locations tl ON tr.to_location_id = tl.id
    WHERE 1=1
  `;
  const params = [];
  if (keyword) {
    query += ' AND (p.name LIKE ? OR p.barcode LIKE ?)';
    const kw = `%${keyword}%`;
    params.push(kw, kw);
  }
  if (date_from) { query += ' AND tr.created_at >= ?'; params.push(date_from); }
  if (date_to) { query += ' AND tr.created_at <= ?'; params.push(date_to + ' 23:59:59'); }
  query += ' ORDER BY tr.created_at DESC';
  const records = db.prepare(query).all(...params);
  const products = db.prepare('SELECT * FROM products ORDER BY name').all();
  const locations = db.prepare('SELECT * FROM locations ORDER BY code').all();
  res.render('transfer', { records, products, locations, keyword: keyword || '', date_from: date_from || '', date_to: date_to || '' });
});

app.post('/transfer', (req, res) => {
  const { product_id, quantity, from_location_id, to_location_id, operator, remark } = req.body;
  if (from_location_id === to_location_id) {
    return res.send("<script>alert('源库位和目标库位不能相同');history.back();</script>");
  }
  const stock = db.prepare(
    'SELECT quantity FROM inventory WHERE product_id = ? AND location_id = ?'
  ).get(product_id, from_location_id);
  if (!stock || stock.quantity < parseInt(quantity)) {
    return res.send("<script>alert('源库位库存不足');history.back();</script>");
  }

  const orderNo = genOrderNo('TR');
  const insertRecord = db.prepare(
    'INSERT INTO transfer_records (order_no, product_id, quantity, from_location_id, to_location_id, operator, remark) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const decrInv = db.prepare('UPDATE inventory SET quantity = quantity - ? WHERE product_id = ? AND location_id = ?');
  const upsertInv = db.prepare(`
    INSERT INTO inventory (product_id, location_id, quantity)
    VALUES (?, ?, ?)
    ON CONFLICT(product_id, location_id) DO UPDATE SET quantity = quantity + ?
  `);

  const transferTx = db.transaction(() => {
    insertRecord.run(orderNo, product_id, quantity, from_location_id, to_location_id, operator.trim(), (remark || '').trim());
    decrInv.run(quantity, product_id, from_location_id);
    upsertInv.run(product_id, to_location_id, quantity, quantity);
  });
  transferTx();

  res.redirect('/transfer');
});

app.post('/transfer/delete/:id', requireAuth, requireDelete, (req, res) => {
  const record = db.prepare(`
    SELECT tr.*, p.name as product_name FROM transfer_records tr
    JOIN products p ON tr.product_id = p.id WHERE tr.id = ?
  `).get(req.params.id);
  if (!record) return res.send("<script>alert('记录不存在');history.back();</script>");

  const toStock = db.prepare(
    'SELECT quantity FROM inventory WHERE product_id = ? AND location_id = ?'
  ).get(record.product_id, record.to_location_id);
  const currentQty = toStock ? toStock.quantity : 0;
  if (currentQty < record.quantity) {
    return res.send("<script>alert('目标库位当前库存不足，无法撤销此移库记录（当前库存: " + currentQty + "，移库量: " + record.quantity + "）');history.back();</script>");
  }

  const deleteTx = db.transaction(() => {
    db.prepare('UPDATE inventory SET quantity = quantity - ? WHERE product_id = ? AND location_id = ?')
      .run(record.quantity, record.product_id, record.to_location_id);
    db.prepare('UPDATE inventory SET quantity = quantity + ? WHERE product_id = ? AND location_id = ?')
      .run(record.quantity, record.product_id, record.from_location_id);
    db.prepare('DELETE FROM transfer_records WHERE id = ?').run(req.params.id);
    db.prepare('INSERT INTO delete_log (record_type, record_id, record_info, deleted_by) VALUES (?, ?, ?, ?)')
      .run('transfer', req.params.id, JSON.stringify(record), req.session.user.display_name);
  });
  deleteTx();
  res.redirect('/transfer');
});

// API: 查询商品在各库位的库存
app.get('/api/inventory', (req, res) => {
  const rows = db.prepare(`
    SELECT inv.quantity, l.id as location_id, l.code, l.name
    FROM inventory inv JOIN locations l ON inv.location_id = l.id
    WHERE inv.product_id = ?
  `).all(req.query.product_id);
  res.json(rows);
});

// ==================== 出库管理 ====================
app.get('/outbound', (req, res) => {
  const { keyword, date_from, date_to } = req.query;
  let query = `
    SELECT obr.*, p.name as product_name, p.barcode, l.code as location_code
    FROM outbound_records obr
    JOIN products p ON obr.product_id = p.id
    JOIN locations l ON obr.location_id = l.id
    WHERE 1=1
  `;
  const params = [];
  if (keyword) {
    query += ' AND (p.name LIKE ? OR p.barcode LIKE ?)';
    const kw = `%${keyword}%`;
    params.push(kw, kw);
  }
  if (date_from) { query += ' AND obr.created_at >= ?'; params.push(date_from); }
  if (date_to) { query += ' AND obr.created_at <= ?'; params.push(date_to + ' 23:59:59'); }
  query += ' ORDER BY obr.created_at DESC';
  const records = db.prepare(query).all(...params);
  const products = db.prepare('SELECT * FROM products ORDER BY name').all();
  const locations = db.prepare('SELECT * FROM locations ORDER BY code').all();
  res.render('outbound', { records, products, locations, keyword: keyword || '', date_from: date_from || '', date_to: date_to || '' });
});

app.post('/outbound', (req, res) => {
  const { product_id, quantity, location_id, operator, remark } = req.body;
  const stock = db.prepare(
    'SELECT quantity FROM inventory WHERE product_id = ? AND location_id = ?'
  ).get(product_id, location_id);
  if (!stock || stock.quantity < parseInt(quantity)) {
    return res.send("<script>alert('库存不足');history.back();</script>");
  }

  const orderNo = genOrderNo('OUT');
  const insertRecord = db.prepare(
    'INSERT INTO outbound_records (order_no, product_id, quantity, location_id, operator, remark) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const decrInv = db.prepare('UPDATE inventory SET quantity = quantity - ? WHERE product_id = ? AND location_id = ?');

  const outboundTx = db.transaction(() => {
    insertRecord.run(orderNo, product_id, quantity, location_id, operator.trim(), (remark || '').trim());
    decrInv.run(quantity, product_id, location_id);
  });
  outboundTx();

  res.redirect('/outbound');
});

app.post('/outbound/delete/:id', requireAuth, requireDelete, (req, res) => {
  const record = db.prepare(`
    SELECT obr.*, p.name as product_name FROM outbound_records obr
    JOIN products p ON obr.product_id = p.id WHERE obr.id = ?
  `).get(req.params.id);
  if (!record) return res.send("<script>alert('记录不存在');history.back();</script>");

  const deleteTx = db.transaction(() => {
    db.prepare('UPDATE inventory SET quantity = quantity + ? WHERE product_id = ? AND location_id = ?')
      .run(record.quantity, record.product_id, record.location_id);
    db.prepare('DELETE FROM outbound_records WHERE id = ?').run(req.params.id);
    db.prepare('INSERT INTO delete_log (record_type, record_id, record_info, deleted_by) VALUES (?, ?, ?, ?)')
      .run('outbound', req.params.id, JSON.stringify(record), req.session.user.display_name);
  });
  deleteTx();
  res.redirect('/outbound');
});

// ==================== 库存查询 ====================
app.get('/inventory', (req, res) => {
  const { keyword, location_id } = req.query;
  let query = `
    SELECT inv.*, p.name as product_name, p.barcode, p.supplier,
           l.code as location_code, l.name as location_name
    FROM inventory inv
    JOIN products p ON inv.product_id = p.id
    JOIN locations l ON inv.location_id = l.id
    WHERE inv.quantity > 0
  `;
  const params = [];
  if (keyword) {
    query += ' AND (p.name LIKE ? OR p.barcode LIKE ? OR p.supplier LIKE ?)';
    const kw = `%${keyword}%`;
    params.push(kw, kw, kw);
  }
  if (location_id) {
    query += ' AND l.id = ?';
    params.push(location_id);
  }
  query += ' ORDER BY l.code, p.name';
  const rows = db.prepare(query).all(...params);
  const locations = db.prepare('SELECT * FROM locations ORDER BY code').all();
  res.render('inventory', { rows, locations, keyword: keyword || '', selected_location: location_id || '' });
});

// ==================== 操作记录 ====================
app.get('/records', (req, res) => {
  const { operator, type, date_from, date_to } = req.query;
  const conditions = [];
  const params = [];
  if (operator) { conditions.push('operator LIKE ?'); params.push(`%${operator}%`); }
  if (date_from) { conditions.push('created_at >= ?'); params.push(date_from); }
  if (date_to) { conditions.push('created_at <= ?'); params.push(date_to + ' 23:59:59'); }

  const tables = [
    ['入库', 'inbound_records', '(SELECT code FROM locations WHERE id = location_id)'],
    ['移库', 'transfer_records', "(SELECT code FROM locations WHERE id = from_location_id) || ' -> ' || (SELECT code FROM locations WHERE id = to_location_id)"],
    ['出库', 'outbound_records', '(SELECT code FROM locations WHERE id = location_id)'],
  ];

  let allRecords = [];
  for (const [t, table, locExpr] of tables) {
    if (type && type !== t) continue;
    let cond = conditions.length > 0 ? ' AND ' + conditions.join(' AND ') : '';
    const rows = db.prepare(`
      SELECT '${t}' as type, order_no, p.name as product_name, quantity,
             ${locExpr} as location, operator, remark, r.created_at
      FROM ${table} r JOIN products p ON r.product_id = p.id
      WHERE 1=1 ${cond} ORDER BY r.created_at DESC
    `).all(...params);
    allRecords = allRecords.concat(rows);
  }
  allRecords.sort((a, b) => b.created_at.localeCompare(a.created_at));

  res.render('records', {
    records: allRecords,
    operator: operator || '',
    type: type || '',
    date_from: date_from || '',
    date_to: date_to || ''
  });
});

// ==================== 启动 ====================
const PORT = process.env.PORT || 5000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`WMS 仓储管理系统已启动: http://localhost:${PORT}`);
});
