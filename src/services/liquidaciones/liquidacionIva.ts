/**
 * MC-01: asiento de liquidación del IVA de un periodo del 303.
 *
 * Salda el movimiento del periodo de las 477 (repercutido) y 472 (soportado) y
 * lleva la diferencia a Hacienda:
 *   - a ingresar: Haber 4750;
 *   - a compensar: Debe 4700 (crédito para periodos siguientes);
 *   - a devolver: Debe 4709;
 *   - cuotas de periodos anteriores aplicadas ahora ([78]): Haber 4700.
 *
 * Los importes de 472/477 salen de la contabilidad (movimiento del periodo,
 * no saldo: así cada periodo se liquida solo). El reparto, de las casillas del
 * 303 presentado ([78] y el tipo de declaración). Si la contabilidad no
 * coincide con la casilla [46] se bloquea, salvo que el usuario acepte apuntar
 * lo de la contabilidad.
 *
 * Un asiento por periodo (invoiceType LIQUIDACION_IVA, invoiceId «303-2027-1T»).
 * Anularlo lo deja REVERSED, o hace un contraasiento si su periodo ya no está
 * abierto; después se puede volver a liquidar.
 */
import { prisma } from '../../config/database';
import { badRequest, conflict } from '../../utils/http-errors';
import { aCentimos } from '../../utils/money';
import { registrarAuditoriaEnTransaccion } from '../auditoria.service';
import { calcularBorrador303, periodo303De, periodoFiscalDe } from '../impuestosModulo.service';
import { bloquearYComprobarFechaAbierta, comprobarFechaAbierta, prepararBloqueoFecha } from '../periodos.service';
import { prepararPlanEmpresa } from '../puestaEnMarcha/planCuentas';
import { conReintento, fechaAnulacionPara, OPCIONES_TX, revertirAsiento, validarFecha } from '../nominas/tesoreria';
import {
  asientoVinculado,
  cuentaDe,
  eur,
  grabarAsientoFiscal,
  limpiarLineas,
  mismasLineas,
  movimientosPorCuenta,
  saldoPrefijo,
  saldosA,
  TIPO_LIQUIDACION_IVA,
  TIPO_LIQUIDACION_IVA_ANULADA,
  type LineaLiq,
} from './comun';

const NOMBRE_477 = 'Hacienda Pública, IVA repercutido';
const NOMBRE_472 = 'Hacienda Pública, IVA soportado';
const NOMBRE_4700 = 'Hacienda Pública, deudora por IVA';
const NOMBRE_4750 = 'Hacienda Pública, acreedora por IVA';
const NOMBRE_4709 = 'Hacienda Pública, deudora por devolución de impuestos';
const EXCLUIR = [TIPO_LIQUIDACION_IVA, TIPO_LIQUIDACION_IVA_ANULADA];

const clave = (ejercicio: number, periodo: string) => `303-${ejercicio}-${periodo}`;
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
/** «del 1T de 2027» o «de marzo de 2027». */
const delPeriodo = (ejercicio: number, p: string) => (/^\d{2}$/.test(p) ? `de ${MESES[Number(p) - 1]} de ${ejercicio}` : `del ${p} de ${ejercicio}`);
export const conceptoLiquidacionIva = (ejercicio: number, periodo: string) => `Liquidación del IVA ${delPeriodo(ejercicio, periodo)} (modelo 303)`;

/** El mismo periodo, y su trimestre si es un mes o sus tres meses si es un trimestre. */
function periodosSolapados(periodo: string): string[] {
  const t = /^([1-4])T$/.exec(periodo);
  if (t) return [periodo, ...[1, 2, 3].map((i) => String((Number(t[1]) - 1) * 3 + i).padStart(2, '0'))];
  return [periodo, `${Math.ceil(Number(periodo) / 3)}T`];
}

export interface CuentasLiquidacionIva {
  c4700: string;
  c4750: string;
  c4709: string;
}

