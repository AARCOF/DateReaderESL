/**
 * Almacenamiento compartido atómico en la nube para Vercel (cero dependencias npm).
 * Compatible automáticamente con CUALQUIERA de las bases Redis gratuitas de Vercel Storage:
 *   1. Upstash Redis / Vercel KV vía HTTP REST (KV_REST_API_URL, UPSTASH_REDIS_REST_URL o con prefijo personalizado).
 *   2. Redis estándar TCP/TLS (REDIS_URL = redis://... o rediss://...).
 *
 * Usa un Hash atómico de Redis (HSET / HDEL / HGETALL) para que múltiples usuarios o consultas
 * simultáneas jamás se sobrescriban entre sí.
 * Solo almacena el directorio de médicos (nunca archivos TXT ni datos de pacientes).
 */
const net = require('net');
const tls = require('tls');

const REDIS_HASH_KEY = 'essalud_medicos_hash_v1';

function detectStoreConfig() {
  // 1. Buscar variables HTTP REST (Upstash / Vercel KV, incluso con prefijos personalizados en Vercel)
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

  // 2. Buscar variable TCP/TLS estándar REDIS_URL (redis:// o rediss://)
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

function sanitizeDoctorEntry(d) {
  if (!d || typeof d !== 'object') return null;
  const nombreCompleto = String(d.nombreCompleto || '').replace(/\s+/g, ' ').trim().toUpperCase();
  if (!nombreCompleto) return null;
  return {
    id: String(d.id || ('doc_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7))),
    nombreCompleto,
    patronTxt: String(d.patronTxt || '').replace(/\s+/g, ' ').trim().toUpperCase(),
    dniMedico: String(d.dniMedico || '').replace(/\D/g, '').trim(),
    manualOverride: Boolean(d.manualOverride),
    updatedAt: Number(d.updatedAt) || Date.now()
  };
}

// Cliente RESP mínimo para REDIS_URL (redis:// y rediss://) usando net/tls nativos de Node.js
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

  if (prefix === '+') {
    return { value: header, nextOffset: lineEnd + 2 };
  }
  if (prefix === '-') {
    throw new Error(`Redis error: ${header}`);
  }
  if (prefix === ':') {
    return { value: Number(header), nextOffset: lineEnd + 2 };
  }
  if (prefix === '$') {
    const len = Number(header);
    if (len === -1) return { value: null, nextOffset: lineEnd + 2 };
    const start = lineEnd + 2;
    const end = start + len;
    if (buffer.length < end + 2) return null;
    const val = buffer.slice(start, end).toString('utf8');
    return { value: val, nextOffset: end + 2 };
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
      if (username && username !== 'default') {
        fullQueue.push(['AUTH', username, password]);
      } else {
        fullQueue.push(['AUTH', password]);
      }
    }
    const authOffset = fullQueue.length;
    for (const cmd of commandsList) {
      fullQueue.push(cmd);
    }

    const socket = isTls
      ? tls.connect({ host, port, servername: host })
      : net.createConnection({ host, port });

    socket.setTimeout(6000);
    let recvBuf = Buffer.alloc(0);
    const replies = [];

    socket.on('connect', () => {
      if (!isTls) {
        for (const cmd of fullQueue) socket.write(encodeRespCommand(cmd));
      }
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
    socket.on('error', err => {
      reject(err);
    });
  });
}

async function runRedisCommand(cmdArray) {
  const cfg = detectStoreConfig();
  if (!cfg.configured) {
    throw new Error('Base de datos compartida en Vercel Storage no configurada.');
  }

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

async function readSharedDoctors() {
  const cfg = detectStoreConfig();
  if (!cfg.configured) return [];

  const rawHash = await runRedisCommand(['HGETALL', REDIS_HASH_KEY]);
  if (!rawHash) return [];

  const doctors = [];

  if (Array.isArray(rawHash)) {
    // Formato RESP estándar: [field1, val1, field2, val2, ...]
    for (let i = 0; i + 1 < rawHash.length; i += 2) {
      try {
        const parsed = JSON.parse(rawHash[i + 1]);
        const clean = sanitizeDoctorEntry(parsed);
        if (clean) doctors.push(clean);
      } catch (_) {}
    }
  } else if (typeof rawHash === 'object') {
    for (const val of Object.values(rawHash)) {
      try {
        const parsed = typeof val === 'string' ? JSON.parse(val) : val;
        const clean = sanitizeDoctorEntry(parsed);
        if (clean) doctors.push(clean);
      } catch (_) {}
    }
  }

  doctors.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return doctors;
}

async function upsertSharedDoctor(rawDoc) {
  const incoming = sanitizeDoctorEntry(rawDoc);
  if (!incoming) return readSharedDoctors();

  const existingList = await readSharedDoctors();
  const match = existingList.find(d =>
    d.id === incoming.id ||
    (incoming.patronTxt && d.patronTxt && normalizeStr(d.patronTxt) === normalizeStr(incoming.patronTxt)) ||
    normalizeStr(d.nombreCompleto) === normalizeStr(incoming.nombreCompleto) ||
    (incoming.dniMedico && d.dniMedico === incoming.dniMedico)
  );

  const finalDoc = match
    ? {
        id: match.id,
        nombreCompleto: incoming.nombreCompleto,
        patronTxt: incoming.patronTxt || match.patronTxt,
        dniMedico: incoming.dniMedico || match.dniMedico,
        manualOverride: Boolean(incoming.manualOverride || match.manualOverride),
        updatedAt: Date.now()
      }
    : { ...incoming, updatedAt: Date.now() };

  await runRedisCommand(['HSET', REDIS_HASH_KEY, finalDoc.id, JSON.stringify(finalDoc)]);
  return readSharedDoctors();
}

async function upsertManySharedDoctors(docsArray) {
  if (!Array.isArray(docsArray) || docsArray.length === 0) {
    return readSharedDoctors();
  }
  const existingList = await readSharedDoctors();
  const hsetArgs = ['HSET', REDIS_HASH_KEY];

  for (const raw of docsArray) {
    const incoming = sanitizeDoctorEntry(raw);
    if (!incoming) continue;
    const match = existingList.find(d =>
      d.id === incoming.id ||
      (incoming.patronTxt && d.patronTxt && normalizeStr(d.patronTxt) === normalizeStr(incoming.patronTxt)) ||
      normalizeStr(d.nombreCompleto) === normalizeStr(incoming.nombreCompleto) ||
      (incoming.dniMedico && d.dniMedico === incoming.dniMedico)
    );
    const finalDoc = match
      ? {
          id: match.id,
          nombreCompleto: incoming.nombreCompleto,
          patronTxt: incoming.patronTxt || match.patronTxt,
          dniMedico: incoming.dniMedico || match.dniMedico,
          manualOverride: Boolean(incoming.manualOverride || match.manualOverride),
          updatedAt: Date.now()
        }
      : { ...incoming, updatedAt: Date.now() };
    hsetArgs.push(finalDoc.id, JSON.stringify(finalDoc));
  }

  if (hsetArgs.length > 2) {
    await runRedisCommand(hsetArgs);
  }
  return readSharedDoctors();
}

async function deleteSharedDoctor(id) {
  if (id) {
    await runRedisCommand(['HDEL', REDIS_HASH_KEY, String(id)]);
  }
  return readSharedDoctors();
}

module.exports = {
  getRedisConfig: detectStoreConfig,
  sanitizeDoctorEntry,
  readSharedDoctors,
  upsertSharedDoctor,
  upsertManySharedDoctors,
  deleteSharedDoctor
};
