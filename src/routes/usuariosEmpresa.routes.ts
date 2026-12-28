import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { authorize, soloCalculo } from '../middleware/authorize.middleware';
import { limiteCompartido } from '../middleware/rate-limit.middleware';
import { CORREOS_USUARIO } from '../services/limite-compartido.service';
import { usuariosEmpresaController as c } from '../controllers/usuariosEmpresa.controller';
import { badRequest } from '../utils/http-errors';

// Configuracion > Usuarios. Montado bajo /companies/:companyId/usuarios
// (scoped: companyScope ya ha comprobado que entra en la empresa).
//
// Todas las rutas piden 'admin:empresa': el perfil Administrador de ESTA
// empresa o el administrador global (que pasa por el atajo de authorize). El
// rol de otra empresa no cuenta. Las reglas de quien puede tocar a quien estan
// en usuariosEmpresa.service.
const router = Router({ mergeParams: true });

/**
 * Valida el cuerpo con Zod. Error 400 con un texto para la persona y el campo
 * en `details.campo` (lo usa el formulario para señalarlo). Una clave que no
 * se admite (esAdminGlobal, password, companyId, permisos...) es un 400.
 */
function validarCuerpo(esquema: z.ZodTypeAny): RequestHandler {
  return (req, _res, next) => {
    const r = esquema.safeParse(req.body ?? {});
    if (r.success) {
      req.body = r.data;
      return next();
    }
    const fallo = r.error.issues[0];
    if (fallo.code === 'unrecognized_keys') {
      const campo = fallo.keys[0];
      return next(badRequest(`Aquí no se admite el dato «${campo}».`, { campo }));
    }
    const campo = String(fallo.path[0] ?? '');
    return next(badRequest(fallo.message, campo ? { campo } : undefined));
  };
}

const texto = (falta: string, malo: string) => z.string({ error: (iss) => (iss.input === undefined ? falta : malo) });

const correo = texto('Escribe el correo.', 'El correo no es válido.');
const rol = texto('Elige el rol.', 'El rol no es válido.');
const nombre = texto('Escribe el nombre y apellidos.', 'El nombre no es válido.');
const telefono = texto('Escribe el teléfono.', 'El teléfono no es válido.').nullable();
/** Las areas (Ver/Modificar) se validan en admin.service (esquemaAreas); null = las del perfil. */
const areas = z.unknown();

const esquemaComprobar = z.object({ email: correo }).strict();
const esquemaAlta = z
  .object({ email: correo, nombre: nombre.nullable().optional(), telefono: telefono.optional(), rol, areas: areas.optional() })
  .strict();
const esquemaEdicion = z.object({ rol, areas: areas.optional(), nombre: nombre.optional(), telefono: telefono.optional() }).strict();
const esquemaVacio = z.object({}).strict();

/**
 * «comprobar-correo» dice si un correo tiene usuario en la plataforma, y no deja
 * rastro en AuditLog. El alta tambien lo deja ver (un 400 por el nombre que
 * falta si el correo es nuevo, un 403 si solo lo puede recibir el global), y
 * un alta rechazada tampoco deja rastro. Por eso las dos comparten un limite
 * por usuario: asi ninguna sirve para repasar listas de correos. Al escribir el
 * correo la pantalla pregunta una vez por pausa y despues graba una vez, asi
 * que el uso normal queda muy por debajo. La cuenta se comparte entre
 * instancias (LimiteIntento, CFG-09): en Vercel cada una llevaba la suya.
 */
const correosPorUsuario = limiteCompartido({
  ...CORREOS_USUARIO,
  sujeto: (req) => `usuario:${req.user?.userId ?? req.ip}`,
  mensaje: 'Has probado demasiados correos seguidos. Espera unos minutos y vuelve a probar.',
});

router.get('/', authorize('admin:empresa'), c.listar);
router.get('/catalogo', authorize('admin:empresa'), c.catalogo);
// Solo consulta si el correo ya tiene cuenta: no guarda nada (soloCalculo, D31).
router.post('/comprobar-correo', soloCalculo(authorize('admin:empresa')), correosPorUsuario, validarCuerpo(esquemaComprobar), c.comprobarCorreo);
router.post('/', authorize('admin:empresa'), correosPorUsuario, validarCuerpo(esquemaAlta), c.alta);
router.put('/:userId', authorize('admin:empresa'), validarCuerpo(esquemaEdicion), c.editar);
router.post('/:userId/contrasena-provisional', authorize('admin:empresa'), validarCuerpo(esquemaVacio), c.nuevaContrasena);
router.delete('/:userId', authorize('admin:empresa'), c.quitar);

export default router;
