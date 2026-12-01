/**
 * Endpoint serverless para Vercel (POST /api/lookup-dni).
 * Consulta APIs gratuitas de DNI (Decolecta, ApiPeru, Factiliza o URL personalizada)
 * desde la región Sudamérica (gru1), con cabeceras compatibles con WAF/Cloudflare y
 * autodetección de proveedor si DNI_API_PROVIDER no fue especificado.
 */
const SURNAME_CONNECTORS = new Set([
  'DE', 'DEL', 'LA', 'LAS', 'LOS', 'SAN', 'SANTA', 'MC', 'MAC', 'VAN', 'VON', 'DA', 'DI'
]);

let cachedWorkingProvider = null;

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

async function callSingleProvider(providerName, cleanDni, cleanToken, customUrl) {
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  };
  if (cleanToken) {
    headers.Authorization = `Bearer ${cleanToken}`;
  }

  let response;
  if (providerName === 'apiperu') {
    headers['Content-Type'] = 'application/json';
    response = await fetch('https://api.apiperu.dev/dni', {
      method: 'POST',
      headers,
      body: JSON.stringify({ dni: cleanDni })
    });
  } else if (providerName === 'factiliza') {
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
  } else if (providerName === 'apisnet') {
    response = await fetch(`https://api.apis.net.pe/v2/reniec/dni?numero=${cleanDni}`, {
      method: 'GET',
      headers
    });
  } else if (providerName === 'custom') {
    const targetUrl = customUrl.replace(/\{dni\}/g, encodeURIComponent(cleanDni));
    response = await fetch(targetUrl, { method: 'GET', headers });
  } else {
    // decolecta
    response = await fetch(`https://api.decolecta.com/v1/reniec/dni?numero=${cleanDni}`, {
      method: 'GET',
      headers
    });
  }

  const rawText = await response.text();
  let data = null;
  try {
    data = JSON.parse(rawText);
  } catch (_) {
    return {
      ok: false,
      status: response.status || 502,
      nonJson: true,
      error: `El proveedor ${providerName} rechazó la conexión (HTTP ${response.status}).`
    };
  }

  if (!response.ok) {
    const apiMsg = (data && (data.message || data.error || data.response)) || `HTTP ${response.status}`;
    return {
      ok: false,
      status: response.status,
      error: `${apiMsg}`
    };
  }

  if (data && data.success === false) {
    return {
      ok: false,
      status: 404,
      notFound: true,
      error: data.message || `DNI ${cleanDni} no encontrado.`
    };
  }

  const nombreCompleto = extractFullNameFromApiJson(data);
  if (!nombreCompleto) {
    return {
      ok: false,
      status: 404,
      notFound: true,
      error: `DNI ${cleanDni} sin nombre en la respuesta.`
    };
  }

  return {
    ok: true,
    status: 200,
    dni: cleanDni,
    nombreCompleto
  };
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Método no permitido. Usa POST.' });
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const cleanDni = String(body.dni || '').replace(/\D/g, '').trim();
  const explicitProvider = process.env.DNI_API_PROVIDER || (body.provider && body.provider !== 'auto' ? body.provider : '');
  const rawToken = String(body.token || process.env.DNI_API_TOKEN || '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
  const cleanToken = rawToken.replace(/^Bearer\s+/i, '').trim();
  const customUrl = String(body.customUrl || process.env.DNI_API_CUSTOM_URL || '').trim();

  if (!/^\d{8}$/.test(cleanDni)) {
    return res.status(400).json({ ok: false, status: 400, error: `El DNI "${body.dni || ''}" no tiene 8 dígitos válidos.` });
  }
  if (!cleanToken && explicitProvider !== 'custom') {
    return res.status(400).json({ ok: false, status: 400, error: 'Falta configurar DNI_API_TOKEN en Vercel.' });
  }

  // Orden inteligente de proveedores si no se fijó DNI_API_PROVIDER explícitamente
  let candidates = [];
  if (explicitProvider === 'custom') {
    if (!customUrl || !customUrl.includes('{dni}')) {
      return res.status(400).json({ ok: false, status: 400, error: 'La URL personalizada debe incluir {dni}.' });
    }
    candidates = ['custom'];
  } else if (explicitProvider && explicitProvider !== 'decolecta') {
    candidates = [explicitProvider];
  } else {
    // Probar primero el proveedor que ya funcionó o todos en orden (decolecta -> apisnet -> apiperu -> factiliza)
    const defaults = cleanToken.startsWith('apis-token-')
      ? ['apisnet', 'decolecta', 'apiperu', 'factiliza']
      : ['decolecta', 'apisnet', 'apiperu', 'factiliza'];
    if (cachedWorkingProvider && defaults.includes(cachedWorkingProvider)) {
      candidates = [cachedWorkingProvider, ...defaults.filter(p => p !== cachedWorkingProvider)];
    } else {
      candidates = defaults;
    }
  }

  const attempts = [];
  for (const prov of candidates) {
    try {
      const result = await callSingleProvider(prov, cleanDni, cleanToken, customUrl);
      if (result.ok) {
        cachedWorkingProvider = prov;
        return res.status(200).json(result);
      }
      if (result.notFound) {
        cachedWorkingProvider = prov;
        return res.status(404).json(result);
      }
      attempts.push({ provider: prov, status: result.status, error: result.error });
    } catch (err) {
      attempts.push({ provider: prov, status: 502, error: err.message });
    }
  }

  const primary = attempts[0] || { status: 502, error: 'No se pudo consultar el proveedor de DNI.' };
  return res.status(primary.status || 502).json({
    ok: false,
    status: primary.status || 502,
    error: primary.error,
    attempts
  });
};
