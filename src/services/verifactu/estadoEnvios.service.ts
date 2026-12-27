/**
 * Como van los envios a la AEAT de una empresa y «Reintentar» (plan VERI*FACTU
 * F3, B3). Lo leen las pantallas de ventas (AvisoEnviosVerifactu): sin XML ni
 * datos de clientes, solo contadores y fechas.
 *
 * «Reintentar» devuelve a la cola los registros BLOQUEADO (la AEAT rechazo el
 * envio entero) y deja rastro en la bitacora y en AuditLog. Una vez por minuto
 * y empresa, como mucho: se cuenta en la base (la ultima ENVIO_REINTENTADO de
 * la bitacora, con la fila de VerifactuConfig bloqueada), no en memoria.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { config } from '../../config/env';
import { logger } from '../../config/logger';
import { HttpError } from '../../utils/http-errors';
import { formatearHusoMadrid } from '../../utils/fechas';
import type { EntornoVerifactu } from './cadena';
import { ESTADO_ENVIO } from './estadosEnvio';
import type { MotivoOmitida } from './envio.service';

/** «Reintentar»: una vez por minuto y empresa, como mucho. */
export const ESPERA_ENTRE_REINTENTOS_MS = 60_000;
/** Tipo de la bitacora (y de la cuenta del minuto). */
export const BITACORA_REINTENTO = 'ENVIO_REINTENTADO';
/**
 * Aislamiento de «Reintentar» (B8-TIDB-05): bloquea la configuracion de la empresa y despues
 * lee el ultimo reintento con una lectura normal, que en TiDB solo ve lo que el otro clic
 * acaba de confirmar si la transaccion va en READ COMMITTED.
 */
const AISLAMIENTO_REINTENTO = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };

const { PENDIENTE, ENVIANDO, ERROR_TEMPORAL, BLOQUEADO, RECHAZADO, ACEPTADO_CON_ERRORES } = ESTADO_ENVIO;
/** Sin respuesta y sin parar: lo que cuenta como pendiente. */
const SIN_ENVIAR: string[] = [PENDIENTE, ENVIANDO, ERROR_TEMPORAL];

export type MotivoParado = Extract<MotivoOmitida, 'SIN_CERTIFICADO' | 'CERTIFICADO_CADUCADO' | 'BLOQUEADO' | 'PRODUCCION_BLOQUEADA'>;

export interface EnviosEntorno {
  entorno: EntornoVerifactu;
  /** Pendientes, enviandose o con error temporal (sin los bloqueados). */
  pendientes: number;
  /** createdAt del pendiente mas antiguo (ISO), o null. */
  desde: string | null;
  incidenciaDesde: string | null;
  bloqueados: number;
  /** Altas y anulaciones rechazadas que nadie ha corregido todavia. */
  rechazados: number;
  /** Aceptados con errores que nadie ha subsanado todavia. */
  conErrores: number;
  motivoParado: MotivoParado | null;
  /** Codigo de la AEAT (numerico) del primer registro bloqueado, o null. */
  codigoBloqueo: string | null;
  ultimoEnvioEn: string | null;
}

export interface EstadoEnvios {
  entornos: EnviosEntorno[];
  puedeReintentar: boolean;
}

const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);

/**
 * GET /verifactu/envios. Pocas consultas: las cadenas de la empresa, un
 * groupBy de los registros que interesan y el certificado (y el primer
 * bloqueado, solo si lo hay).
 */
