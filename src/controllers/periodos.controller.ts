import { asyncHandler } from '../utils/async-handler';
import { sendOk } from '../utils/response';
import { badRequest, HttpError } from '../utils/http-errors';
import { cambiarBloqueoMes, listarPeriodos, modelosPresentadosDelMes, type EstadoMesManual } from '../services/periodos.service';
import { deshacerCierreEjercicio, ejecutarCierreEjercicio, ponerPortadaBorrador, previsualizarCierre } from '../services/cierreEjercicio.service';
import { segundoPlano } from '../config/segundoPlano';
import { registrarAuditoria } from '../services/auditoria.service';
import { validarEjercicio } from '../utils/anios';
import { lectorDe } from '../services/nominas/lectorDe';
import { avisoAmortizacionPendiente } from '../services/arranque/inmovilizado.service';
import { anularAplicacionResultado, aplicarResultado, previsualizarAplicacionResultado } from '../services/liquidaciones/aplicacionResultado';


// A mano solo se bloquea o se desbloquea un mes: 'cerrado' lo pone el cierre del ejercicio.
const ESTADOS_MANUALES: EstadoMesManual[] = ['abierto', 'bloqueado'];

/**
 * Año del ejercicio de la consulta: de 1990 al año que viene, como al crear un
 * ejercicio. Leer los meses los crea si faltan: sin este limite, cualquiera con
 * permiso de lectura creaba 12 filas por cada año que pidiera (y uno enorme daba 500).
 */
const parseEjercicio = (raw: unknown): number => validarEjercicio(raw);

/**
 * Lo que se anota en la auditoría cuando el cierre no se hace. El mensaje de un
 * HttpError (400/409) es para el usuario y se guarda tal cual; el de cualquier
 * otro error (Prisma, conexión) lleva la invocación y rutas del código: de ese
 * solo se guardan el tipo y el código (p. ej. P2034), nunca el texto.
 */
function motivoCierreNoHecho(err: unknown): Record<string, string> {
  if (err instanceof HttpError) return { motivo: err.message };
  const x = (err ?? {}) as { name?: unknown; code?: unknown };
  const corto = (v: unknown): string | null => (typeof v === 'string' && /^[\w.-]{1,60}$/.test(v) ? v : null);
  const tipo = corto(x.name);
  const codigo = corto(x.code);
  return { motivo: 'Fallo técnico al cerrar: no es un bloqueo del cierre.', ...(tipo ? { tipo } : {}), ...(codigo ? { codigo } : {}) };
}

