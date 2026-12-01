/**
 * Endpoint serverless para Vercel (GET /api/state).
 * Devuelve el estado de conexión en la nube y la lista compartida de médicos (si Upstash Redis / Vercel KV está activo).
 */
const { getRedisConfig, readSharedDoctors } = require('./_store');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  const redisCfg = getRedisConfig();
  let doctors = [];

  if (redisCfg.configured) {
    try {
      doctors = await readSharedDoctors();
    } catch (_) {
      doctors = [];
    }
  }

  return res.status(200).json({
    ok: true,
    mode: 'cloud',
    sharedStore: redisCfg.configured,
    hasServerToken: Boolean(process.env.DNI_API_TOKEN && process.env.DNI_API_TOKEN.trim()),
    doctors,
    config: {
      provider: process.env.DNI_API_PROVIDER || 'decolecta',
      autoLookupOnUpload: true
    }
  });
};