/**
 * Las líneas del asiento (céntimos). mov477 y mov472: debe − haber del
 * periodo de cada subcuenta. c78: cuotas de periodos anteriores aplicadas
 * ahora. La suma del Debe es siempre igual a la del Haber.
 */
export function lineasLiquidacionIva(e: { mov477: Map<string, number>; mov472: Map<string, number>; c78: number; devolucion: boolean; cuentas: CuentasLiquidacionIva }): LineaLiq[] {
  const lineas: LineaLiq[] = [];
  let repercutido = 0;
  let soportado = 0;
  for (const [cuenta, mov] of [...e.mov477].sort()) {
    const s = -mov;
    repercutido += s;
    lineas.push({ cuenta, nombre: NOMBRE_477, debe: s > 0 ? s : 0, haber: s < 0 ? -s : 0 });
  }
  for (const [cuenta, mov] of [...e.mov472].sort()) {
    soportado += mov;
    lineas.push({ cuenta, nombre: NOMBRE_472, debe: mov < 0 ? -mov : 0, haber: mov > 0 ? mov : 0 });
  }
  const r = repercutido - soportado;
  const c78 = Math.max(0, e.c78);
  const a = e.devolucion ? c78 : Math.min(c78, Math.max(r, 0));
  if (a > 0) lineas.push({ cuenta: e.cuentas.c4700, nombre: NOMBRE_4700, debe: 0, haber: a });
  const t = r - a;
  if (t > 0) lineas.push({ cuenta: e.cuentas.c4750, nombre: NOMBRE_4750, debe: 0, haber: t });
  else if (t < 0) {
    const devolver = e.devolucion;
    lineas.push({ cuenta: devolver ? e.cuentas.c4709 : e.cuentas.c4700, nombre: devolver ? NOMBRE_4709 : NOMBRE_4700, debe: -t, haber: 0 });
  }
  return limpiarLineas(lineas);
}

interface CalculoLiquidacion {
  ejercicio: number;
  periodo: string;
  fechaInicio: string;
  fechaFin: string;
  presentado: boolean;
  lineas: LineaLiq[];
  repercutido: number;
  soportado: number;
  resultadoContable: number;
  resultado303: number;
  c78: number;
  asiento: Awaited<ReturnType<typeof asientoVinculado>>;
}

async function calcular(companyId: string, ejercicio: number, periodoEntrada: unknown): Promise<CalculoLiquidacion> {
  const periodo = periodo303De(periodoEntrada);
  const p = periodoFiscalDe({ ejercicio, periodo });
  const [asiento, modelo, mov] = await Promise.all([
    asientoVinculado(prisma, companyId, TIPO_LIQUIDACION_IVA, periodosSolapados(periodo).map((x) => clave(ejercicio, x))),
    prisma.modeloImpuesto.findFirst({ where: { companyId, codigo: '303', ejercicio, periodo, estado: 'presentado' }, select: { id: true } }),
    movimientosPorCuenta(companyId, ['472', '477'], p.fechaInicio, p.fechaFin, EXCLUIR),
  ]);
  const mov477 = new Map([...mov].filter(([c, v]) => c.startsWith('477') && v !== 0));
  const mov472 = new Map([...mov].filter(([c, v]) => c.startsWith('472') && v !== 0));
  let resultado303 = 0;
  let c78 = 0;
  let devolucion = false;
  if (modelo) {
    const { borrador } = await calcularBorrador303(companyId, p);
    resultado303 = aCentimos(Number(borrador.casillas['46'] ?? 0));
    c78 = aCentimos(Number(borrador.casillas['78'] ?? 0));
    devolucion = borrador.tipoDeclaracion === 'D';
  }
  const [c4700, c4750, c4709] = await Promise.all([cuentaDe(companyId, '4700', '4700'), cuentaDe(companyId, '4750', '4750'), cuentaDe(companyId, '4709', '4709')]);
  const lineas = lineasLiquidacionIva({ mov477, mov472, c78, devolucion, cuentas: { c4700, c4750, c4709 } });
  const repercutido = -[...mov477.values()].reduce((s, v) => s + v, 0);
  const soportado = [...mov472.values()].reduce((s, v) => s + v, 0);
  return {
    ejercicio,
    periodo,
    fechaInicio: p.fechaInicio,
    fechaFin: p.fechaFin,
    presentado: !!modelo,
    lineas,
    repercutido,
    soportado,
    resultadoContable: repercutido - soportado,
    resultado303,
    c78: lineas.filter((l) => l.cuenta === c4700).reduce((s, l) => s + l.haber, 0),
    asiento,
  };
}

