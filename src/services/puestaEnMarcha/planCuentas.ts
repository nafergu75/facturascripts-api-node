import { randomUUID } from 'crypto';
import { prisma } from '../../config/database';
import { PGC_BASE } from '../../domain/pgc-model';
import { cadenaOficial } from '../../domain/pgc-oficial';
import { asegurarPlanContableEmpresa } from '../chart-of-accounts.service';
import type { Tx } from './asientosEnBloque';

/**
 * Cuentas que trae un fichero y que no estan en el plan de la empresa: se dan
 * de alta como subcuentas propias colgando de su cuenta del PGC (la de codigo
 * mas largo que sea prefijo suyo: 4300000001 -> 430).
 */

interface InfoCuenta {
  nombre: string;
}

export interface CuentaNueva {
  codigo: string;
  nombre: string;
  padre: string;
  /** Subgrupo o cuenta del cuadro oficial del PGC que faltaba en el plan: se crea como cuenta base, con su naturaleza. */
  oficial?: { naturaleza: string };
}

export interface AnalisisCuentas {
  /** Nombre en el plan (o el del fichero si es nueva), por codigo. */
  nombres: Map<string, string>;
  nuevas: CuentaNueva[];
  errores: string[];
}

/** Plan de la empresa mas el PGC base (por si aun no se ha copiado a la empresa). */
async function cargarPlan(companyId: string): Promise<Map<string, InfoCuenta>> {
  const plan = new Map<string, InfoCuenta>();
  for (const n of PGC_BASE) plan.set(n.code, { nombre: n.name });
  if (typeof (prisma as { chartOfAccounts?: { findMany?: unknown } }).chartOfAccounts?.findMany === 'function') {
    const filas = await prisma.chartOfAccounts.findMany({ where: { companyId }, select: { codigo: true, nombre: true } });
    for (const f of filas) plan.set(f.codigo, { nombre: f.nombre });
  }
  return plan;
}

/** Cuenta del plan de la que cuelga un codigo nuevo (prefijo mas largo, minimo 3 digitos). */
function buscarPadre(codigo: string, plan: Map<string, InfoCuenta>): string | null {
  for (let l = codigo.length - 1; l >= 3; l--) {
    const p = codigo.slice(0, l);
    if (plan.has(p)) return p;
  }
  return null;
}

export async function analizarCuentas(companyId: string, cuentas: Array<{ codigo: string; nombre: string }>): Promise<AnalisisCuentas> {
  const plan = await cargarPlan(companyId);
  const nombres = new Map<string, string>();
  const nuevas: CuentaNueva[] = [];
  const errores: string[] = [];
  const vistas = new Set<string>();
  for (const c of cuentas) {
    if (vistas.has(c.codigo)) continue;
    vistas.add(c.codigo);
    const enPlan = plan.get(c.codigo);
    if (enPlan) {
      nombres.set(c.codigo, c.nombre || enPlan.nombre);
      continue;
    }
    if (!/^[1-7]/.test(c.codigo)) {
      errores.push(`La cuenta ${c.codigo} es de los grupos 8 o 9 (o no es del PGC): no se puede importar en el balance ni en la cuenta de resultados.`);
      continue;
    }
    let padre = buscarPadre(c.codigo, plan);
    if (!padre) {
      // El plan base es corto: si la cuenta de 3 digitos es del PGC oficial (217, 281...), se da de alta con ella.
      const cadena = cadenaOficial(c.codigo, (x) => plan.has(x));
      if (!cadena) {
        errores.push(`La cuenta ${c.codigo} no encaja en el Plan General Contable: la ${c.codigo.slice(0, 3)} no es una cuenta del PGC. Corrígela en el fichero.`);
        continue;
      }
      for (const e of cadena) {
        plan.set(e.codigo, { nombre: e.nombre });
        nuevas.push({ codigo: e.codigo, nombre: e.nombre, padre: e.padre, oficial: { naturaleza: e.naturaleza } });
      }
      if (c.codigo.length === 3) {
        nombres.set(c.codigo, c.nombre || plan.get(c.codigo)!.nombre);
        continue;
      }
      padre = c.codigo.slice(0, 3);
    }
    const nombre = c.nombre || `${plan.get(padre)!.nombre} (${c.codigo})`;
    nombres.set(c.codigo, nombre);
    nuevas.push({ codigo: c.codigo, nombre, padre });
  }
  return { nombres, nuevas, errores };
}

/** Copia el PGC a la empresa si hace falta (fuera de la transaccion: es idempotente). */
export async function prepararPlanEmpresa(companyId: string): Promise<void> {
  await asegurarPlanContableEmpresa(companyId);
}

const NOTA_IMPORTACION = 'Creada al importar datos de otro programa (puesta en marcha).';