export const periodosController = {
  /** Los 12 meses, cada uno con los 303/111 ya presentados que lo cubren (para avisar antes de desbloquear). */
  listar: asyncHandler(async (req, res) => {
    const ejercicio = parseEjercicio(req.query.ejercicio);
    const periodos = await listarPeriodos(req.companyId!, ejercicio);
    const conModelos = await Promise.all(
      periodos.map(async (p) => ({ ...p, modelosPresentados: await modelosPresentadosDelMes(req.companyId!, ejercicio, p.mes) })),
    );
    sendOk(res, conModelos);
  }),
  cambiarEstado: asyncHandler(async (req, res) => {
    const ejercicio = parseEjercicio(req.query.ejercicio);
    const mes = Number(req.params.mes);
    if (!Number.isInteger(mes) || mes < 1 || mes > 12) throw badRequest('El mes tiene que ser un número del 1 al 12.', { campo: 'mes' });
    const estado = req.body?.estado as EstadoMesManual;
    if (!ESTADOS_MANUALES.includes(estado)) {
      throw badRequest('Aquí solo se puede bloquear o desbloquear un mes (estado "bloqueado" o "abierto"): los meses se cierran con el cierre del ejercicio.', {
        campo: 'estado',
      });
    }
    const confirmar = req.body?.confirmar === true;
    // D37: el rastro (BLOQUEAR_MES / DESBLOQUEAR_MES) lo graba el servicio, en la misma transacción que el cambio.
    const r = await cambiarBloqueoMes(req.companyId!, ejercicio, mes, estado, { confirmar, userId: req.user!.userId });
    // Al bloquear: aviso (sin frenar) si falta amortización por apuntar hasta ese mes.
    const avisoAmortizacion = estado === 'bloqueado' ? await avisoAmortizacionPendiente(req.companyId!, `${ejercicio}-${String(mes).padStart(2, '0')}`) : null;
    sendOk(res, avisoAmortizacion ? { ...r, avisoAmortizacion } : r);
  }),
  cierre: asyncHandler(async (req, res) => {
    const ejercicio = parseEjercicio(req.query.ejercicio);
    try {
      const reemplazarApertura = ['1', 'true'].includes(String(req.body?.reemplazarApertura ?? req.query.reemplazarApertura ?? ''));
      // D37: el rastro del cierre hecho (CIERRE_EJERCICIO) lo graba el servicio dentro de su transacción.
      // D10: si el cierre lleva avisos que confirmar, solo pasa con `confirmoAvisos: true` en el cuerpo (ni 'true' ni 1)
      // y con los avisos que se vieron en `avisosConfirmados`: el servicio los compara con los del momento.
      const { confirmoAvisos, avisosConfirmados: enviados } = (req.body ?? {}) as { confirmoAvisos?: unknown; avisosConfirmados?: unknown };
      const avisosConfirmados = confirmoAvisos === true && Array.isArray(enviados) ? enviados.filter((a): a is string => typeof a === 'string') : [];
      const resultado = await ejecutarCierreEjercicio(req.companyId!, ejercicio, { reemplazarApertura, userId: req.user!.userId, avisosConfirmados });
      sendOk(res, resultado);
    } catch (err) {
      // Auditar intento de cierre bloqueado/fallido (cuadre de bancos, periodos, etc.). Va fuera
      // de la transacción (ya deshecha): el cierre no ha ocurrido y este rastro no rompe la respuesta.
      await registrarAuditoria({
        userId: req.user!.userId,
        companyId: req.companyId,
        action: 'CIERRE_EJERCICIO_BLOQUEADO',
        resourceType: 'EJERCICIO',
        resourceId: String(ejercicio),
        meta: motivoCierreNoHecho(err),
      });
      throw err;
    }
  }),
  vistaCierre: asyncHandler(async (req, res) => {
    const reemplazarApertura = ['1', 'true'].includes(String(req.query.reemplazarApertura ?? ''));
    sendOk(res, await previsualizarCierre(req.companyId!, parseEjercicio(req.query.ejercicio), { reemplazarApertura, lector: lectorDe(req) }));
  }),
  deshacerCierre: asyncHandler(async (req, res) => {
    const ejercicio = parseEjercicio(req.query.ejercicio);
    // D37: el rastro (DESHACER_CIERRE_EJERCICIO) lo graba el servicio dentro de su transacción.
    const r = await deshacerCierreEjercicio(req.companyId!, ejercicio, { userId: req.user!.userId });
    sendOk(res, r);
    // B8-CIE-04-R1: con la auditoría anotada y la respuesta dada. Rehacer los PDF de las cuentas
    // que estaban «listas» (uno por versión) puede tardar o fallar: ni retrasa ni rompe el deshacer.
    const retiradas = r.cuentasAnualesRetiradas;
    if (retiradas.length) segundoPlano('rehacer el PDF de las cuentas anuales retiradas al deshacer el cierre', () => ponerPortadaBorrador(retiradas));
  }),
  vistaAplicacion: asyncHandler(async (req, res) => {
    sendOk(res, await previsualizarAplicacionResultado(req.companyId!, parseEjercicio(req.query.ejercicio)));
  }),
  aplicarResultado: asyncHandler(async (req, res) => {
    const r = await aplicarResultado(req.companyId!, parseEjercicio(req.query.ejercicio ?? req.body?.ejercicio), {
      fecha: typeof req.body?.fecha === 'string' ? req.body.fecha : null,
      destino: req.body?.destino,
      confirmar: req.body?.confirmar === true,
      userId: req.user!.userId,
    });
    sendOk(res, r, undefined, 201);
  }),
  anularAplicacion: asyncHandler(async (req, res) => {
    sendOk(res, await anularAplicacionResultado(req.companyId!, parseEjercicio(req.query.ejercicio), { userId: req.user!.userId }));
  }),
};
