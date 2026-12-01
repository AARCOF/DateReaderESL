/**
 * Endpoint serverless para Vercel (GET /api/state).
 * Devuelve el estado de conexión en la nube y la lista global de médicos.
 */
const { getRedisConfig, readSharedDoctors } = require('./_store');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  const storeCfg = getRedisConfig(req);
  let doctors = [];
  let storeError = null;

  if (storeCfg.configured) {
    try {
      doctors = await readSharedDoctors(req);
    } catch (err) {
      storeError = err.message || 'Error leyendo almacén';
      doctors = [];
    }
  }

  return res.status(200).json({
    ok: true,
    mode: 'cloud',
    sharedStore: storeCfg.configured,
    storeKind: storeCfg.kind,
    storeError,
    hasServerToken: Boolean(process.env.DNI_API_TOKEN && process.env.DNI_API_TOKEN.trim()),
    doctors,
    config: {
      provider: process.env.DNI_API_PROVIDER || 'auto',
      autoLookupOnUpload: true
    }
  });
};
