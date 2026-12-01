/**
 * Endpoint serverless para Vercel (GET / POST /api/doctors).
 * Sincroniza únicamente el Directorio de Médicos entre distintas computadoras usando Upstash Redis / Vercel KV.
 * NUNCA recibe ni almacena archivos TXT ni nombres/datos de pacientes.
 */
const {
  getRedisConfig,
  sanitizeDoctorEntry,
  sanitizeDoctorsArray,
  readSharedDoctors,
  writeSharedDoctors,
  mergeDoctorsIntoList
} = require('./_store');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  const cfg = getRedisConfig();
  if (!cfg.configured) {
    return res.status(200).json({
      ok: false,
      sharedStore: false,
      error: 'Conecta Upstash Redis en la pestaña Storage de Vercel para compartir médicos entre PCs.'
    });
  }

  try {
    if (req.method === 'GET') {
      const doctors = await readSharedDoctors();
      return res.status(200).json({ ok: true, sharedStore: true, doctors });
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ ok: false, error: 'Método no permitido.' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const action = String(body.action || 'replace');
    const current = await readSharedDoctors();

    let updated = current;

    if (action === 'upsert' && body.doctor) {
      const cleanDoc = sanitizeDoctorEntry(body.doctor);
      if (cleanDoc) {
        updated = mergeDoctorsIntoList(current, [cleanDoc]);
        await writeSharedDoctors(updated);
      }
    } else if (action === 'sync' && Array.isArray(body.doctors)) {
      // Fusiona médicos locales hacia la nube sin borrar los que otras PCs hayan guardado
      updated = mergeDoctorsIntoList(current, body.doctors);
      if (updated.length !== current.length || JSON.stringify(updated) !== JSON.stringify(current)) {
        await writeSharedDoctors(updated);
      }
    } else if (action === 'delete' && body.id) {
      updated = current.filter(d => d.id !== String(body.id));
      await writeSharedDoctors(updated);
    } else if (Array.isArray(body.doctors)) {
      updated = await writeSharedDoctors(sanitizeDoctorsArray(body.doctors));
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
      error: err.message || 'Error al sincronizar el directorio de médicos.'
    });
  }
};