/**
 * Da de alta las cuentas nuevas dentro de la transaccion, de menor a mayor
 * longitud: una madre que va en la misma tanda (28 -> 281 -> 2817) ya existe
 * cuando le toca a la hija.
 */
export async function crearCuentasNuevas(tx: Tx, companyId: string, nuevas: CuentaNueva[]): Promise<number> {
  if (nuevas.length === 0) return 0;
  const madres = new Map(
    (await tx.chartOfAccounts.findMany({ where: { companyId, codigo: { in: [...new Set(nuevas.map((n) => n.padre))] } } })).map((m) => [m.codigo, m]),
  );
  const yaEstan = new Set(
    (await tx.chartOfAccounts.findMany({ where: { companyId, codigo: { in: nuevas.map((n) => n.codigo) } }, select: { codigo: true } })).map((c) => c.codigo),
  );
  const porLongitud = new Map<number, CuentaNueva[]>();
  for (const n of nuevas) {
    if (yaEstan.has(n.codigo)) continue;
    yaEstan.add(n.codigo); // repetida en la misma tanda
    if (!porLongitud.has(n.codigo.length)) porLongitud.set(n.codigo.length, []);
    porLongitud.get(n.codigo.length)!.push(n);
  }
  let creadas = 0;
  for (const l of [...porLongitud.keys()].sort((a, b) => a - b)) {
    const data = [];
    for (const n of porLongitud.get(l)!) {
      const m = madres.get(n.padre);
      if (!m) continue; // la madre deberia existir tras prepararPlanEmpresa
      const fila = {
        id: randomUUID(),
        companyId,
        codigo: n.codigo,
        nombre: n.nombre.slice(0, 190),
        grupo: m.grupo,
        nivel: m.nivel + 1,
        naturaleza: n.oficial?.naturaleza ?? m.naturaleza,
        tipoUso: m.tipoUso,
        esBasePGC: !!n.oficial,
        esPersonalizadaEmpresa: !n.oficial,
        parentId: m.id,
        parentCodigo: m.codigo,
        notas: n.oficial ? null : NOTA_IMPORTACION,
      };
      data.push(fila);
      madres.set(fila.codigo, { ...m, ...fila });
    }
    if (data.length) {
      await tx.chartOfAccounts.createMany({ data });
      creadas += data.length;
    }
  }
  return creadas;
}

/**
 * Deja en el plan las cuentas pedidas. Si falta su cuenta de 3 digitos (o su
 * subgrupo) y es del PGC oficial, la crea con su nombre y naturaleza; despues la
 * subcuenta, colgando de ella. Las que ya estan no se tocan. `imposibles`: las
 * que no encajan (su cuenta de 3 digitos no es del PGC).
 * Antes, fuera de la transaccion: prepararPlanEmpresa(companyId).
 */
export async function asegurarCuentasDelPgc(
  tx: Tx,
  companyId: string,
  pedir: Array<{ codigo: string; nombre?: string }>,
): Promise<{ creadas: number; imposibles: string[] }> {
  const pedidas = new Map<string, string | undefined>();
  for (const p of pedir) if (p.codigo && !pedidas.has(p.codigo)) pedidas.set(p.codigo, p.nombre);
  if (pedidas.size === 0) return { creadas: 0, imposibles: [] };
  const prefijos = new Set<string>();
  for (const codigo of pedidas.keys()) for (let l = 1; l <= codigo.length; l++) prefijos.add(codigo.slice(0, l));
  const enPlan = new Map(
    (await tx.chartOfAccounts.findMany({ where: { companyId, codigo: { in: [...prefijos] } }, select: { codigo: true, nombre: true } })).map((c) => [c.codigo, c.nombre]),
  );
  const nuevas: CuentaNueva[] = [];
  const imposibles: string[] = [];
  for (const [codigo, nombre] of pedidas) {
    if (enPlan.has(codigo)) continue;
    let madre: string | null = null;
    for (let l = codigo.length - 1; l >= 3 && !madre; l--) if (enPlan.has(codigo.slice(0, l))) madre = codigo.slice(0, l);
    if (!madre) {
      const cadena = cadenaOficial(codigo, (x) => enPlan.has(x));
      if (!cadena) {
        imposibles.push(codigo);
        continue;
      }
      for (const e of cadena) {
        enPlan.set(e.codigo, e.nombre);
        nuevas.push({ codigo: e.codigo, nombre: e.nombre, padre: e.padre, oficial: { naturaleza: e.naturaleza } });
      }
      madre = codigo.slice(0, 3);
    }
    if (codigo.length > 3) {
      const n = nombre || `${enPlan.get(madre)} (${codigo})`;
      nuevas.push({ codigo, nombre: n, padre: madre });
      enPlan.set(codigo, n);
    }
  }
  return { creadas: await crearCuentasNuevas(tx, companyId, nuevas), imposibles };
}