const euros = (c: number) => c / 100;
const lineasEnEuros = (l: LineaLiq[]) => l.map((x) => ({ ...x, debe: euros(x.debe), haber: euros(x.haber) }));

function textoYaLiquidado(c: CalculoLiquidacion): string {
  const a = c.asiento!;
  const suyo = a.invoiceId.split('-')[2] ?? c.periodo;
  return suyo === c.periodo
    ? `El IVA ${delPeriodo(c.ejercicio, c.periodo)} ya está liquidado (asiento ${a.numero}).`
    : `Ese periodo ya está liquidado con el 303 ${delPeriodo(c.ejercicio, suyo)} (asiento ${a.numero}).`;
}

/** Lo que se apuntaría y lo que lo impide. Solo lee. */
export async function previsualizarLiquidacionIva(companyId: string, ejercicio: number, periodo: unknown) {
  const c = await calcular(companyId, ejercicio, periodo);
  const motivosBloqueo: string[] = [];
  if (!c.presentado) motivosBloqueo.push('Presenta antes el 303 de ese periodo (márcalo como presentado).');
  if (!c.lineas.length) motivosBloqueo.push('No hay IVA apuntado en la 472 ni en la 477 en ese periodo.');
  const diferencia = c.resultadoContable - c.resultado303;
  if (c.presentado && diferencia !== 0) {
    motivosBloqueo.push(
      `La contabilidad da ${eur(c.resultadoContable)} y la casilla [46] del 303, ${eur(c.resultado303)}. Revisa asientos de facturas en borrador, rectificativas imputadas al periodo de la original y apuntes sueltos a la 472 o la 477.`,
    );
  }
  // Recalculado sin el propio asiento (su tipo queda fuera del movimiento): si no coincide, algo cambió después.
  const descuadrado = !!c.asiento && !mismasLineas(c.asiento.lineas, c.lineas);
  return {
    ejercicio: c.ejercicio,
    periodo: c.periodo,
    fechaPorDefecto: c.fechaFin,
    presentado: c.presentado,
    lineas: lineasEnEuros(c.lineas),
    repercutido: euros(c.repercutido),
    soportado: euros(c.soportado),
    resultadoContable: euros(c.resultadoContable),
    resultado303: euros(c.resultado303),
    diferencia: euros(diferencia),
    motivosBloqueo: c.asiento ? [textoYaLiquidado(c)] : motivosBloqueo,
    asiento: c.asiento ? { asientoId: c.asiento.asientoId, numero: c.asiento.numero, fecha: c.asiento.fecha } : null,
    descuadrado,
  };
}

