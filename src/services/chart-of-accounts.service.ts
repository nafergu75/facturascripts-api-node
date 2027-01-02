import { badRequest, conflict, notFound } from '../utils/http-errors';
import { randomUUID } from 'crypto';
import type { ChartOfAccounts } from '@prisma/client';
import { prisma, type TransaccionBD } from '../config/database';
import { esClaveRepetida } from '../utils/reintento';
import { PGC_BASE, PgcNode } from '../domain/pgc-model';
import { fichaDeSubcuenta } from './terceros/subcuentas';
import { esSubcuentaDeTercero } from './terceros/numeracion';

/**
 * D37: lo que tiene que ir en la MISMA transacción que la escritura de la cuenta (su
 * rastro de auditoría). Si falla, la cuenta no se crea ni se cambia. Puede devolver la
 * fila tal como la deja (p. ej. si además la desactiva).
 */
export type ConLaCuenta = (tx: TransaccionBD, fila: ChartOfAccounts) => Promise<ChartOfAccounts | void>;

export interface CrearCuentaDTO {
  companyId: string;
  codigo: string;
  nombre: string;
  parentCodigo: string;
  naturaleza: string;
  tipoUso: string;
  notas?: string;
  /** D37: opcional. Sin él, el alta va suelta como siempre (llamadas internas sin actor). */
  enTransaccion?: ConLaCuenta;
}

// --- Plan de cuentas de cada empresa ---
//
// Sale de la misma lista que el plan base (domain/pgc-model.ts, PGC_BASE). Antes
// este fichero tenia una tercera copia, con nombres cambiados (620 "transporte",
// 622 "arrendamiento"...) y sin cuentas que usa el motor contable (473, 4751,
// 628...): contabilizar una factura fallaba con "Cuenta PGC ... no encontrada".

const NIVEL: Record<PgcNode['level'], number> = { group: 1, subgroup: 2, account: 3, subaccount: 4 };

/** Grupos 1-5 van al balance; 6 y 7, a la cuenta de perdidas y ganancias. */
function tipoUsoDe(grupo: number): string {
  return grupo >= 6 ? 'PYG' : 'BALANCE';
}

export interface ResultadoPlanEmpresa {
  creadas: number;
  renombradas: number;
}

/**
 * Deja el plan de cuentas de la empresa al dia con el plan base: crea las cuentas
 * que falten y corrige el nombre de las del PGC que lo tengan distinto. No toca
 * las subcuentas propias de la empresa. Se puede llamar las veces que haga falta.
 *
 * D37: con `enTransaccion` (lo pide un usuario por su ruta) todo va en una transaccion y se
 * llama al final, dentro de ella y solo si algo ha cambiado: ahi va el rastro. Sin el (los
 * procesos internos y los listados), sentencia a sentencia, como siempre.
 */
export async function asegurarPlanContableEmpresa(
  companyId: string,
  versionPGC: string = '2021',
  gruposAIncluir: number[] = [1, 2, 3, 4, 5, 6, 7],
  enTransaccion?: (tx: TransaccionBD, resultado: ResultadoPlanEmpresa) => Promise<void>,
): Promise<ResultadoPlanEmpresa> {
  if (!enTransaccion) return completarPlan(prisma, companyId, versionPGC, gruposAIncluir);
  return prisma.$transaction(async (tx) => {
    const resultado = await completarPlan(tx, companyId, versionPGC, gruposAIncluir);
    if (resultado.creadas || resultado.renombradas) await enTransaccion(tx, resultado);
    return resultado;
  });
}

