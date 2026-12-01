/**
 * Endpoint Edge para Vercel (POST /api/lookup-dni).
 * Se ejecuta en Vercel Edge Runtime (fuera de IPs AWS Lambda bloqueadas por WAFs)
 * para consultar APIs gratuitas de DNI (Decolecta, Apis.net.pe, ApiPeru, Factiliza).
 */
export const config = {
  runtime: 'edge'
};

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

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

async function callSingleProvider(providerName, cleanDni, cleanToken, customUrl) {
  const headers = {
    Accept: 'application/json'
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
  } else if (providerName === 'apisperu') {
    response = await fetch(
      `https://dniruc.apisperu.com/api/v1/dni/${cleanDni}?token=${encodeURIComponent(cleanToken)}`,
      { method: 'GET', headers: { Accept: 'application/json' } }
    );
  } else if (providerName === 'apisnet') {
    response = await fetch(`https://api.apis.net.pe/v2/reniec/dni?numero=${cleanDni}`, {
      method: 'GET',
      headers
    });
  } else if (providerName === 'custom') {
    const targetUrl = customUrl.replace(/\{dni\}/g, encodeURIComponent(cleanDni));
    response = await fetch(targetUrl, { method: 'GET', headers });
  } else {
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

export default async function handler(req) {
  if (req.method !== 'POST') {
    return jsonResponse({ ok: false, error: 'Método no permitido. Usa POST.' }, 405);
  }

  let body = {};
  try {
    body = await req.json();
  } catch (_) {}

  const cleanDni = String(body.dni || '').replace(/\D/g, '').trim();
  const explicitProvider = process.env.DNI_API_PROVIDER || (body.provider && body.provider !== 'auto' ? body.provider : '');
  const rawToken = String(body.token || process.env.DNI_API_TOKEN || '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
  const cleanToken = rawToken.replace(/^Bearer\s+/i, '').trim();
  const customUrl = String(body.customUrl || process.env.DNI_API_CUSTOM_URL || '').trim();

  if (!/^\d{8}$/.test(cleanDni)) {
    return jsonResponse({ ok: false, status: 400, error: `El DNI "${body.dni || ''}" no tiene 8 dígitos válidos.` }, 400);
  }
  if (!cleanToken && explicitProvider !== 'custom') {
    return jsonResponse({ ok: false, status: 400, error: 'Falta configurar DNI_API_TOKEN en Vercel.' }, 400);
  }

  let candidates = [];
  if (explicitProvider === 'custom') {
    if (!customUrl || !customUrl.includes('{dni}')) {
      return jsonResponse({ ok: false, status: 400, error: 'La URL personalizada debe incluir {dni}.' }, 400);
    }
    candidates = ['custom'];
  } else if (explicitProvider && explicitProvider !== 'decolecta') {
    candidates = [explicitProvider];
  } else {
    const defaults = cleanToken.startsWith('apis-token-')
      ? ['apisnet', 'apisperu', 'apiperu', 'decolecta', 'factiliza']
      : ['apisperu', 'apiperu', 'decolecta', 'apisnet', 'factiliza'];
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
        return jsonResponse(result, 200);
      }
      if (result.notFound) {
        cachedWorkingProvider = prov;
        return jsonResponse(result, 404);
      }
      attempts.push({ provider: prov, status: result.status, error: result.error });
    } catch (err) {
      attempts.push({ provider: prov, status: 502, error: err.message });
    }
  }

  const primary = attempts[0] || { status: 502, error: 'No se pudo consultar el proveedor de DNI.' };
  return jsonResponse({
    ok: false,
    status: primary.status || 502,
    error: primary.error,
    attempts
  }, primary.status || 502);
}
