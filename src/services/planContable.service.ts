import type { ChartOfAccounts } from '@prisma/client';
import {
  CuentaContableBase,
  GrupoCuenta,
  SubcuentaEmpresa,
  SubgrupoCuenta,
} from '../domain/plan-contable.model';
import { badRequest } from '../utils/http-errors';
import { prisma, type TransaccionBD } from '../config/database';
import { actualizarCuenta, asegurarPlanContableEmpresa, crearSubcuentaPersonalizada } from './chart-of-accounts.service';
import { registrarAuditoriaEnTransaccion } from './auditoria.service';
import { PGC_BASE } from '../domain/pgc-model';

// --- Plan base PGC-PYME (grupos 1-7) ---
// Una sola fuente: domain/pgc-model.ts (PGC_BASE). Antes este fichero tenia su
// propia copia (33 cuentas, sin tildes) y la pantalla Plan contable usaba otra
// (44 cuentas): se podia ofrecer crear una subcuenta que luego se rechazaba.

const GRUPOS_BASE: GrupoCuenta[] = PGC_BASE.filter((n) => n.level === 'group').map((n) => ({
  codigo: n.code,
  nombre: n.name,
}));

const SUBGRUPOS_BASE: SubgrupoCuenta[] = PGC_BASE.flatMap((n) =>
  n.level === 'subgroup' ? [{ codigo: n.code, nombre: n.name, grupoCodigo: n.groupCode }] : [],
);

const CUENTAS_BASE: CuentaContableBase[] = PGC_BASE.flatMap((n) =>
  n.level === 'account' ? [{ codigo: n.code, nombre: n.name, subgrupoCodigo: n.subgroupCode, tipo: n.type }] : [],
);

export function listarGruposBase(): GrupoCuenta[] {
  return GRUPOS_BASE;
}
export function listarSubgruposBase(): SubgrupoCuenta[] {
  return SUBGRUPOS_BASE;
}
export function listarCuentasBase(): CuentaContableBase[] {
  return CUENTAS_BASE;
}

// --- Subcuentas por empresa: en la base de datos (ChartOfAccounts). ---
//
// Antes se guardaban en un Map en memoria: en Vercel cada funcion arranca de
// cero, asi que una subcuenta creada podia desaparecer en la siguiente peticion.
// Ahora son filas del plan de cuentas de la empresa (esPersonalizadaEmpresa),
// las mismas que crea /accounting/chart-of-accounts: una sola fuente.
// - cuentaBaseCodigo es la cuenta madre (parentCodigo).
// - analitica se guarda en notas.
// - Las subcuentas de clientes y proveedores (430, 400, 410) siguen saliendo de
//   su ficha: crearSubcuentaPersonalizada las rechaza.

/** Longitud de las subcuentas de gasto que se generan solas (PGC PYME: 7). */
const LONG_SUBCUENTA_GASTO = 7;

function aSubcuenta(f: ChartOfAccounts): SubcuentaEmpresa {
  return {
    id: f.id,
    companyId: f.companyId ?? '',
    codigo: f.codigo,
    nombre: f.nombre,
    cuentaBaseCodigo: f.parentCodigo ?? '',
    activa: f.activo,
    ...(f.notas ? { analitica: f.notas } : {}),
    creadoEn: f.createdAt.toISOString(),
    actualizadoEn: f.updatedAt.toISOString(),
  };
}

function comprobarCuentaBase(codigo: string): CuentaContableBase {
  const base = CUENTAS_BASE.find((c) => c.codigo === codigo);
  if (!base) throw badRequest(`cuentaBaseCodigo '${codigo}' no existe en el plan base.`);
  return base;
}

/** La cuenta madre tiene que estar en el plan de la empresa; si falta, se completa el plan. */
async function asegurarCuentaMadre(companyId: string, codigo: string): Promise<void> {
  const madre = await prisma.chartOfAccounts.findFirst({ where: { companyId, codigo }, select: { id: true } });
  if (!madre) await asegurarPlanContableEmpresa(companyId);
}

/** Subcuenta propia de la empresa por id (nunca una cuenta del PGC ni de otra empresa). */
async function buscarPropia(companyId: string, id: string): Promise<ChartOfAccounts | null> {
  return prisma.chartOfAccounts.findFirst({ where: { id, companyId, esPersonalizadaEmpresa: true } });
}