async function completarPlan(db: TransaccionBD | typeof prisma, companyId: string, versionPGC: string, gruposAIncluir: number[]): Promise<ResultadoPlanEmpresa> {
  const empresa = await db.company.findUnique({ where: { id: companyId }, select: { id: true } });
  if (!empresa) throw badRequest('Empresa no encontrada.');

  // versionPGC es clave ajena a ChartOfAccountsVersion.
  await db.chartOfAccountsVersion.upsert({
    where: { version: versionPGC },
    update: {},
    create: { version: versionPGC, descripcion: `PGC PYMES (RD 1515/2007), revisión ${versionPGC}` },
  });

  const nodos = PGC_BASE.filter((n) => gruposAIncluir.includes(Number(n.code[0])));
  const existentes = await db.chartOfAccounts.findMany({
    where: { companyId, codigo: { in: nodos.map((n) => n.code) } },
    select: { id: true, codigo: true, nombre: true, esBasePGC: true, updatedAt: true },
  });
  const idPorCodigo = new Map(existentes.map((c) => [c.codigo, c.id]));

  // PGC_BASE va ordenado por codigo: el padre siempre aparece antes que el hijo.
  const nuevas = [];
  for (const n of nodos) {
    if (idPorCodigo.has(n.code)) continue;
    const id = randomUUID();
    idPorCodigo.set(n.code, id);
    const grupo = Number(n.code[0]);
    nuevas.push({
      id,
      companyId,
      codigo: n.code,
      nombre: n.name,
      grupo,
      nivel: NIVEL[n.level],
      naturaleza: n.type.toUpperCase(),
      tipoUso: tipoUsoDe(grupo),
      esBasePGC: true,
      esPersonalizadaEmpresa: false,
      versionPGC,
      parentCodigo: n.parentCode ?? null,
      parentId: n.parentCode ? idPorCodigo.get(n.parentCode) ?? null : null,
    });
  }
  let creadas = nuevas.length;
  if (nuevas.length) {
    try {
      await db.chartOfAccounts.createMany({ data: nuevas });
    } catch (e) {
      // Otra petición de la misma empresa lo ha sembrado a la vez: el alta es una sola
      // sentencia, así que de esta llamada no ha entrado ninguna fila y el plan ya está.
      if (!esClaveRepetida(e)) throw e;
      creadas = 0;
    }
  }

  const nombreOficial = new Map(nodos.map((n) => [n.code, n.name]));
  const aRenombrar = existentes.filter((c) => c.esBasePGC && c.nombre !== nombreOficial.get(c.codigo));
  // L4: solo si la cuenta sigue como se ha leído. Si otra petición a la vez ya la ha corregido, esta no
  // cuenta el cambio ni deja otra fila de rastro. Por fecha y no por nombre: la base no distingue mayúsculas.
  let renombradas = 0;
  for (const c of aRenombrar) {
    const { count } = await db.chartOfAccounts.updateMany({ where: { id: c.id, updatedAt: c.updatedAt }, data: { nombre: nombreOficial.get(c.codigo)! } });
    renombradas += count;
  }

  return { creadas, renombradas };
}

/** Alias historico (tests y llamadas antiguas). Ya no falla si el plan existe. */
export const inicializarPlanContableEmpresa = asegurarPlanContableEmpresa;

/**
 * Listar plan contable con filtros.
 */
export async function listarPlanContable(
  companyId: string,
  filtros?: {
    grupo?: number;
    nivel?: number;
    naturaleza?: string;
    soloActivas?: boolean;
  },
) {
  const where: any = { companyId };

  if (filtros?.grupo) where.grupo = filtros.grupo;
  if (filtros?.nivel) where.nivel = filtros.nivel;
  if (filtros?.naturaleza) where.naturaleza = filtros.naturaleza;
  if (filtros?.soloActivas) where.activo = true;

  const cuentas = await prisma.chartOfAccounts.findMany({
    where,
    include: { children: true },
    orderBy: [{ grupo: 'asc' }, { codigo: 'asc' }],
  });

  return cuentas;
}

/**
 * Obtener una cuenta por código.
 */
export async function obtenerCuentaPorCodigo(
  companyId: string,
  codigo: string,
) {
  const cuenta = await prisma.chartOfAccounts.findFirst({
    where: { companyId, codigo },
    include: { children: true },
  });

  if (!cuenta) throw notFound(`Cuenta ${codigo} no encontrada.`);
  return cuenta;
}

/**
 * Crear subcuenta personalizada.
 */
export async function crearSubcuentaPersonalizada(
  dtoEntrada: CrearCuentaDTO,
) {
  const codigo = String(dtoEntrada.codigo ?? '').trim();
  const nombre = String(dtoEntrada.nombre ?? '').trim();
  const parentCodigo = String(dtoEntrada.parentCodigo ?? '').trim();
  if (!codigo || !nombre || !parentCodigo) throw badRequest('codigo, nombre y parentCodigo son obligatorios.');
  // En el PGC una subcuenta amplia el codigo de su cuenta: 6290001 cuelga de 629.
  if (!/^\d+$/.test(codigo) || !codigo.startsWith(parentCodigo) || codigo.length <= parentCodigo.length) {
    throw badRequest(`El código ${codigo} tiene que empezar por ${parentCodigo} y ser más largo (solo dígitos).`);
  }
  // Las subcuentas de clientes (430) y proveedores (400, 410) salen de su ficha:
  // una suelta ocuparia un numero sin tercero. Se decide por el CODIGO y no
  // solo por la madre: 43099999 bajo la 43 o la 4 tambien seria de un cliente.
  // Bajo 4309, 4009, 407, 438... si se puede.
  if (['430', '400', '410'].includes(parentCodigo) || esSubcuentaDeTercero(codigo)) {
    throw conflict(
      codigo.startsWith('430')
        ? 'Las subcuentas de clientes se crean solas al dar de alta el cliente: créalo en Clientes.'
        : 'Las subcuentas de proveedores y acreedores se crean solas al dar de alta el proveedor: créalo en Proveedores.',
      { parentCodigo },
    );
  }
  const dto: CrearCuentaDTO = { ...dtoEntrada, codigo, nombre, parentCodigo };

  // Validar que el padre existe
  const padre = await prisma.chartOfAccounts.findFirst({
    where: { companyId: dto.companyId, codigo: dto.parentCodigo },
  });
  if (!padre) throw badRequest(`Cuenta padre ${dto.parentCodigo} no encontrada.`);

  // Validar que no existe ya
  const existe = await prisma.chartOfAccounts.findFirst({
    where: { companyId: dto.companyId, codigo: dto.codigo },
  });
  if (existe) throw badRequest(`Cuenta ${dto.codigo} ya existe.`);

  // Determinar nivel (padre.nivel + 1)
  const nivel = padre.nivel + 1;

  const data = {
    companyId: dto.companyId,
    codigo: dto.codigo,
    nombre: dto.nombre,
    grupo: padre.grupo,
    nivel,
    naturaleza: dto.naturaleza || padre.naturaleza,
    tipoUso: dto.tipoUso || padre.tipoUso,
    esBasePGC: false,
    esPersonalizadaEmpresa: true,
    parentId: padre.id,
    parentCodigo: padre.codigo,
    notas: dto.notas,
  };
  const enTransaccion = dtoEntrada.enTransaccion;
  if (!enTransaccion) return prisma.chartOfAccounts.create({ data });
  // D37: el alta y lo que la acompaña (su rastro), o todo o nada.
  return prisma.$transaction(async (tx) => {
    const nueva = await tx.chartOfAccounts.create({ data });
    return (await enTransaccion(tx, nueva)) ?? nueva;
  });
}

