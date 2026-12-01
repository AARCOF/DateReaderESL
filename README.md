# Ordenador de Citas TXT → Excel (EsSalud)

Aplicación web para procesar reportes `.txt` de citas médicas, agruparlos por sede (**1.° H.II Abancay**, **2.° H.I Andahuaylas**, **3.° Otros Centros**), respetar el orden original del archivo, autocompletar los nombres de los médicos (**dos apellidos + primer nombre**) y exportar a **Excel (`.xlsx`)** con celdas numéricas reales y sin relleno de color.

## Privacidad
- **Los archivos `.txt` y los datos de pacientes jamás se guardan**: solo se procesan temporalmente en la pestaña abierta para generar el Excel y desaparecen al cerrar o recargar la página.
- **Solo se guarda el Directorio de Médicos** para evitar repetir consultas de DNI y compartir correcciones entre computadoras.

## Configuración en Vercel
1. **Variable de entorno para DNI** (`Settings → Environment Variables`):
   - `DNI_API_TOKEN`: Tu token gratuito de `decolecta.com` o `apiperu.dev`.
2. **Base de datos gratuita para compartir médicos entre distintas computadoras** (`Storage` en Vercel):
   - En tu proyecto de Vercel, abre la pestaña **Storage** → **Create Database** → elige **Upstash → Serverless Redis (Free)** y conéctala al proyecto.
   - Vercel creará automáticamente las variables `KV_REST_API_URL` / `UPSTASH_REDIS_REST_URL` y `KV_REST_API_TOKEN` / `UPSTASH_REDIS_REST_TOKEN`. Haz un **Redeploy** (o espera el despliegue automático) y todas las PCs compartirán la misma lista de médicos.