/** Apunta la liquidación del IVA de un periodo del 303 presentado. */
export async function liquidarIva(
  companyId: string,
  ejercicio: number,
  periodoEntrada: unknown,
  opciones: { fecha?: string | null; userId?: string; aceptarDiferencias?: boolean } = {},
) {
  const c = await calcular(companyId, ejercicio, periodoEntrada);
  if (c.asiento) throw conflict(textoYaLiquidado(c), { motivo: 'ya_liquidado', asientoId: c.asiento.asientoId });
  if (!c.presentado) throw conflict(`Presenta antes el 303 ${delPeriodo(ejercicio, c.periodo)}: la liquidación se apunta con el modelo presentado.`, { motivo: 'sin_presentar' });
  if (!c.lineas.length) throw conflict(`No hay IVA apuntado en la 472 ni en la 477 ${delPeriodo(ejercicio, c.periodo)}: no hay nada que liquidar.`, { motivo: 'sin_movimientos' });
  const diferencia = c.resultadoContable - c.resultado303;
  if (diferencia !== 0 && !opciones.aceptarDiferencias) {
    throw conflict(
      `La contabilidad no cuadra con el 303 ${delPeriodo(ejercicio, c.periodo)}: la 477 menos la 472 da ${eur(c.resultadoContable)} y la casilla [46], ${eur(c.resultado303)}. Suele deberse a asientos de facturas en borrador, a rectificativas imputadas al periodo de la original o a apuntes sueltos a la 472 o la 477. Corrígelo o apunta lo de la contabilidad.`,
      { motivo: 'descuadre_303', contabilidad: euros(c.resultadoContable), modelo: euros(c.resultado303), diferencia: euros(diferencia) },
    );
  }
  const fecha = opciones.fecha ? validarFecha(opciones.fecha) : c.fechaFin;
  if (fecha < c.fechaInicio) throw badRequest(`La fecha del asiento no puede ser anterior al periodo (${c.fechaInicio.split('-').reverse().join('/')}).`, { campo: 'fecha' });
  if (c.c78 > 0 && !opciones.aceptarDiferencias) {
    const saldo4700 = saldoPrefijo(await saldosA(companyId, fecha), '4700');
    if (c.c78 > saldo4700) {
      throw conflict(
        `El 303 aplica ${eur(c.c78)} de cuotas de periodos anteriores y la 4700 solo tiene ${eur(Math.max(0, saldo4700))} a favor: liquida antes el periodo anterior.`,
        { motivo: 'sin_saldo_4700', aplicado: euros(c.c78), saldo4700: euros(saldo4700) },
      );
    }
  }
  await comprobarFechaAbierta(companyId, fecha, 'apuntar la liquidación del IVA');
  await prepararBloqueoFecha(companyId, fecha);
  await prepararPlanEmpresa(companyId);

  const asiento = await conReintento(() =>
    prisma.$transaction(async (tx) => {
      // B9-2-02: la fecha se comprobo arriba, fuera de la transaccion. Otra vez aqui, con el
      // ejercicio y el mes bloqueados: si los cerraron o bloquearon entretanto, no se graba.
      await bloquearYComprobarFechaAbierta(tx, companyId, fecha, 'apuntar la liquidación del IVA');
      // Dos peticiones a la vez: se vuelve a mirar dentro de la transacción.
      const otro = await asientoVinculado(tx, companyId, TIPO_LIQUIDACION_IVA, periodosSolapados(c.periodo).map((x) => clave(ejercicio, x)));
      if (otro) throw conflict(`El IVA ${delPeriodo(ejercicio, c.periodo)} ya está liquidado (asiento ${otro.numero}).`, { motivo: 'ya_liquidado', asientoId: otro.asientoId });
      const creado = await grabarAsientoFiscal(tx, companyId, {
        fecha,
        concepto: conceptoLiquidacionIva(ejercicio, c.periodo),
        lineas: c.lineas,
        invoiceType: TIPO_LIQUIDACION_IVA,
        invoiceId: clave(ejercicio, c.periodo),
        referencia: `303 ${c.periodo}/${ejercicio}`,
      });
      // D37: el rastro, en la misma transacción: o quedan el asiento y su fila, o ninguno de los dos.
      await registrarAuditoriaEnTransaccion(tx, {
        userId: opciones.userId ?? 'SYSTEM',
        companyId,
        action: 'LIQUIDACION_IVA',
        resourceType: 'JournalEntry',
        resourceId: creado.asientoId,
        meta: {
          ejercicio,
          periodo: c.periodo,
          repercutido: euros(c.repercutido),
          soportado: euros(c.soportado),
          resultadoContable: euros(c.resultadoContable),
          resultado303: euros(c.resultado303),
          diferencia: euros(diferencia),
        },
      });
      return creado;
    }, OPCIONES_TX),
  );
  return { ejercicio, periodo: c.periodo, fecha, lineas: lineasEnEuros(c.lineas), asiento: { ...asiento, fecha } };
}

