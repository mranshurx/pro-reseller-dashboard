#!/usr/bin/env node
require('dotenv').config();
const db = require('./db');

const [, , cmd, ...args] = process.argv;

function usage() {
  console.log(`usage:
  node panels.js list
  node panels.js add-panel "<name>" ["<tagline>"]
  node panels.js add-plan <panelId> "<label>" <hours> <price>
  node panels.js add-keys <planId> <file>      (one key per line)
  node panels.js stats`);
}

if (cmd === 'list') {
  const panels = db.prepare('SELECT * FROM panels ORDER BY sort_order, id').all();
  for (const p of panels) {
    console.log(`#${p.id} ${p.name} [${p.active ? 'live' : 'offline'}]`);
    for (const pl of db.prepare('SELECT * FROM plans WHERE panel_id = ? ORDER BY sort_order').all(p.id)) {
      const n = db.prepare("SELECT COUNT(*) c FROM stock WHERE plan_id = ? AND status = 'AVAILABLE'").get(pl.id).c;
      console.log(`   #${pl.id} ${pl.label} — ${pl.price} credits — ${n} in stock`);
    }
  }
} else if (cmd === 'add-panel') {
  const name = args[0];
  if (!name) { usage(); process.exit(1); }
  const max = db.prepare('SELECT COALESCE(MAX(sort_order),0) m FROM panels').get().m;
  const info = db.prepare('INSERT INTO panels (name, tagline, sort_order) VALUES (?, ?, ?)')
    .run(name, args[1] || '', max + 1);
  console.log(`panel #${info.lastInsertRowid} created`);
} else if (cmd === 'add-plan') {
  const [panelId, label, hours, price] = args;
  if (!panelId || !label || !hours || !price) { usage(); process.exit(1); }
  const max = db.prepare('SELECT COALESCE(MAX(sort_order),0) m FROM plans WHERE panel_id = ?').get(panelId).m;
  const info = db.prepare('INSERT INTO plans (panel_id, label, hours, price, sort_order) VALUES (?, ?, ?, ?, ?)')
    .run(Number(panelId), label, Number(hours), Number(price), max + 1);
  console.log(`plan #${info.lastInsertRowid} created`);
} else if (cmd === 'add-keys') {
  const [planId, file] = args;
  if (!planId || !file) { usage(); process.exit(1); }
  const plan = db.prepare('SELECT * FROM plans WHERE id = ?').get(planId);
  if (!plan) { console.error('plan not found'); process.exit(1); }
  const keys = require('fs').readFileSync(file, 'utf8').split(/[\r\n,;]+/).map(k => k.trim()).filter(Boolean);
  const insert = db.prepare("INSERT OR IGNORE INTO stock (panel_id, plan_id, key_value) VALUES (?, ?, ?)");
  let added = 0;
  db.transaction(() => { for (const k of keys) added += insert.run(plan.panel_id, plan.id, k).changes; })();
  console.log(`${added} added, ${keys.length - added} skipped`);
} else if (cmd === 'stats') {
  console.log(db.prepare("SELECT status, COUNT(*) c FROM stock GROUP BY status").all());
} else {
  usage();
}

db.close();
