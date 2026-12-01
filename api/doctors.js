/**
 * Endpoint serverless para Vercel (GET / POST /api/doctors).
 * Almacena de manera global y atómica los médicos para todos los usuarios/computadoras,
 * sin usar localStorage y sin guardar jamás archivos TXT ni nombres de pacientes.
 */
const {
  getRedisConfig,
  readSharedDoctors,
  upsertSharedDoctor,
  upsertManySharedDoctors,
  deleteSharedDoctor
} = require('./_store');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  const cfg = getRedisConfig(req);
  if (!cfg.configured) {
    return res.status(503).json({
      ok: false,
      sharedStore: false,
      error: 'Falta conectar "Blob" en la pestaña Storage de Vercel (y hacer Redeploy) para guardar los médicos globalmente.'
    });
  }

  try {
    if (req.method === 'GET') {
      const doctors = await readSharedDoctors(req);
      return res.status(200).json({ ok: true, sharedStore: true, doctors });
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ ok: false, error: 'Método no permitido.' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const action = String(body.action || 'upsert');
    let updated = [];

    if (action === 'upsert' && body.doctor) {
      updated = await upsertSharedDoctor(body.doctor, req);
    } else if ((action === 'sync' || action === 'batch') && Array.isArray(body.doctors)) {
      updated = await upsertManySharedDoctors(body.doctors, req);
    } else if (action === 'delete' && body.id) {
      updated = await deleteSharedDoctor(body.id, req);
    } else {
      updated = await readSharedDoctors(req);
    }

    return res.status(200).json({
      ok: true,
      sharedStore: true,
      count: updated.length,
      doctors: updated
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      sharedStore: true,
      error: err.message || 'Error al guardar en la base de datos compartida.'
    });
  }
};
