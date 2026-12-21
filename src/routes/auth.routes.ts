import { Router } from 'express';
import { z } from 'zod';
import { authController } from '../controllers/auth.controller';
import { validate } from '../middleware/validation.middleware';
import { limiteCompartido, rateLimit } from '../middleware/rate-limit.middleware';
import { CAMBIO_USUARIO, LOGIN_CUENTA, LOGIN_CUENTA_IP, sujetoCuentaIp } from '../services/limite-compartido.service';
import { authMiddlewarePermitiendoProvisional } from '../middleware/auth.middleware';
import { config } from '../config/env';

const router = Router();

// 10 peticiones/min por IP para dev-login, refresh y logout (OWASP API2).
const authLimit = rateLimit({ ventanaMs: 60_000, max: 10 });

// /login tiene su PROPIO limitador por IP (10/min): ya no comparte cubo con
// refresh y logout (CFG-09). Sigue en memoria de cada instancia: compartirlo
// en la base espera a comprobar en produccion que req.ip es la del usuario y
// no la de la infraestructura del rewrite del frontend (decision D4); si no lo
// fuera, un limite comun bloquearia el login de todos a la vez.
const loginPorIp = rateLimit({ ventanaMs: 60_000, max: 10 });

// Segunda capa, por CUENTA y COMPARTIDA entre instancias (LimiteIntento): el
// limite por IP no frena el brute-force distribuido (N IPs contra un mismo
// email). Cada intento reserva uno; si la contrasena es buena, el servicio lo
// devuelve (auth.service, login): asi solo quedan los fallos.
// AUT-06: dos cuentas. Por correo + IP, corte en 10 (el que frena a quien
// prueba); por correo solo, umbral alto (50), para que diez fallos de un
// tercero no dejen fuera al titular. Va primero la de correo + IP: lo que esa
// corta no gasta la cuenta del correo.
const emailDe = (req: { body?: unknown }) => String((req.body as { email?: unknown } | undefined)?.email ?? '');
const loginPorCuentaIp = limiteCompartido({
  ...LOGIN_CUENTA_IP,
  sujeto: (req) => sujetoCuentaIp(emailDe(req), req.ip),
  mensaje: 'Demasiados intentos fallidos para esta cuenta, intentalo mas tarde.',
});
const loginPorCuenta = limiteCompartido({
  ...LOGIN_CUENTA,
  sujeto: emailDe,
  mensaje: 'Demasiados intentos fallidos para esta cuenta, intentalo mas tarde.',
});

const loginSchema = z.object({
  // AUT-14: en minusculas y sin espacios, como lo guarda el alta (y asi los
  // limites por cuenta cuentan igual ' Ana@x.com' que 'ana@x.com').
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1),
  // Opcional: "codigo de acceso" de empresa. Si no se envia, el front elige
  // luego entre la lista de empresas devuelta en la respuesta del login.
  empresaCodigo: z.string().optional(),
});

// Publicas
router.get('/health', authController.health);
// loginPorCuenta va DESPUES de validate: asi la clave se construye sobre un
// email ya validado y los payloads malformados no comparten un mismo cubo.
router.post('/login', loginPorIp, validate(loginSchema), loginPorCuentaIp, loginPorCuenta, authController.login);
// Solo en desarrollo local (AUT-13): NODE_ENV=development, ALLOW_INSECURE_DEV_AUTH=1
// y fuera de Vercel. En cualquier otro caso la ruta no existe (404).
if (config.devLoginPermitido) {
  router.post('/dev-login', authLimit, authController.devLogin);
}
router.post('/refresh', authLimit, authController.refresh);
router.post('/logout', authLimit, authController.logout);

// Con sesion: usuario y permisos actuales (el menu se refresca con esto). Responde
// tambien con contrasena provisional: el frontend sabe asi que debe pedir cambiarla.
router.get('/me', authMiddlewarePermitiendoProvisional, authController.me);

// Cambio de la contrasena PROPIA: la provisional obligatoria y, cuando exista,
// desde Configuracion. Pide la actual; cualquier otro campo del cuerpo es un 400.
const cambiarContrasenaSchema = z
  .object({
    actual: z.string().min(1).max(128),
    nueva: z.string().min(1).max(128),
  })
  .strict();

// Limitador PROPIO por IP: authLimit lo comparten login, refresh y logout y
// sumaria intentos de cosas distintas en el mismo cubo.
const cambioPorIp = rateLimit({ ventanaMs: 60_000, max: 10 });

// Por usuario, compartido entre instancias y solo «actual erronea»: frena
// probar contrasenas con una sesion robada. Si la actual es buena, el servicio
// devuelve la reserva (auth.service, cambiarContrasena). La clave tiene que
// ser la misma que usa el servicio: `usuario:<id>`.
const cambioPorUsuario = limiteCompartido({
  ...CAMBIO_USUARIO,
  sujeto: (req) => `usuario:${req.user?.userId ?? req.ip}`,
  mensaje: 'Demasiados intentos. Espera unos minutos y vuelve a probar.',
});

router.post(
  '/cambiar-contrasena',
  cambioPorIp,
  authMiddlewarePermitiendoProvisional,
  validate(cambiarContrasenaSchema),
  cambioPorUsuario,
  authController.cambiarContrasena,
);

export default router;