export async function estadoEnvios(companyId: string, puedeReintentar: boolean, ahora: Date = new Date()): Promise<EstadoEnvios> {
  const cadenas = await prisma.verifactuCadena.findMany({
    where: { companyId, numRegistros: { gt: 0 } },
    select: { entorno: true, incidenciaDesde: true, ultimoEnvioEn: true },
    orderBy: { entorno: 'asc' },
  });
  if (!cadenas.length) return { entornos: [], puedeReintentar };

  const grupos = await prisma.verifactuRegistro.groupBy({
    by: ['entorno', 'estadoEnvio'],
    where: {
      companyId,
      OR: [{ estadoEnvio: { in: [...SIN_ENVIAR, BLOQUEADO] } }, { estadoEnvio: { in: [RECHAZADO, ACEPTADO_CON_ERRORES] }, corregidoPorId: null }],
    },
    _count: { _all: true },
    _min: { createdAt: true },
    orderBy: [{ entorno: 'asc' }, { estadoEnvio: 'asc' }],
  });
  const cert = await prisma.verifactuCertificado.findUnique({ where: { companyId }, select: { caducaEn: true } });

  const entornos: EnviosEntorno[] = [];
  for (const c of cadenas) {
    if (c.entorno !== 'PRUEBAS' && c.entorno !== 'PRODUCCION') continue;
    const entorno = c.entorno as EntornoVerifactu;
    const suyos = grupos.filter((g) => g.entorno === entorno);
    const cuenta = (estados: string[]) => suyos.filter((g) => estados.includes(g.estadoEnvio)).reduce((n, g) => n + g._count._all, 0);
    const pendientes = cuenta(SIN_ENVIAR);
    const bloqueados = cuenta([BLOQUEADO]);
    const fechas = suyos.filter((g) => SIN_ENVIAR.includes(g.estadoEnvio) && g._min.createdAt).map((g) => g._min.createdAt!.getTime());

    // El mismo orden que el trabajador: bloqueado, candado de produccion, certificado.
    let motivoParado: MotivoParado | null = null;
    if (bloqueados > 0) motivoParado = 'BLOQUEADO';
    else if (pendientes > 0) {
      if (entorno === 'PRODUCCION' && !config.verifactu.produccion) motivoParado = 'PRODUCCION_BLOQUEADA';
      else if (!cert) motivoParado = 'SIN_CERTIFICADO';
      else if (cert.caducaEn.getTime() <= ahora.getTime()) motivoParado = 'CERTIFICADO_CADUCADO';
    }

    let codigoBloqueo: string | null = null;
    if (bloqueados > 0) {
      const primero = await prisma.verifactuRegistro.findFirst({
        where: { companyId, entorno, estadoEnvio: BLOQUEADO },
        orderBy: { numeroEnCadena: 'asc' },
        select: { codigoError: true },
      });
      // Solo un codigo de la AEAT (4102...): un faultcode sin codigo ('Client') no le dice nada a la persona.
      codigoBloqueo = primero?.codigoError && /^\d+$/.test(primero.codigoError) ? primero.codigoError : null;
    }

    entornos.push({
      entorno,
      pendientes,
      desde: fechas.length ? new Date(Math.min(...fechas)).toISOString() : null,
      incidenciaDesde: iso(c.incidenciaDesde),
      bloqueados,
      rechazados: cuenta([RECHAZADO]),
      conErrores: cuenta([ACEPTADO_CON_ERRORES]),
      motivoParado,
      codigoBloqueo,
      ultimoEnvioEn: iso(c.ultimoEnvioEn),
    });
  }
  return { entornos, puedeReintentar };
}

function errorReintentoReciente(faltaMs: number): HttpError {
  const esperarSegundos = Math.min(Math.max(1, Math.ceil(faltaMs / 1000)), ESPERA_ENTRE_REINTENTOS_MS / 1000);
  return new HttpError(429, `Acabas de reintentar el envío. Espera ${esperarSegundos} segundos antes de volver a intentarlo.`, {
    codigo: 'VERIFACTU_REINTENTO_RECIENTE',
    code: 'VERIFACTU_REINTENTO_RECIENTE',
    esperarSegundos,
  });
}

/**
 * POST /verifactu/envios/reintentar. Los BLOQUEADO vuelven a PENDIENTE (solo
 * campos de envio) para salir en el siguiente envio, en su orden. Devuelve
 * cuantos; el disparo del envio lo hace quien llama, fuera de la transaccion.
 *
 * En una transaccion, con este orden de bloqueo: VerifactuConfig de la empresa
 * (serializa dos «Reintentar» a la vez) -> registros bloqueados -> bitacora y
 * AuditLog (clave ajena a Company). El trabajador no toca los BLOQUEADO, y la
 * emision solo inserta registros nuevos: ninguno espera a la otra al reves.
 */
export async function reintentarEnvios(companyId: string, userId: string, ahora: Date = new Date()): Promise<{ reactivados: number }> {
  const reactivados = await prisma.$transaction(async (tx) => {
    const filas = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM \`VerifactuConfig\` WHERE companyId = ${companyId} FOR UPDATE`;
    // Sin configuracion no hay registros: nada que reintentar (ni minuto que gastar).
    if (!filas.length) return null;

    const ultimo = await tx.verifactuBitacora.findFirst({
      where: { companyId, tipo: BITACORA_REINTENTO },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    const falta = ultimo ? ultimo.createdAt.getTime() + ESPERA_ENTRE_REINTENTOS_MS - ahora.getTime() : 0;
    if (falta > 0) throw errorReintentoReciente(falta);

    const { count } = await tx.verifactuRegistro.updateMany({
      where: { companyId, estadoEnvio: BLOQUEADO },
      data: { estadoEnvio: PENDIENTE, proximoIntento: ahora, bloqueadoHasta: null, codigoError: null, descripcionError: null },
    });
    const meta = { reactivados: count, instante: formatearHusoMadrid(ahora) };
    await tx.verifactuBitacora.create({ data: { companyId, tipo: BITACORA_REINTENTO, usuarioId: userId, detalle: meta as Prisma.InputJsonValue, createdAt: ahora } });
    await tx.auditLog.create({
      data: { userId, companyId, action: 'VERIFACTU_REINTENTAR', resourceType: 'VERIFACTU_ENVIO', resourceId: companyId, meta: meta as Prisma.InputJsonValue },
    });
    return count;
  }, AISLAMIENTO_REINTENTO);
  if (reactivados !== null) logger.info(`[verifactu] reintentar: empresa ${companyId}, ${reactivados} registros vuelven a la cola`);
  return { reactivados: reactivados ?? 0 };
}