/**
 * Actualizar cuenta (solo personalizadas).
 */
export async function actualizarCuenta(
  id: string,
  companyId: string,
  datos: { nombre?: string; activo?: boolean; notas?: string },
  /** D37: opcional. Lo que va en la misma transacción que el cambio (su rastro). */
  enTransaccion?: ConLaCuenta,
) {
  const cuenta = await prisma.chartOfAccounts.findFirst({
    where: { id, companyId },
  });

  if (!cuenta) throw notFound('Cuenta no encontrada.');
  // La subcuenta de un cliente o proveedor se cambia desde su ficha (lleva su nombre fiscal).
  const ficha = (await fichaDeSubcuenta(companyId)).get(cuenta.codigo);
  if (ficha) {
    throw conflict(`Esta subcuenta es ${ficha.tipo === 'cliente' ? 'del cliente' : 'del proveedor'} ${ficha.nombre}: cámbiala desde su ficha.`, {
      tipo: ficha.tipo,
      id: ficha.id,
    });
  }
  if (cuenta.esBasePGC && datos.nombre) {
    throw badRequest('No se puede editar el nombre de cuentas del PGC base.');
  }
  // El motor contabiliza en cuentas del PGC (400, 472, 4751...): desactivarlas
  // dejaria de poder contabilizar facturas.
  if (cuenta.esBasePGC && datos.activo === false) {
    throw badRequest('Las cuentas del PGC no se pueden desactivar; sí tus subcuentas propias.');
  }

  // Solo estos campos: antes se guardaba el cuerpo tal cual y se podia cambiar
  // el codigo, la empresa o marcar una cuenta propia como del PGC.
  const data: { nombre?: string; activo?: boolean; notas?: string | null } = {};
  if (datos.nombre !== undefined) {
    const nombre = String(datos.nombre).trim();
    if (!nombre) throw badRequest('El nombre no puede quedar vacío.');
    data.nombre = nombre;
  }
  if (datos.activo !== undefined) data.activo = Boolean(datos.activo);
  if (datos.notas !== undefined) data.notas = datos.notas ? String(datos.notas) : null;
  if (Object.keys(data).length === 0) throw badRequest('Nada que actualizar (nombre, activo o notas).');

  if (!enTransaccion) return prisma.chartOfAccounts.update({ where: { id }, data });
  // D37: el cambio y lo que lo acompaña (su rastro), o todo o nada.
  return prisma.$transaction(async (tx) => {
    const actualizada = await tx.chartOfAccounts.update({ where: { id }, data });
    return (await enTransaccion(tx, actualizada)) ?? actualizada;
  });
}

/**
 * Obtener estructura jerárquica completa (árbol).
 */
export async function obtenerArbolPlanContable(
  companyId: string,
  grupoFilro?: number,
) {
  const grupos = await prisma.chartOfAccounts.findMany({
    where: {
      companyId,
      nivel: 1,
      ...(grupoFilro && { grupo: grupoFilro }),
    },
    include: {
      children: {
        include: {
          children: {
            include: {
              children: true,
            },
          },
        },
      },
    },
    orderBy: { codigo: 'asc' },
  });

  return grupos;
}

export const chartOfAccountsService = {
  inicializarPlanContableEmpresa,
  asegurarPlanContableEmpresa,
  listarPlanContable,
  obtenerCuentaPorCodigo,
  crearSubcuentaPersonalizada,
  actualizarCuenta,
  obtenerArbolPlanContable,
};
