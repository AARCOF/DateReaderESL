/**
 * Almacenamiento compartido en la nube (Upstash Redis / Vercel KV vía HTTP REST, cero dependencias npm).
 * Guarda ÚNICAMENTE el directorio de médicos (nombreCompleto, patronTxt, dniMedico, manualOverride).
 * NUNCA almacena archivos TXT ni datos de pacientes.
 */
const REDIS_DOCTORS_KEY = 'essalud_directorio_medicos_v1';

function getRedisConfig() {
  const url = String(
    process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || ''
  ).trim().replace(/\/+$/, '');

  const token = String(
    process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || ''
  ).trim();

  return {
    configured: Boolean(url && token),
    url,
    token
  };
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
    manualOverride: Boolean(d.manualOverride)
  };
}

function sanitizeDoctorsArray(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    const clean = sanitizeDoctorEntry(item);
    if (clean) out.push(clean);
  }
  return out;
}

async function redisCommand(cmdArray) {
  const cfg = getRedisConfig();
  if (!cfg.configured) {
    throw new Error('Base de datos compartida (Upstash Redis / Vercel KV) no configurada.');
  }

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

  return res.json();
}

async function readSharedDoctors() {
  const cfg = getRedisConfig();
  if (!cfg.configured) return [];

  const data = await redisCommand(['GET', REDIS_DOCTORS_KEY]);
  if (!data || !data.result) return [];

  try {
    const parsed = typeof data.result === 'string' ? JSON.parse(data.result) : data.result;
    return sanitizeDoctorsArray(parsed);
  } catch (_) {
    return [];
  }
}

async function writeSharedDoctors(doctorsList) {
  const cleanList = sanitizeDoctorsArray(doctorsList);
  await redisCommand(['SET', REDIS_DOCTORS_KEY, JSON.stringify(cleanList)]);
  return cleanList;
}

function mergeDoctorsIntoList(baseList, incomingList) {
  const result = sanitizeDoctorsArray(baseList);
  const incoming = sanitizeDoctorsArray(incomingList);

  for (const doc of incoming) {
    const idxById = result.findIndex(d => d.id === doc.id);
    if (idxById !== -1) {
      result[idxById] = { ...result[idxById], ...doc };
      continue;
    }

    const idxMatch = result.findIndex(d =>
      (doc.patronTxt && d.patronTxt && normalizeStr(d.patronTxt) === normalizeStr(doc.patronTxt)) ||
      normalizeStr(d.nombreCompleto) === normalizeStr(doc.nombreCompleto) ||
      (doc.dniMedico && d.dniMedico === doc.dniMedico)
    );

    if (idxMatch !== -1) {
      result[idxMatch] = {
        ...result[idxMatch],
        nombreCompleto: doc.nombreCompleto,
        patronTxt: doc.patronTxt || result[idxMatch].patronTxt,
        dniMedico: doc.dniMedico || result[idxMatch].dniMedico,
        manualOverride: Boolean(doc.manualOverride || result[idxMatch].manualOverride)
      };
    } else {
      result.unshift(doc);
    }
  }

  return result;
}

module.exports = {
  getRedisConfig,
  sanitizeDoctorEntry,
  sanitizeDoctorsArray,
  readSharedDoctors,
  writeSharedDoctors,
  mergeDoctorsIntoList
};
