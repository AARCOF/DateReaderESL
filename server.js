/**
 * Servidor local ligero (sin dependencias externas, usa solo módulos nativos de Node.js v20).
 * Funciones:
 * 1. Sirve la página web en http://localhost:3000 y abre el navegador automáticamente.
 * 2. Hace de puente (proxy) hacia APIs gratuitas de consulta DNI en Perú sin bloqueos CORS.
 * 3. Guarda automáticamente tus médicos en `medicos.json` y tu configuración en `config.json`.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const ROOT_DIR = __dirname;
const DOCTORS_FILE = path.join(ROOT_DIR, 'medicos.json');
const CONFIG_FILE = path.join(ROOT_DIR, 'config.json');
const DEFAULT_PORT = Number(process.env.PORT) || 3000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon'
};

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function writeJsonSafe(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function collectRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > 5 * 1024 * 1024) {
        reject(new Error('Payload demasiado grande'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const SURNAME_CONNECTORS = new Set([
  'DE', 'DEL', 'LA', 'LAS', 'LOS', 'SAN', 'SANTA', 'MC', 'MAC', 'VAN', 'VON', 'DA', 'DI'
]);

function formatDoctorShortName(fullStr) {
  const words = String(fullStr || '')
    .replace(/,/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase()
    .split(' ')
    .filter(Boolean);

  if (words.length <= 3) return words.join(' ');

  function takeSurnameGroup(startIdx) {
    const group = [];
    let i = startIdx;
    while (i < words.length && SURNAME_CONNECTORS.has(words[i])) {
      group.push(words[i]);
      i++;
    }
    if (i < words.length) {
      group.push(words[i]);
      i++;
    }
    return { text: group.join(' '), nextIdx: i };
  }

  const s1 = takeSurnameGroup(0);
  const s2 = takeSurnameGroup(s1.nextIdx);
  const firstGivenName = words[s2.nextIdx] || '';

  return [s1.text, s2.text, firstGivenName].filter(Boolean).join(' ');
}

function extractFullNameFromApiJson(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const src = (payload.data && typeof payload.data === 'object') ? payload.data : payload;

  const paterno = String(
    src.apellidoPaterno || src.apellido_paterno || src.first_last_name || src.apePaterno || ''
  ).replace(/\s+/g, ' ').trim().toUpperCase();
  const materno = String(
    src.apellidoMaterno || src.apellido_materno || src.second_last_name || src.apeMaterno || ''
  ).replace(/\s+/g, ' ').trim().toUpperCase();
  const nombresRaw = String(
    src.nombres || src.first_name || src.preNombres || ''
  ).replace(/\s+/g, ' ').trim().toUpperCase();

  // Tomar únicamente el primer nombre + los dos apellidos
  const primerNombre = nombresRaw ? nombresRaw.split(' ')[0] : '';

  if (paterno || materno || primerNombre) {
    return [paterno, materno, primerNombre].filter(Boolean).join(' ');
  }

  const full = String(src.nombre_completo || src.nombreCompleto || src.full_name || '').trim();
  if (full) {
    return formatDoctorShortName(full);
  }
  return null;
}

async function queryDniProvider({ dni, provider, token, customUrl }) {
  const cleanDni = String(dni || '').replace(/\D/g, '').trim();
  const cleanToken = String(token || '').replace(/^Bearer\s+/i, '').trim();

  if (!/^\d{8}$/.test(cleanDni)) {
    return { ok: false, status: 400, error: `El DNI "${dni}" no tiene 8 dígitos válidos.` };
  }
  if (!cleanToken && provider !== 'custom') {
    return { ok: false, status: 400, error: 'Falta configurar el Token de la API.' };
  }

  const headers = {
    Accept: 'application/json'
  };
  if (cleanToken) {
    headers.Authorization = `Bearer ${cleanToken}`;
  }

  let response;
  try {
    if (provider === 'apiperu') {
      headers['Content-Type'] = 'application/json';
      response = await fetch('https://api.apiperu.dev/dni', {
        method: 'POST',
        headers,
        body: JSON.stringify({ dni: cleanDni })
      });
    } else if (provider === 'factiliza') {
      response = await fetch(`https://api.factiliza.com/pe/v1/dni/info/${cleanDni}`, {
        method: 'GET',
        headers
      });
      if (response.status === 404) {
        response = await fetch(`https://api.factiliza.com/v1/dni/info/${cleanDni}`, {
          method: 'GET',
          headers
        });
      }
    } else if (provider === 'custom') {
      if (!customUrl || !customUrl.includes('{dni}')) {
        return { ok: false, status: 400, error: 'La URL personalizada debe incluir {dni}, ej: https://mi-api.com/dni/{dni}' };
      }
      const targetUrl = customUrl.replace(/\{dni\}/g, encodeURIComponent(cleanDni));
      response = await fetch(targetUrl, { method: 'GET', headers });
    } else {
      // Por defecto: Decolecta (antes apis.net.pe)
      const url = cleanToken.startsWith('apis-token-')
        ? `https://api.apis.net.pe/v2/reniec/dni?numero=${cleanDni}`
        : `https://api.decolecta.com/v1/reniec/dni?numero=${cleanDni}`;
      response = await fetch(url, { method: 'GET', headers });

      // Si un token antiguo fue usado en decolecta o viceversa, intentar el endpoint hermano en caso de 401/404
      if (response.status === 401 || response.status === 404) {
        const fallbackUrl = url.includes('decolecta.com')
          ? `https://api.apis.net.pe/v2/reniec/dni?numero=${cleanDni}`
          : `https://api.decolecta.com/v1/reniec/dni?numero=${cleanDni}`;
        const retryRes = await fetch(fallbackUrl, { method: 'GET', headers });
        if (retryRes.ok) {
          response = retryRes;
        }
      }
    }
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: `No se pudo conectar a internet o al proveedor de DNI (${err.message}).`
    };
  }

  let data = null;
  try {
    data = await response.json();
  } catch (_) {
    return {
      ok: false,
      status: response.status || 502,
      error: `El proveedor respondió con formato inesperado (HTTP ${response.status}).`
    };
  }

  if (!response.ok) {
    const apiMsg = (data && (data.message || data.error || data.response)) || `HTTP ${response.status}`;
    if (response.status === 401 || response.status === 403) {
      return { ok: false, status: response.status, error: `Token inválido o sin autorización (${apiMsg}). Verifica tu Token.` };
    }
    if (response.status === 429) {
      return { ok: false, status: 429, error: `Límite de consultas alcanzado (${apiMsg}).` };
    }
    return { ok: false, status: response.status, error: `No se pudo obtener el DNI ${cleanDni}: ${apiMsg}` };
  }

  if (data && data.success === false) {
    return { ok: false, status: 404, error: data.message || `DNI ${cleanDni} no encontrado.` };
  }

  const nombreCompleto = extractFullNameFromApiJson(data);
  if (!nombreCompleto) {
    return { ok: false, status: 404, error: `DNI ${cleanDni} sin datos de nombre en la respuesta.` };
  }

  return {
    ok: true,
    status: 200,
    dni: cleanDni,
    nombreCompleto
  };
}

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    // Endpoints locales API
    if (pathname === '/api/state' && req.method === 'GET') {
      const doctors = readJsonSafe(DOCTORS_FILE, []);
      const config = readJsonSafe(CONFIG_FILE, {
        provider: 'decolecta',
        token: '',
        customUrl: '',
        autoLookupOnUpload: true
      });
      return sendJson(res, 200, {
        ok: true,
        mode: 'local',
        sharedStore: true,
        hasServerToken: Boolean((process.env.DNI_API_TOKEN && process.env.DNI_API_TOKEN.trim()) || config.token),
        doctors,
        config
      });
    }

    if (pathname === '/api/doctors' && req.method === 'GET') {
      const doctors = readJsonSafe(DOCTORS_FILE, []);
      return sendJson(res, 200, { ok: true, sharedStore: true, doctors });
    }

    if (pathname === '/api/doctors' && req.method === 'POST') {
      const raw = await collectRequestBody(req);
      const parsed = JSON.parse(raw || '{}');
      const action = String(parsed.action || 'replace');
      const current = readJsonSafe(DOCTORS_FILE, []);

      function cleanDoc(d) {
        if (!d || typeof d !== 'object' || !d.nombreCompleto) return null;
        return {
          id: String(d.id || ('doc_' + Date.now().toString(36))),
          nombreCompleto: formatDoctorShortName(d.nombreCompleto),
          patronTxt: String(d.patronTxt || '').replace(/\s+/g, ' ').trim().toUpperCase(),
          dniMedico: String(d.dniMedico || '').replace(/\D/g, '').trim(),
          servicio: String(d.servicio || '').replace(/\s+/g, ' ').trim().toUpperCase(),
          sede: String(d.sede || '').replace(/\s+/g, ' ').trim().toUpperCase(),
          manualOverride: Boolean(d.manualOverride)
        };
      }

      let updated = Array.isArray(current) ? current.map(cleanDoc).filter(Boolean) : [];

      if (action === 'upsert' && parsed.doctor) {
        const doc = cleanDoc(parsed.doctor);
        if (doc) {
          let idx = updated.findIndex(x => x.id === doc.id);
          const isExplicit = idx !== -1;
          if (idx === -1) {
            idx = updated.findIndex(x => {
              const servicesDiffer = Boolean(doc.servicio && x.servicio && doc.servicio !== x.servicio);
              if (servicesDiffer) return Boolean(doc.dniMedico && x.dniMedico === doc.dniMedico && x.nombreCompleto === doc.nombreCompleto);
              return (doc.patronTxt && x.patronTxt === doc.patronTxt) || x.nombreCompleto === doc.nombreCompleto || (doc.dniMedico && x.dniMedico === doc.dniMedico);
            });
          }
          if (idx !== -1) {
            const prevSedes = [updated[idx].sede, doc.sede].filter(Boolean).join(' / ');
            const uniqSedes = Array.from(new Set(prevSedes.split('/').map(s => s.trim()).filter(Boolean))).join(' / ');
            updated[idx] = {
              ...updated[idx],
              ...doc,
              servicio: isExplicit ? doc.servicio : (doc.servicio || updated[idx].servicio || ''),
              sede: uniqSedes
            };
          } else {
            updated.unshift(doc);
          }
        }
      } else if ((action === 'sync' || action === 'batch') && Array.isArray(parsed.doctors)) {
        for (const item of parsed.doctors) {
          const doc = cleanDoc(item);
          if (!doc) continue;
          const exists = updated.some(x =>
            x.nombreCompleto === doc.nombreCompleto ||
            (doc.dniMedico && x.dniMedico === doc.dniMedico)
          );
          if (!exists) updated.push(doc);
        }
      } else if (action === 'delete' && parsed.id) {
        updated = updated.filter(x => x.id !== String(parsed.id));
      } else if (Array.isArray(parsed.doctors)) {
        updated = parsed.doctors.map(cleanDoc).filter(Boolean);
      } else {
        return sendJson(res, 400, { ok: false, error: 'Operación inválida en /api/doctors.' });
      }

      writeJsonSafe(DOCTORS_FILE, updated);
      return sendJson(res, 200, { ok: true, sharedStore: true, count: updated.length, doctors: updated });
    }

    if (pathname === '/api/config' && req.method === 'POST') {
      const raw = await collectRequestBody(req);
      const parsed = JSON.parse(raw || '{}');
      const config = {
        provider: String(parsed.provider || 'decolecta'),
        token: String(parsed.token || '').trim(),
        customUrl: String(parsed.customUrl || '').trim(),
        autoLookupOnUpload: parsed.autoLookupOnUpload !== false
      };
      writeJsonSafe(CONFIG_FILE, config);
      return sendJson(res, 200, { ok: true, config });
    }

    if (pathname === '/api/lookup-dni' && req.method === 'POST') {
      const raw = await collectRequestBody(req);
      const body = JSON.parse(raw || '{}');
      const savedConfig = readJsonSafe(CONFIG_FILE, {});
      const result = await queryDniProvider({
        dni: body.dni,
        provider: body.provider || savedConfig.provider || 'decolecta',
        token: body.token !== undefined ? body.token : savedConfig.token,
        customUrl: body.customUrl !== undefined ? body.customUrl : savedConfig.customUrl
      });
      return sendJson(res, result.ok ? 200 : (result.status || 400), result);
    }

    // Archivos estáticos de la carpeta del proyecto
    let relPath = pathname === '/' ? '/index.html' : pathname;
    relPath = decodeURIComponent(relPath);
    const safePath = path.normalize(path.join(ROOT_DIR, relPath));

    if (!safePath.startsWith(ROOT_DIR)) {
      res.writeHead(403);
      return res.end('Acceso denegado');
    }

    if (!fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Archivo no encontrado');
    }

    const ext = path.extname(safePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache'
    });
    fs.createReadStream(safePath).pipe(res);
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message || 'Error interno del servidor' });
  }
});

function startServer(port) {
  server.once('error', err => {
    if (err.code === 'EADDRINUSE' && port < DEFAULT_PORT + 10) {
      startServer(port + 1);
    } else {
      console.error('Error al iniciar el servidor:', err.message);
      process.exit(1);
    }
  });

  server.listen(port, '127.0.0.1', () => {
    const url = `http://localhost:${port}`;
    console.log('==========================================================');
    console.log(' Ordenador de Citas EsSalud activo en:', url);
    console.log(' Directorio de medicos guardado en:   medicos.json');
    console.log(' (No cierres esta ventana mientras uses el autocompletado)');
    console.log('==========================================================');

    if (process.env.NO_OPEN_BROWSER !== '1' && process.platform === 'win32') {
      exec(`start "" "${url}"`);
    }
  });
}

startServer(DEFAULT_PORT);