export async function listarSubcuentasEmpresa(companyId: string): Promise<SubcuentaEmpresa[]> {
  const filas = await prisma.chartOfAccounts.findMany({
    where: { companyId, esPersonalizadaEmpresa: true },
    orderBy: { codigo: 'asc' },
  });
  return filas.map(aSubcuenta);
}

export async function crearSubcuentaEmpresa(
  companyId: string,
  data: Omit<SubcuentaEmpresa, 'id' | 'companyId' | 'creadoEn' | 'actualizadoEn'>,
  /** D37: quien la crea y con qué acción queda en el rastro, dentro de la misma transacción que el alta. */
  rastro?: { userId: string; action: 'CREATE_SUBCUENTA' | 'CREATE_SUBCUENTA_GASTO' },
): Promise<SubcuentaEmpresa> {
  comprobarCuentaBase(data.cuentaBaseCodigo);
  await asegurarCuentaMadre(companyId, data.cuentaBaseCodigo);
  const fila = await crearSubcuentaPersonalizada({
    companyId,
    codigo: data.codigo,
    nombre: data.nombre,
    parentCodigo: data.cuentaBaseCodigo,
    naturaleza: '',
    tipoUso: '',
    notas: data.analitica,
    // D37: el alta, la desactivación (si se crea ya desactivada) y el rastro, en una sola
    // transacción y con una sola fila. La subcuenta acaba de crearse y es propia: desactivarla
    // aquí equivale a actualizarCuenta (que solo protege las del PGC y las de un tercero).
    enTransaccion: async (tx, creada) => {
      const f = data.activa === false ? await tx.chartOfAccounts.update({ where: { id: creada.id }, data: { activo: false } }) : creada;
      if (rastro) {
        await registrarAuditoriaEnTransaccion(tx, { userId: rastro.userId, companyId, action: rastro.action, resourceType: 'SUBCUENTA', resourceId: f.id, after: aSubcuenta(f) });
      }
      return f;
    },
  });
  return aSubcuenta(fila);
}

export async function actualizarSubcuentaEmpresa(
  companyId: string,
  subcuentaId: string,
  data: Partial<Omit<SubcuentaEmpresa, 'id' | 'companyId' | 'creadoEn'>>,
  /** D37: quien la cambia. Con él, el rastro (UPDATE_SUBCUENTA) va en la misma transacción. */
  userId?: string,
): Promise<SubcuentaEmpresa | null> {
  const actual = await buscarPropia(companyId, subcuentaId);
  if (!actual) return null;
  // El codigo ya puede estar en asientos: no se cambia, se desactiva y se crea otra.
  const cambiaCodigo = data.codigo !== undefined && data.codigo !== actual.codigo;
  const cambiaMadre = data.cuentaBaseCodigo !== undefined && data.cuentaBaseCodigo !== actual.parentCodigo;
  if (cambiaCodigo || cambiaMadre) {
    throw badRequest('El código de una subcuenta no se puede cambiar: desactívala y crea otra.');
  }
  const datos: { nombre?: string; activo?: boolean; notas?: string } = {};
  if (data.nombre !== undefined) datos.nombre = data.nombre;
  if (data.activa !== undefined) datos.activo = data.activa;
  if (data.analitica !== undefined) datos.notas = data.analitica;
  const rastro = (tx: TransaccionBD, f: ChartOfAccounts) =>
    registrarAuditoriaEnTransaccion(tx, { userId: userId!, companyId, action: 'UPDATE_SUBCUENTA', resourceType: 'SUBCUENTA', resourceId: f.id, after: aSubcuenta(f) });
  if (Object.keys(datos).length === 0) {
    // Nada que cambiar: la fila de rastro se sigue dejando, como hacía el controlador.
    if (userId) await prisma.$transaction((tx) => rastro(tx, actual));
    return aSubcuenta(actual);
  }
  return aSubcuenta(await actualizarCuenta(subcuentaId, companyId, datos, userId ? rastro : undefined));
}

