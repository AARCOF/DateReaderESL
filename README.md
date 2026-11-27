# Ordenador de Citas TXT → Excel (EsSalud)

Aplicación web para procesar reportes `.txt` de citas médicas, agruparlos por sede (**1.° H.II Abancay**, **2.° H.I Andahuaylas**, **3.° Otros Centros**), respetar el orden original del archivo, autocompletar los nombres de los médicos (**dos apellidos + primer nombre**) y exportar a **Excel (`.xlsx`)** estilizado.

## Despliegue en Vercel (Recomendado)
1. Sube este repositorio a tu cuenta de GitHub.
2. Ingresa a [vercel.com](https://vercel.com) e importa el repositorio.
3. *(Opcional)* En **Settings → Environment Variables** de Vercel puedes definir:
   - `DNI_API_TOKEN`: Tu token gratuito de [decolecta.com](https://decolecta.com) o [apiperu.dev](https://apiperu.dev).
   - `DNI_API_PROVIDER`: `decolecta`, `apiperu` o `factiliza` (por defecto `decolecta`).
   Si no lo defines allí, también puedes pegarlo directamente desde la interfaz web.

## Uso local (Opcional)
- Doble clic en `iniciar.bat` (requiere Node.js) o abrir `index.html` directamente en el navegador.
