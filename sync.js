'use strict';
const fs = require('fs');
const path = require('path');

const API = 'https://api.github.com';
const CONFIG_FILE = path.join(__dirname, 'gh.config.json');
const DEBOUNCE_MS = 15000;
const UA = 'pro-reseller-dashboard';

const DEFAULTS = {
  enabled: false,
  owner: 'mranshurx',
  repo: 'pro-reseller-dashboard',
  branch: 'data',
  path: 'data/data.sqlite',
  token: ''
};

const dbFile = () => process.env.DB_FILE || path.join(__dirname, 'data', 'data.sqlite');

let cfg = { ...DEFAULTS };
let db = null;
let timer = null;
let pushing = false;
let dirty = false;
let lastPushAt = null;
let lastPullAt = null;
let lastCommit = '';
let lastError = '';

async function gh(method, route, body) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': UA
  };
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
  if (body) headers['Content-Type'] = 'application/json';

  const res = await fetch(API + route, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });

  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }

  if (!res.ok) {
    const err = new Error(`${res.status} ${data.message || 'GitHub error'}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function loadFileConfig() {
  cfg = { ...DEFAULTS };
  try {
    Object.assign(cfg, JSON.parse(await fs.promises.readFile(CONFIG_FILE, 'utf8')));
  } catch { /* no local config */ }

  if (process.env.GH_OWNER) cfg.owner = process.env.GH_OWNER;
  if (process.env.GH_REPO) cfg.repo = process.env.GH_REPO;
  if (process.env.GH_BRANCH) cfg.branch = process.env.GH_BRANCH;
  if (process.env.GH_PATH) cfg.path = process.env.GH_PATH;
  if (process.env.GH_TOKEN) cfg.token = process.env.GH_TOKEN;
}

async function saveFileConfig() {
  try {
    await fs.promises.writeFile(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  } catch { /* read-only fs */ }
}

const isSqlite = buf => buf.length > 512 && buf.subarray(0, 16).toString('latin1') === 'SQLite format 3\u0000';

async function downloadRemote() {
  const rawUrl = `https://raw.githubusercontent.com/${cfg.owner}/${cfg.repo}/${cfg.branch}/${cfg.path}?t=${Date.now()}`;
  try {
    const res = await fetch(rawUrl, { headers: { 'User-Agent': UA } });
    if (res.ok) return Buffer.from(await res.arrayBuffer());
  } catch { /* fall through */ }

  if (!cfg.token) return null;
  try {
    const res = await fetch(`${API}/repos/${cfg.owner}/${cfg.repo}/contents/${cfg.path}?ref=${cfg.branch}`, {
      headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'application/vnd.github.raw', 'User-Agent': UA }
    });
    if (res.ok) return Buffer.from(await res.arrayBuffer());
  } catch { /* ignore */ }

  return null;
}

async function writeLocal(buf) {
  const target = dbFile();
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  if (fs.existsSync(target)) await fs.promises.copyFile(target, target + '.prev');
  await fs.promises.writeFile(target, buf);
  for (const ext of ['-wal', '-shm']) {
    try { await fs.promises.unlink(target + ext); } catch { /* not present */ }
  }
}

/* ---------- boot restore (runs before the DB is opened) ---------- */

async function restoreOnBoot() {
  await loadFileConfig();

  if (process.env.GH_SYNC === 'off') return { restored: false, reason: 'disabled by GH_SYNC' };
  if (!cfg.owner || !cfg.repo) return { restored: false, reason: 'no repo configured' };

  const buf = await downloadRemote();
  if (!buf) return { restored: false, reason: 'no remote copy' };
  if (!isSqlite(buf)) return { restored: false, reason: 'remote file is not sqlite' };

  await writeLocal(buf);
  lastPullAt = Date.now();
  console.log(`[sync] restored database from ${cfg.owner}/${cfg.repo}@${cfg.branch} (${buf.length} bytes)`);
  return { restored: true, bytes: buf.length };
}

/* ---------- live config ---------- */

async function init(dbRef) {
  db = dbRef;

  cfg.owner = db.getSetting('gh_owner', cfg.owner);
  cfg.repo = db.getSetting('gh_repo', cfg.repo);
  cfg.branch = db.getSetting('gh_branch', cfg.branch);
  cfg.path = db.getSetting('gh_path', cfg.path);
  cfg.enabled = db.getSetting('gh_enabled', '0') === '1';
  cfg.token = db.getSetting('gh_token', cfg.token);

  if (process.env.GH_TOKEN) cfg.token = process.env.GH_TOKEN;
  if (process.env.GH_SYNC === 'off') cfg.enabled = false;

  await saveFileConfig();
  lastError = cfg.enabled && !cfg.token ? 'Token missing' : '';
}