/** userId (D37): quien la desactiva. Con él, el rastro (DESACTIVAR_SUBCUENTA) va en la misma transacción. */
export async function desactivarSubcuentaEmpresa(companyId: string, subcuentaId: string, userId?: string): Promise<boolean> {
  const actual = await buscarPropia(companyId, subcuentaId);
  if (!actual) return false;
  await actualizarCuenta(
    subcuentaId,
    companyId,
    { activo: false },
    userId ? (tx) => registrarAuditoriaEnTransaccion(tx, { userId, companyId, action: 'DESACTIVAR_SUBCUENTA', resourceType: 'SUBCUENTA', resourceId: subcuentaId }) : undefined,
  );
  return true;
}

/** Otra alta se ha quedado el mismo codigo: clave unica de Prisma o el aviso de crearSubcuentaPersonalizada. */
const esCodigoRepetido = (err: unknown): boolean => {
  const e = err as { code?: string; statusCode?: number; message?: string };
  return e?.code === 'P2002' || (e?.statusCode === 400 && /ya existe/.test(e.message ?? ''));
};

/**
 * Alta rapida de una subcuenta de GASTO para concretar mejor el gasto (ej.
 * '6270001 Luz oficina', '6270002 Luz almacen'). Valida que la cuenta base es de
 * tipo 'gasto' y genera un codigo correlativo a partir del codigo base.
 *
 * @param cuentaBaseCodigo cuenta base PGC de gasto (ej. '627', '628', '629').
 * @param nombre           descripcion de la subcuenta.
 * @param sufijoOpcional   si se aporta y es numerico, fija el correlativo; si no,
 *                         se usa el siguiente libre.
 */
export async function crearSubcuentaGastoEmpresa(
  companyId: string,
  cuentaBaseCodigo: string,
  nombre: string,
  sufijoOpcional?: string,
  /** D37: quien la crea. Con él, el rastro (CREATE_SUBCUENTA_GASTO) va en la misma transacción. */
  userId?: string,
): Promise<SubcuentaEmpresa> {
  const base = comprobarCuentaBase(cuentaBaseCodigo);
  if (base.tipo !== 'gasto') throw badRequest(`La cuenta '${cuentaBaseCodigo}' no es de tipo gasto (es '${base.tipo}').`);
  await asegurarCuentaMadre(companyId, cuentaBaseCodigo);

  const digitos = Math.max(1, LONG_SUBCUENTA_GASTO - cuentaBaseCodigo.length);
  const formar = (n: number | string): string =>
    (cuentaBaseCodigo + String(n).padStart(digitos, '0')).slice(0, LONG_SUBCUENTA_GASTO);

  // Dos altas a la vez pueden elegir el mismo codigo: la segunda choca con la
  // clave unica (companyId, codigo) y prueba con el siguiente.
  for (let intento = 0; intento < 5; intento++) {
    const filas = await prisma.chartOfAccounts.findMany({
      where: { companyId, codigo: { startsWith: cuentaBaseCodigo } },
      select: { codigo: true },
    });
    const ocupados = new Set(filas.map((f) => f.codigo));
    const correlativos = filas
      .filter((f) => f.codigo.length === LONG_SUBCUENTA_GASTO)
      .map((f) => Number(f.codigo.slice(cuentaBaseCodigo.length)))
      .filter((n) => Number.isFinite(n));
    let siguiente = (correlativos.length ? Math.max(...correlativos) : 0) + 1;
    let codigo = sufijoOpcional && /^\d+$/.test(sufijoOpcional) ? formar(sufijoOpcional) : formar(siguiente);
    // Ocupado: el siguiente libre desde el correlativo mas alto.
    while (ocupados.has(codigo)) {
      if (siguiente >= 10 ** digitos) throw badRequest(`No quedan códigos libres bajo la ${cuentaBaseCodigo}.`);
      codigo = formar(siguiente++);
    }
    try {
      return await crearSubcuentaEmpresa(companyId, { codigo, nombre, cuentaBaseCodigo, activa: true }, userId ? { userId, action: 'CREATE_SUBCUENTA_GASTO' } : undefined);
    } catch (err) {
      if (!esCodigoRepetido(err)) throw err;
    }
  }
  throw badRequest('No se ha podido reservar un código libre para la subcuenta. Vuelve a intentarlo.');
}

// INTEGRACION FUTURA con contabilidadReglas.service:
// - El motor de asientos resolvera ventas/compras/IVA/tesoreria contra estas
//   subcuentas (validando que existe y esta activa) en vez de codigos fijos.