/** Anula la liquidación de un periodo (REVERSED, o contraasiento si su periodo ya no está abierto). */
export async function anularLiquidacionIva(companyId: string, ejercicio: number, periodoEntrada: unknown, opciones: { fecha?: string | null; userId?: string; motivo?: string | null } = {}) {
  const periodo = periodo303De(periodoEntrada);
  const a = await asientoVinculado(prisma, companyId, TIPO_LIQUIDACION_IVA, [clave(ejercicio, periodo)]);
  if (!a) throw conflict(`El IVA ${delPeriodo(ejercicio, periodo)} no está liquidado.`, { motivo: 'sin_liquidacion' });
  const { abiertos, fechaAnulacion } = await fechaAnulacionPara(companyId, [a.fecha], opciones.fecha ?? undefined);
  const abierto = abiertos.get(a.fecha) ?? true;
  // B9-2-02: la fecha en la que se va a tocar el diario (la del asiento si su mes sigue abierto;
  // si no, la del contraasiento) se comprueba otra vez dentro, bloqueada. Si entretanto
  // bloquearon el mes o cerraron el ejercicio, no se anula nada: al repetir sale el contraasiento.
  const fechaDelCambio = abierto ? a.fecha : fechaAnulacion;
  await prepararBloqueoFecha(companyId, fechaDelCambio);
  return conReintento(() =>
    prisma.$transaction(async (tx) => {
      await bloquearYComprobarFechaAbierta(tx, companyId, fechaDelCambio, 'anular la liquidación del IVA');
      const rev = await revertirAsiento(tx, companyId, a.asientoId, {
        abierto,
        fechaAnulacion,
        origen: 'AJUSTE_MANUAL',
        invoiceType: TIPO_LIQUIDACION_IVA_ANULADA,
        invoiceId: clave(ejercicio, periodo),
        userId: opciones.userId ?? 'SYSTEM',
        motivo: opciones.motivo?.trim() || `Anulación de la liquidación del IVA ${delPeriodo(ejercicio, periodo)}`,
      });
      // Con contraasiento el original sigue POSTED: deja de contar como liquidación del periodo.
      if (rev.contraasiento) await tx.journalEntry.update({ where: { id: a.asientoId }, data: { invoiceType: TIPO_LIQUIDACION_IVA_ANULADA } });
      // D37: el rastro, en la misma transacción: o quedan la anulación y su fila, o ninguna de las dos.
      // Si otra anulación llegó antes, revertirAsiento no ha tocado nada: sin cambio, no hay fila.
      if (rev.revertido || rev.contraasiento) {
        await registrarAuditoriaEnTransaccion(tx, {
          userId: opciones.userId ?? 'SYSTEM',
          companyId,
          action: 'ANULAR_LIQUIDACION_IVA',
          resourceType: 'JournalEntry',
          resourceId: a.asientoId,
          meta: { ejercicio, periodo },
        });
      }
      return rev;
    }, OPCIONES_TX),
  );
}

/** Periodos del 303 de un año presentados y sin liquidar (para el aviso del cierre). */
export async function periodos303SinLiquidar(companyId: string, ejercicio: number): Promise<string[]> {
  const [presentados, liquidados] = await Promise.all([
    prisma.modeloImpuesto.findMany({ where: { companyId, codigo: '303', ejercicio, estado: 'presentado' }, select: { periodo: true } }),
    prisma.journalEntry.findMany({
      where: { companyId, invoiceType: TIPO_LIQUIDACION_IVA, invoiceId: { startsWith: `303-${ejercicio}-` }, estado: { not: 'REVERSED' } },
      select: { invoiceId: true },
    }),
  ]);
  const hechos = new Set<string>();
  for (const l of liquidados) for (const p of periodosSolapados((l.invoiceId ?? '').split('-')[2] ?? '')) hechos.add(p);
  return presentados
    .map((p) => p.periodo)
    .filter((p) => !hechos.has(p))
    .sort();
}
