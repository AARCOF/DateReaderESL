/**
 * Almacenamiento global compartido para Vercel.
 * Soporta automáticamente:
 *   1. Vercel Blob nativo (`BLOB_READ_WRITE_TOKEN` — opción "Blob" directa en Create Database de Vercel, tanto Private como Public).
 *   2. Upstash Redis / Vercel KV vía HTTP REST (`KV_REST_API_URL` / `UPSTASH_REDIS_REST_URL`).
 *   3. Redis estándar TCP/TLS (`REDIS_URL`).
 *
 * Solo almacena el directorio de médicos (jamás archivos TXT ni datos de pacientes).
 */
const net = require('net');
const tls = require('tls');

const REDIS_HASH_KEY = 'essalud_medicos_hash_v1';
const BLOB_DOCTORS_PATH = 'directorio/medicos.json';

function detectStoreConfig(req) {
  // 1. Vercel Blob nativo (BLOB_READ_WRITE_TOKEN o BLOB_STORE_ID con OIDC vía x-vercel-oidc-token)
  let blobToken = process.env.BLOB_READ_WRITE_TOKEN || '';
  let blobStoreId = process.env.BLOB_STORE_ID || '';
  const reqOidcToken = (req && req.headers && req.headers['x-vercel-oidc-token'])
    ? String(req.headers['x-vercel-oidc-token']).trim()
    : '';

  if (!blobToken || !blobStoreId) {
    for (const key of Object.keys(process.env)) {
      if (!blobToken && key.endsWith('READ_WRITE_TOKEN') && process.env[key]) {
        blobToken = process.env[key];
      }
      if (!blobStoreId && key.endsWith('STORE_ID') && process.env[key]) {
        blobStoreId = process.env[key];
      }
    }
  }

  if ((blobToken && String(blobToken).trim()) || (blobStoreId && String(blobStoreId).trim())) {
    return {
      configured: true,
      kind: 'blob',
      token: blobToken ? String(blobToken).trim() : undefined,
      storeId: blobStoreId ? String(blobStoreId).trim() : undefined,
      oidcToken: reqOidcToken || undefined
    };
  }

  // 2. Upstash Redis / Vercel KV vía HTTP REST
  let restUrl = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
  let restToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';

  if (!restUrl || !restToken) {
    for (const key of Object.keys(process.env)) {
      if (key.endsWith('_REST_API_URL') || key.endsWith('_REDIS_REST_URL')) {
        const prefix = key.replace(/_(?:KV_)?REST_API_URL$|_REDIS_REST_URL$/, '');
        const candidateUrl = process.env[key];
        const candidateTok =
          process.env[`${prefix}_KV_REST_API_TOKEN`] ||
          process.env[`${prefix}_REST_API_TOKEN`] ||
          process.env[`${prefix}_REDIS_REST_TOKEN`];
        if (candidateUrl && candidateTok) {
          restUrl = candidateUrl;
          restToken = candidateTok;
          break;
        }
      }
    }
  }

  if (restUrl && restToken) {
    return {
      configured: true,
      kind: 'rest',
      url: String(restUrl).trim().replace(/\/+$/, ''),
      token: String(restToken).trim()
    };
  }

  // 3. Redis estándar TCP/TLS (REDIS_URL = redis:// o rediss://)
  let tcpUrl = process.env.REDIS_URL || '';
  if (!tcpUrl) {
    for (const key of Object.keys(process.env)) {
      if (key.endsWith('_REDIS_URL') && /^rediss?:\/\//i.test(process.env[key] || '')) {
        tcpUrl = process.env[key];
        break;
      }
    }
  }

  if (tcpUrl && /^rediss?:\/\//i.test(tcpUrl.trim())) {
    return {
      configured: true,
      kind: 'tcp',
      redisUrl: tcpUrl.trim()
    };
  }

  return { configured: false, kind: 'none' };
}

function normalizeStr(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function mergeSedeStrings(existingSede, incomingSede) {
  const parts = [];
  const seen = new Set();
  for (const raw of [existingSede, incomingSede]) {
    const items = String(raw || '').split('/').map(s => s.trim().toUpperCase()).filter(Boolean);
    for (const it of items) {
      const norm = normalizeStr(it);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        parts.push(it);
      }
    }
  }
  return parts.join(' / ');
}

