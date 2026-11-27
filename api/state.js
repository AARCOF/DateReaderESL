/**
 * Endpoint serverless para Vercel (GET /api/state).
 * Indica al frontend que está corriendo en la nube con soporte de proxy DNI sin CORS,
 * e informa si ya hay un token configurado en las variables de entorno de Vercel (DNI_API_TOKEN).
 */
module.exports = function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({
    ok: true,
    mode: 'cloud',
    hasServerToken: Boolean(process.env.DNI_API_TOKEN && process.env.DNI_API_TOKEN.trim()),
    config: {
      provider: process.env.DNI_API_PROVIDER || 'decolecta',
      autoLookupOnUpload: true
    }
  });
};
