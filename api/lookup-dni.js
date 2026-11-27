/**
 * Endpoint serverless para Vercel (POST /api/lookup-dni).
 * Permite consultar APIs gratuitas de DNI (Decolecta, ApiPeru, Factiliza o personalizada)
 * desde la nube sin bloqueos CORS y formateando a DOS APELLIDOS + PRIMER NOMBRE.
 * Soporta tanto un token enviado desde la interfaz como la variable de entorno privada DNI_API_TOKEN en Vercel.
 */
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

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Método no permitido. Usa POST.' });
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const cleanDni = String(body.dni || '').replace(/\D/g, '').trim();
  const provider = String(body.provider || process.env.DNI_API_PROVIDER || 'decolecta');
  const rawToken = String(body.token || process.env.DNI_API_TOKEN || '').trim();
  const cleanToken = rawToken.replace(/^Bearer\s+/i, '').trim();
  const customUrl = String(body.customUrl || process.env.DNI_API_CUSTOM_URL || '').trim();

  if (!/^\d{8}$/.test(cleanDni)) {
    return res.status(400).json({ ok: false, status: 400, error: `El DNI "${body.dni || ''}" no tiene 8 dígitos válidos.` });
  }
  if (!cleanToken && provider !== 'custom') {
    return res.status(400).json({ ok: false, status: 400, error: 'Falta configurar el Token de acceso de la API.' });
  }

  const headers = { Accept: 'application/json' };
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
        return res.status(400).json({ ok: false, status: 400, error: 'La URL personalizada debe incluir {dni}.' });
      }
      const targetUrl = customUrl.replace(/\{dni\}/g, encodeURIComponent(cleanDni));
      response = await fetch(targetUrl, { method: 'GET', headers });
    } else {
      const url = cleanToken.startsWith('apis-token-')
        ? `https://api.apis.net.pe/v2/reniec/dni?numero=${cleanDni}`
        : `https://api.decolecta.com/v1/reniec/dni?numero=${cleanDni}`;
      response = await fetch(url, { method: 'GET', headers });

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
    return res.status(502).json({
      ok: false,
      status: 502,
      error: `Error al conectar con el proveedor de DNI: ${err.message}`
    });
  }

  let data = null;
  try {
    data = await response.json();
  } catch (_) {
    return res.status(response.status || 502).json({
      ok: false,
      status: response.status || 502,
      error: `Respuesta inválida del proveedor (HTTP ${response.status}).`
    });
  }

  if (!response.ok) {
    const apiMsg = (data && (data.message || data.error || data.response)) || `HTTP ${response.status}`;
    if (response.status === 401 || response.status === 403) {
      return res.status(response.status).json({
        ok: false,
        status: response.status,
        error: `Token inválido o sin autorización (${apiMsg}).`
      });
    }
    return res.status(response.status).json({
      ok: false,
      status: response.status,
      error: `No se pudo obtener el DNI ${cleanDni}: ${apiMsg}`
    });
  }

  if (data && data.success === false) {
    return res.status(404).json({ ok: false, status: 404, error: data.message || `DNI ${cleanDni} no encontrado.` });
  }

  const nombreCompleto = extractFullNameFromApiJson(data);
  if (!nombreCompleto) {
    return res.status(404).json({ ok: false, status: 404, error: `DNI ${cleanDni} sin nombre en la respuesta.` });
  }

  return res.status(200).json({
    ok: true,
    status: 200,
    dni: cleanDni,
    nombreCompleto
  });
};