function sanitizeDoctorEntry(d) {
  if (!d || typeof d !== 'object') return null;
  const nombreCompleto = String(d.nombreCompleto || '').replace(/\s+/g, ' ').trim().toUpperCase();
  if (!nombreCompleto) return null;
  return {
    id: String(d.id || ('doc_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7))),
    nombreCompleto,
    patronTxt: String(d.patronTxt || '').replace(/\s+/g, ' ').trim().toUpperCase(),
    dniMedico: String(d.dniMedico || '').replace(/\D/g, '').trim(),
    servicio: String(d.servicio || '').replace(/\s+/g, ' ').trim().toUpperCase(),
    sede: mergeSedeStrings('', d.sede || ''),
    manualOverride: Boolean(d.manualOverride),
    updatedAt: Number(d.updatedAt) || Date.now()
  };
}

// ============================================================================
// MOTOR VERCEL BLOB NATIVO (soporta Private y Public Blob Stores sin caché CDN)
// ============================================================================
let cachedBlobAccessMode = null; // 'private' | 'public'

async function streamToString(readableStream) {
  const reader = readableStream.getReader();
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readDoctorsFromBlob(cfg) {
  const { get } = require('@vercel/blob');
  const modes = cachedBlobAccessMode
    ? [cachedBlobAccessMode, cachedBlobAccessMode === 'private' ? 'public' : 'private']
    : ['private', 'public'];

  for (const mode of modes) {
    try {
      const opts = {
        access: mode,
        useCache: false
      };
      if (cfg.token) opts.token = cfg.token;
      if (cfg.storeId) opts.storeId = cfg.storeId;
      if (cfg.oidcToken) opts.oidcToken = cfg.oidcToken;

      const res = await get(BLOB_DOCTORS_PATH, opts);
      cachedBlobAccessMode = mode;
      if (!res || !res.stream) return [];
      const rawText = await streamToString(res.stream);
      const parsed = JSON.parse(rawText);
      if (!Array.isArray(parsed)) return [];
      return parsed.map(sanitizeDoctorEntry).filter(Boolean);
    } catch (err) {
      const msg = String((err && err.message) || '');
      if (/not\s*found|404/i.test(msg) || (err && err.name === 'BlobNotFoundError')) {
        return [];
      }
    }
  }
  return [];
}

async function writeDoctorsToBlob(cfg, doctorsArray) {
  const { put } = require('@vercel/blob');
  const cleanList = doctorsArray.map(sanitizeDoctorEntry).filter(Boolean);
  const body = JSON.stringify(cleanList, null, 2);

  const modes = cachedBlobAccessMode
    ? [cachedBlobAccessMode, cachedBlobAccessMode === 'private' ? 'public' : 'private']
    : ['private', 'public'];

  let lastErr = null;
  for (const mode of modes) {
    try {
      const opts = {
        access: mode,
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: 'application/json',
        cacheControlMaxAge: 0
      };
      if (cfg.token) opts.token = cfg.token;
      if (cfg.storeId) opts.storeId = cfg.storeId;
      if (cfg.oidcToken) opts.oidcToken = cfg.oidcToken;

      await put(BLOB_DOCTORS_PATH, body, opts);
      cachedBlobAccessMode = mode;
      return cleanList;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('No se pudo escribir en Vercel Blob.');
}

// ============================================================================
// MOTOR REDIS (Upstash REST + Redis TCP estándar)
// ============================================================================
function encodeRespCommand(args) {
  let out = `*${args.length}\r\n`;
  for (const arg of args) {
    const str = String(arg);
    const byteLen = Buffer.byteLength(str, 'utf8');
    out += `$${byteLen}\r\n${str}\r\n`;
  }
  return Buffer.from(out, 'utf8');
}

function parseRespReply(buffer, offset = 0) {
  if (offset >= buffer.length) return null;
  const prefix = String.fromCharCode(buffer[offset]);
  const lineEnd = buffer.indexOf('\r\n', offset);
  if (lineEnd === -1) return null;
  const header = buffer.slice(offset + 1, lineEnd).toString('utf8');

  if (prefix === '+') return { value: header, nextOffset: lineEnd + 2 };
  if (prefix === '-') throw new Error(`Redis error: ${header}`);
  if (prefix === ':') return { value: Number(header), nextOffset: lineEnd + 2 };
  if (prefix === '$') {
    const len = Number(header);
    if (len === -1) return { value: null, nextOffset: lineEnd + 2 };
    const start = lineEnd + 2;
    const end = start + len;
    if (buffer.length < end + 2) return null;
    return { value: buffer.slice(start, end).toString('utf8'), nextOffset: end + 2 };
  }
  if (prefix === '*') {
    const count = Number(header);
    if (count === -1) return { value: null, nextOffset: lineEnd + 2 };
    const arr = [];
    let cur = lineEnd + 2;
    for (let i = 0; i < count; i++) {
      const item = parseRespReply(buffer, cur);
      if (!item) return null;
      arr.push(item.value);
      cur = item.nextOffset;
    }
    return { value: arr, nextOffset: cur };
  }
  throw new Error(`Protocolo Redis inesperado: ${prefix}`);
}

function executeTcpRedisCommands(redisUrlStr, commandsList) {
  return new Promise((resolve, reject) => {
    const u = new URL(redisUrlStr);
    const isTls = u.protocol === 'rediss:';
    const port = Number(u.port) || 6379;
    const host = u.hostname;
    const password = u.password ? decodeURIComponent(u.password) : '';
    const username = u.username ? decodeURIComponent(u.username) : '';

    const fullQueue = [];
    if (password) {
      if (username && username !== 'default') fullQueue.push(['AUTH', username, password]);
      else fullQueue.push(['AUTH', password]);
    }
    const authOffset = fullQueue.length;
    for (const cmd of commandsList) fullQueue.push(cmd);

    const socket = isTls
      ? tls.connect({ host, port, servername: host })
      : net.createConnection({ host, port });

    socket.setTimeout(6000);
    let recvBuf = Buffer.alloc(0);
    const replies = [];

    socket.on('connect', () => {
      if (!isTls) for (const cmd of fullQueue) socket.write(encodeRespCommand(cmd));
    });
    socket.on('secureConnect', () => {
      for (const cmd of fullQueue) socket.write(encodeRespCommand(cmd));
    });
    socket.on('data', chunk => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      try {
        while (replies.length < fullQueue.length) {
          const parsed = parseRespReply(recvBuf, 0);
          if (!parsed) break;
          replies.push(parsed.value);
          recvBuf = recvBuf.slice(parsed.nextOffset);
        }
        if (replies.length >= fullQueue.length) {
          socket.end();
          resolve(replies.slice(authOffset));
        }
      } catch (err) {
        socket.destroy();
        reject(err);
      }
    });
    socket.on('timeout', () => {
      socket.destroy();
      reject(new Error('Tiempo de espera agotado conectando a Redis.'));
    });
    socket.on('error', reject);
  });
}

async function runRedisCommand(cfg, cmdArray) {
  if (cfg.kind === 'rest') {
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(cmdArray)
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Error en Redis REST (HTTP ${res.status}): ${txt}`);
    }
    const data = await res.json();
    return data ? data.result : null;
  }

  const [reply] = await executeTcpRedisCommands(cfg.redisUrl, [cmdArray]);
  return reply;
}

// ============================================================================
// OPERACIONES PÚBLICAS UNIFICADAS (BLOB O REDIS)
// ============================================================================
async function readSharedDoctors(req) {
  const cfg = detectStoreConfig(req);
  if (!cfg.configured) return [];

  if (cfg.kind === 'blob') {
    const docs = await readDoctorsFromBlob(cfg);
    docs.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return docs;
  }

  const rawHash = await runRedisCommand(cfg, ['HGETALL', REDIS_HASH_KEY]);
  if (!rawHash) return [];

  const doctors = [];
  if (Array.isArray(rawHash)) {
    for (let i = 0; i + 1 < rawHash.length; i += 2) {
      try {
        const clean = sanitizeDoctorEntry(JSON.parse(rawHash[i + 1]));
        if (clean) doctors.push(clean);
      } catch (_) {}
    }
  } else if (typeof rawHash === 'object') {
    for (const val of Object.values(rawHash)) {
      try {
        const clean = sanitizeDoctorEntry(typeof val === 'string' ? JSON.parse(val) : val);
        if (clean) doctors.push(clean);
      } catch (_) {}
    }
  }
  doctors.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return doctors;
}

function mergeSingleIntoArray(existingList, incoming) {
  const list = [...existingList];

  // 1. Si coincide por ID explícito (edición directa en la interfaz), permitir actualizar cualquier campo incluido servicio
  let idx = list.findIndex(d => d.id === incoming.id);

  // 2. Si es inserción/autocompletado sin ID existente, respetar diferencias de servicio para médicos con igual apellido
  if (idx === -1) {
    idx = list.findIndex(d => {
      const sameDni = Boolean(incoming.dniMedico && d.dniMedico && d.dniMedico === incoming.dniMedico);
      const sameFull = normalizeStr(d.nombreCompleto) === normalizeStr(incoming.nombreCompleto);
      const samePat = Boolean(incoming.patronTxt && d.patronTxt && normalizeStr(d.patronTxt) === normalizeStr(incoming.patronTxt));
      const servicesDiffer = Boolean(
        incoming.servicio && d.servicio && normalizeStr(incoming.servicio) !== normalizeStr(d.servicio)
      );

      // Si pertenecen a servicios distintos, solo fusionar si es exactamente la misma persona (mismo DNI y mismo nombre completo)
      if (servicesDiffer) {
        return sameDni && sameFull;
      }
      return samePat || sameFull || sameDni;
    });
  }

  const isExplicitEdit = idx !== -1 && list[idx].id === incoming.id;

  const finalDoc = idx !== -1
    ? {
        id: list[idx].id,
        nombreCompleto: incoming.nombreCompleto,
        patronTxt: isExplicitEdit ? incoming.patronTxt : (incoming.patronTxt || list[idx].patronTxt),
        dniMedico: isExplicitEdit ? incoming.dniMedico : (incoming.dniMedico || list[idx].dniMedico),
        servicio: isExplicitEdit
          ? incoming.servicio
          : (incoming.servicio || list[idx].servicio || ''),
        sede: mergeSedeStrings(list[idx].sede, incoming.sede),
        manualOverride: Boolean(incoming.manualOverride || list[idx].manualOverride),
        updatedAt: Date.now()
      }
    : { ...incoming, updatedAt: Date.now() };

  if (idx !== -1) list[idx] = finalDoc;
  else list.unshift(finalDoc);

  return { list, finalDoc };
}

async function upsertSharedDoctor(rawDoc, req) {
  const cfg = detectStoreConfig(req);
  const incoming = sanitizeDoctorEntry(rawDoc);
  if (!incoming) return readSharedDoctors(req);

  const existingList = await readSharedDoctors(req);
  const { list, finalDoc } = mergeSingleIntoArray(existingList, incoming);

  if (cfg.kind === 'blob') {
    const saved = await writeDoctorsToBlob(cfg, list);
    saved.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return saved;
  }

  await runRedisCommand(cfg, ['HSET', REDIS_HASH_KEY, finalDoc.id, JSON.stringify(finalDoc)]);
  return readSharedDoctors(req);
}

async function upsertManySharedDoctors(docsArray, req) {
  const cfg = detectStoreConfig(req);
  if (!Array.isArray(docsArray) || docsArray.length === 0) {
    return readSharedDoctors(req);
  }

  let currentList = await readSharedDoctors(req);
  const hsetArgs = ['HSET', REDIS_HASH_KEY];

  for (const raw of docsArray) {
    const incoming = sanitizeDoctorEntry(raw);
    if (!incoming) continue;
    const res = mergeSingleIntoArray(currentList, incoming);
    currentList = res.list;
    hsetArgs.push(res.finalDoc.id, JSON.stringify(res.finalDoc));
  }

  if (cfg.kind === 'blob') {
    const saved = await writeDoctorsToBlob(cfg, currentList);
    saved.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return saved;
  }

  if (hsetArgs.length > 2) {
    await runRedisCommand(cfg, hsetArgs);
  }
  return readSharedDoctors(req);
}

async function deleteSharedDoctor(id, req) {
  const cfg = detectStoreConfig(req);
  if (!id) return readSharedDoctors(req);

  if (cfg.kind === 'blob') {
    const existingList = await readSharedDoctors(req);
    const filtered = existingList.filter(d => d.id !== String(id));
    return writeDoctorsToBlob(cfg, filtered);
  }

  await runRedisCommand(cfg, ['HDEL', REDIS_HASH_KEY, String(id)]);
  return readSharedDoctors(req);
}

module.exports = {
  getRedisConfig: detectStoreConfig,
  sanitizeDoctorEntry,
  readSharedDoctors,
  upsertSharedDoctor,
  upsertManySharedDoctors,
  deleteSharedDoctor
};