async function saveConfig(input) {
  const clean = {
    enabled: !!input.enabled,
    owner: String(input.owner || '').trim(),
    repo: String(input.repo || '').trim(),
    branch: String(input.branch || 'data').trim(),
    path: String(input.path || 'data/data.sqlite').trim(),
    token: input.token === null ? '' : (input.token ? String(input.token).trim() : cfg.token)
  };

  if (!/^[\w.-]+$/.test(clean.owner)) throw new Error('Invalid owner');
  if (!/^[\w.-]+$/.test(clean.repo)) throw new Error('Invalid repo');
  if (!/^[\w./-]+$/.test(clean.branch)) throw new Error('Invalid branch');
  if (!/^[\w./-]+$/.test(clean.path)) throw new Error('Invalid path');
  if (clean.enabled && !clean.token && !process.env.GH_TOKEN) throw new Error('A token is required to enable sync');

  Object.assign(cfg, clean);

  db.setSetting('gh_enabled', cfg.enabled ? '1' : '0');
  db.setSetting('gh_owner', cfg.owner);
  db.setSetting('gh_repo', cfg.repo);
  db.setSetting('gh_branch', cfg.branch);
  db.setSetting('gh_path', cfg.path);
  if (input.token !== null) db.setSetting('gh_token', cfg.token);

  await saveFileConfig();
  lastError = '';
  return publicConfig();
}

function publicConfig() {
  return {
    enabled: cfg.enabled,
    owner: cfg.owner,
    repo: cfg.repo,
    branch: cfg.branch,
    path: cfg.path,
    hasToken: !!cfg.token,
    tokenTail: cfg.token ? cfg.token.slice(-4) : '',
    tokenFromEnv: !!process.env.GH_TOKEN
  };
}

/* ---------- push ---------- */

function touch() {
  if (!cfg.enabled) return;
  dirty = true;
  if (timer) return;
  timer = setTimeout(() => { timer = null; flush(); }, DEBOUNCE_MS);
  if (timer.unref) timer.unref();
}

async function flush() {
  if (pushing || !dirty) return;
  await push();
}

async function push() {
  if (!cfg.enabled) return { ok: false, error: 'Sync disabled' };
  if (!cfg.token) { lastError = 'Token missing'; return { ok: false, error: lastError }; }
  if (pushing) return { ok: false, error: 'Push already running' };

  pushing = true;
  dirty = false;

  try {
    const file = dbFile();
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
    if (!fs.existsSync(file)) throw new Error('Database file missing');

    const content = (await fs.promises.readFile(file)).toString('base64');
    const base = `/repos/${cfg.owner}/${cfg.repo}/git`;
    const message = `data: sync ${new Date().toISOString()}`;

    const blob = await gh('POST', `${base}/blobs`, { content, encoding: 'base64' });

    let headSha = null;
    try {
      const ref = await gh('GET', `${base}/ref/heads/${cfg.branch}`);
      headSha = ref.object.sha;
    } catch (err) {
      if (err.status !== 404) throw err;
    }

    let commitSha;

    if (headSha) {
      const head = await gh('GET', `${base}/commits/${headSha}`);
      const tree = await gh('POST', `${base}/trees`, {
        base_tree: head.tree.sha,
        tree: [{ path: cfg.path, mode: '100644', type: 'blob', sha: blob.sha }]
      });
      const commit = await gh('POST', `${base}/commits`, { message, tree: tree.sha, parents: [headSha] });
      commitSha = commit.sha;
      await gh('PATCH', `${base}/refs/heads/${cfg.branch}`, { sha: commitSha, force: false });
    } else {
      const tree = await gh('POST', `${base}/trees`, {
        tree: [{ path: cfg.path, mode: '100644', type: 'blob', sha: blob.sha }]
      });
      const commit = await gh('POST', `${base}/commits`, { message, tree: tree.sha });
      commitSha = commit.sha;
      await gh('POST', `${base}/refs`, { ref: `refs/heads/${cfg.branch}`, sha: commitSha });
    }

    lastCommit = commitSha;
    lastPushAt = Date.now();
    lastError = '';
    return { ok: true, commit: commitSha };
  } catch (err) {
    lastError = err.message;
    dirty = true;
    return { ok: false, error: err.message };
  } finally {
    pushing = false;
  }
}

async function test() {
  try {
    const repo = await gh('GET', `/repos/${cfg.owner}/${cfg.repo}`);
    return { ok: true, private: repo.private, defaultBranch: repo.default_branch };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function status() {
  return {
    enabled: cfg.enabled,
    pending: dirty,
    pushing,
    lastPushAt,
    lastPullAt,
    lastCommit,
    lastError
  };
}

module.exports = { restoreOnBoot, init, saveConfig, publicConfig, touch, flush, push, test, status };
