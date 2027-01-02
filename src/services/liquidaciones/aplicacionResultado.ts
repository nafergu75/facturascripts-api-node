/**
 * MC-01: asiento de aplicación del resultado del ejercicio N, en N+1, con lo
 * que acuerde la junta:
 *
 *   beneficio: Debe 129 / Haber 112 (reserva legal), 113 (voluntarias),
 *              526 (dividendo a pagar), 121 (compensa pérdidas) y 120 (remanente);
 *   pérdida:   Debe 121 / Haber 129.
 *
 * Exige N cerrado (o llevado por la gestoría, cuya apertura de N+1 trae la
 * 129). Avisa, con confirmación, de una reserva legal por debajo del mínimo
 * (10 % del beneficio hasta llegar al 20 % del capital, art. 274 LSC) y de
 * dividendos con pérdidas anteriores sin compensar. La retención del
 * dividendo se apunta al pagarlo, con un asiento manual.
 *
 * Un asiento por ejercicio (invoiceType APLICACION_RESULTADO, invoiceId
 * «RESULTADO-2026»). Se anula solo con su mes abierto y sin contraasiento:
 * mientras exista, el cierre de N no se puede deshacer.
 */
import { prisma } from '../../config/database';
import { badRequest, conflict, HttpError } from '../../utils/http-errors';
import { registrarAuditoriaEnTransaccion } from '../auditoria.service';
import { opcionesCalendarioEmpresa } from '../impuestosModulo.service';
import { bloquearYComprobarFechaAbierta, comprobarFechaAbierta, estadoCierreAnio, fechaAbierta, llevanzaExterna, prepararBloqueoFecha } from '../periodos.service';
import { prepararPlanEmpresa } from '../puestaEnMarcha/planCuentas';
import { conReintento, OPCIONES_TX, validarFecha } from '../nominas/tesoreria';
import { asientoVinculado, cuentaDe, eur, grabarAsientoFiscal, limpiarLineas, saldoPrefijo, saldosA, saldosDePrefijo, TIPO_APLICACION_RESULTADO, type LineaLiq } from './comun';

/** Destino del beneficio, en euros. */
export interface DestinoResultado {
  reservaLegal?: number;
  reservasVoluntarias?: number;
  dividendos?: number;
  compensacionPerdidas?: number;
  remanente?: number;
}
type DestinoCent = Required<DestinoResultado>;
const CAMPOS: Array<keyof DestinoResultado> = ['reservaLegal', 'reservasVoluntarias', 'dividendos', 'compensacionPerdidas', 'remanente'];

const NOMBRES = {
  c129: 'Resultado del ejercicio',
  c112: 'Reserva legal',
  c113: 'Reservas voluntarias',
  c526: 'Dividendo activo a pagar',
  c121: 'Resultados negativos de ejercicios anteriores',
  c120: 'Remanente',
};

const clave = (ejercicio: number) => `RESULTADO-${ejercicio}`;
export const conceptoAplicacionResultado = (ejercicio: number) => `Aplicación del resultado de ${ejercicio}`;

/** Mínimo de reserva legal (céntimos): 10 % del beneficio hasta que la reserva llegue al 20 % del capital. */
export function reservaLegalMinima(beneficio: number, capital: number, reserva: number): number {
  return Math.max(0, Math.min(Math.round(beneficio * 0.1), Math.max(0, Math.round(capital * 0.2) - reserva)));
}

/**
 * Líneas del asiento (céntimos). saldos129: saldo deudor de cada 129 (negativo
 * si hay beneficio). Con beneficio, destino reparte su suma; con pérdida, va
 * entera a la 121.
 */
export function lineasAplicacionResultado(e: {
  saldos129: Map<string, number>;
  destino: DestinoCent;
  cuentas: { c112: string; c113: string; c526: string; c121: string; c120: string };
}): LineaLiq[] {
  const lineas: LineaLiq[] = [];
  const b = -[...e.saldos129.values()].reduce((s, v) => s + v, 0);
  for (const [cuenta, s] of [...e.saldos129].sort()) lineas.push({ cuenta, nombre: NOMBRES.c129, debe: s < 0 ? -s : 0, haber: s > 0 ? s : 0 });
  if (b > 0) {
    const d = e.destino;
    lineas.push({ cuenta: e.cuentas.c112, nombre: NOMBRES.c112, debe: 0, haber: d.reservaLegal });
    lineas.push({ cuenta: e.cuentas.c526, nombre: NOMBRES.c526, debe: 0, haber: d.dividendos });
    lineas.push({ cuenta: e.cuentas.c113, nombre: NOMBRES.c113, debe: 0, haber: d.reservasVoluntarias });
    lineas.push({ cuenta: e.cuentas.c121, nombre: NOMBRES.c121, debe: 0, haber: d.compensacionPerdidas });
    lineas.push({ cuenta: e.cuentas.c120, nombre: NOMBRES.c120, debe: 0, haber: d.remanente });
  } else if (b < 0) {
    lineas.push({ cuenta: e.cuentas.c121, nombre: NOMBRES.c121, debe: -b, haber: 0 });
  }
  return limpiarLineas(lineas);
}

function destinoACentimos(d: DestinoResultado | undefined): DestinoCent {
  const r = {} as DestinoCent;
  for (const k of CAMPOS) {
    const v = d?.[k];
    if (v === undefined || v === null || (v as unknown) === '') {
      r[k] = 0;
      continue;
    }
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) {
      throw badRequest('Cada destino es un importe positivo con dos decimales como mucho.', { campo: `destino.${k}` });
    }
    r[k] = Math.round(n * 100);
  }
  return r;
}

const euros = (c: number) => c / 100;
const lineasEnEuros = (l: LineaLiq[]) => l.map((x) => ({ ...x, debe: euros(x.debe), haber: euros(x.haber) }));

async function calcular(companyId: string, ejercicio: number) {
  const asiento = await asientoVinculado(prisma, companyId, TIPO_APLICACION_RESULTADO, [clave(ejercicio)]);
  const saldos = await saldosA(companyId, `${ejercicio + 1}-12-31`, asiento?.asientoId);
  const saldos129 = saldosDePrefijo(saldos, '129');
  const resultado = -saldoPrefijo(saldos, '129');
  const perdidas = Math.max(0, saldoPrefijo(saldos, '121'));
  const capital = Math.max(0, -saldoPrefijo(saldos, '100'));
  const reserva = Math.max(0, -saldoPrefijo(saldos, '112'));
  const minimo = resultado > 0 ? reservaLegalMinima(resultado, capital, reserva) : 0;
  const largo = [...saldos129.keys()].sort((a, b) => b.length - a.length)[0]?.length ?? 3;
  const de = (p: string) => cuentaDe(companyId, p, p.padEnd(largo, '0'));
  const [c112, c113, c526, c121, c120] = await Promise.all([de('112'), de('113'), de('526'), de('121'), de('120')]);
  return { asiento, saldos129, resultado, perdidas, capital, reserva, minimo, cuentas: { c112, c113, c526, c121, c120 } };
}

async function requisitos(companyId: string, ejercicio: number): Promise<string | null> {
  if ((await opcionesCalendarioEmpresa(companyId)).autonomo) return 'persona_fisica';
  const cerrado = (await estadoCierreAnio(companyId, ejercicio)) === 'CERRADO' || (await llevanzaExterna(companyId, ejercicio));
  return cerrado ? null : 'sin_cerrar';
}
const TEXTOS: Record<string, (n: number) => string> = {
  persona_fisica: () => 'Es una persona física: el resultado no se aplica con un acuerdo de la junta.',
  sin_cerrar: (n) => `Cierra antes el ejercicio ${n}: el resultado se aplica con su saldo en la 129 una vez cerrado.`,
};

export async function previsualizarAplicacionResultado(companyId: string, ejercicio: number) {
  const motivosBloqueo: string[] = [];
  const falta = await requisitos(companyId, ejercicio);
  if (falta) motivosBloqueo.push(TEXTOS[falta](ejercicio));
  const c = await calcular(companyId, ejercicio);
  if (c.resultado === 0) motivosBloqueo.push(`No hay resultado de ${ejercicio} en la 129 que aplicar.`);
  if (c.asiento) motivosBloqueo.push(`El resultado de ${ejercicio} ya está aplicado (asiento ${c.asiento.numero}).`);
  const propuesta: DestinoResultado = {};
  if (c.resultado > 0) {
    const rl = Math.min(c.minimo, c.resultado);
    const comp = Math.min(c.resultado - rl, c.perdidas);
    propuesta.reservaLegal = euros(rl);
    propuesta.compensacionPerdidas = euros(comp);
    propuesta.reservasVoluntarias = euros(c.resultado - rl - comp);
    propuesta.dividendos = 0;
    propuesta.remanente = 0;
  }
  return {
    ejercicio,
    resultado: euros(c.resultado),
    perdidasAnteriores: euros(c.perdidas),
    capital: euros(c.capital),
    reservaLegal: euros(c.reserva),
    reservaLegalMinima: euros(c.minimo),
    propuesta,
    avisos: ['La retención del dividendo se apunta al pagarlo (526 contra 572 y 4751), con un asiento manual.'],
    motivosBloqueo,
    asiento: c.asiento ? { asientoId: c.asiento.asientoId, numero: c.asiento.numero, fecha: c.asiento.fecha } : null,
  };
}

export async function aplicarResultado(
  companyId: string,
  ejercicio: number,
  opciones: { fecha?: string | null; destino?: DestinoResultado; userId?: string; confirmar?: boolean },
) {
  const falta = await requisitos(companyId, ejercicio);
  if (falta) throw conflict(TEXTOS[falta](ejercicio), { motivo: falta });
  if (await asientoVinculado(prisma, companyId, TIPO_APLICACION_RESULTADO, [clave(ejercicio)])) {
    throw conflict(`El resultado de ${ejercicio} ya está aplicado.`, { motivo: 'ya_aplicado' });
  }
  if (!opciones.fecha) throw badRequest('Indica la fecha del acuerdo de la junta.', { campo: 'fecha' });
  const fecha = validarFecha(opciones.fecha);
  if (fecha.slice(0, 4) !== String(ejercicio + 1)) throw badRequest(`La aplicación del resultado de ${ejercicio} se apunta en ${ejercicio + 1}.`, { campo: 'fecha' });
  const c = await calcular(companyId, ejercicio);
  if (c.resultado === 0) throw conflict(`No hay resultado de ${ejercicio} en la 129 que aplicar.`, { motivo: 'sin_resultado' });
  const destino = destinoACentimos(opciones.destino);
  const suma = CAMPOS.reduce((s, k) => s + destino[k], 0);
  const avisos: string[] = [];
  if (c.resultado > 0) {
    if (suma !== c.resultado) {
      throw badRequest(`El reparto suma ${eur(suma)} y el resultado es ${eur(c.resultado)}: tienen que coincidir.`, { campo: 'destino', diferencia: euros(c.resultado - suma) });
    }
    if (destino.compensacionPerdidas > c.perdidas) {
      throw badRequest(`Las pérdidas de años anteriores son ${eur(c.perdidas)}: no se pueden compensar más.`, { campo: 'destino.compensacionPerdidas' });
    }
    if (destino.reservaLegal < c.minimo) avisos.push('reserva_legal');
    if (destino.dividendos > 0 && c.perdidas - destino.compensacionPerdidas > 0) avisos.push('dividendos_con_perdidas');
    if (avisos.length && !opciones.confirmar) {
      const aviso = avisos[0];
      throw conflict(
        aviso === 'reserva_legal'
          ? `La reserva legal mínima es ${eur(c.minimo)} (10 % del beneficio hasta llegar al 20 % del capital). Confirma si la junta acordó otra cosa.`
          : 'Se reparten dividendos con pérdidas de años anteriores sin compensar. Confirma si es lo acordado y revísalo con tu asesor.',
        { aviso, minimo: euros(c.minimo) },
      );
    }
  } else if (suma !== 0) {
    throw badRequest(`${ejercicio} cerró con pérdidas: van enteras a la 121 y no se reparten.`, { campo: 'destino' });
  }
  await comprobarFechaAbierta(companyId, fecha, 'apuntar la aplicación del resultado');
  await prepararBloqueoFecha(companyId, fecha);
  await prepararPlanEmpresa(companyId);
  const lineas = lineasAplicacionResultado({ saldos129: c.saldos129, destino, cuentas: c.cuentas });
  const asiento = await conReintento(() =>
    prisma.$transaction(async (tx) => {
      // B9-2-02-R3: la fecha se comprobo arriba, fuera de la transaccion. Otra vez aqui, con el
      // ejercicio y el mes bloqueados: si los cerraron o bloquearon entretanto, no se graba.
      await bloquearYComprobarFechaAbierta(tx, companyId, fecha, 'apuntar la aplicación del resultado');
      if (await asientoVinculado(tx, companyId, TIPO_APLICACION_RESULTADO, [clave(ejercicio)])) {
        throw conflict(`El resultado de ${ejercicio} ya está aplicado.`, { motivo: 'ya_aplicado' });
      }
      const creado = await grabarAsientoFiscal(tx, companyId, {
        fecha,
        concepto: conceptoAplicacionResultado(ejercicio),
        lineas,
        invoiceType: TIPO_APLICACION_RESULTADO,
        invoiceId: clave(ejercicio),
        referencia: `Resultado ${ejercicio}`,
      });
      // D37: el rastro, en la misma transacción: o quedan el asiento y su fila, o ninguno de los dos.
      await registrarAuditoriaEnTransaccion(tx, {
        userId: opciones.userId ?? 'SYSTEM',
        companyId,
        action: 'APLICACION_RESULTADO',
        resourceType: 'JournalEntry',
        resourceId: creado.asientoId,
        meta: { ejercicio, resultado: euros(c.resultado), destino: Object.fromEntries(CAMPOS.map((k) => [k, euros(destino[k])])), confirmado: avisos },
      });
      return creado;
    }, OPCIONES_TX),
  );
  return { ejercicio, fecha, resultado: euros(c.resultado), lineas: lineasEnEuros(lineas), asiento: { ...asiento, fecha } };
}

/** Anula la aplicación (REVERSED, solo con su mes abierto). */
export async function anularAplicacionResultado(companyId: string, ejercicio: number, opciones: { userId?: string } = {}) {
  const a = await asientoVinculado(prisma, companyId, TIPO_APLICACION_RESULTADO, [clave(ejercicio)]);
  if (!a) throw conflict(`El resultado de ${ejercicio} no está aplicado.`, { motivo: 'sin_aplicar' });
  const mesNoAbierto = () =>
    conflict(`El mes del asiento (${a.fecha.slice(5, 7)}/${a.fecha.slice(0, 4)}) no está abierto: desbloquéalo para anularlo.`, { motivo: 'periodo_bloqueado' });
  if (!(await fechaAbierta(companyId, a.fecha))) throw mesNoAbierto();
  await prepararBloqueoFecha(companyId, a.fecha);
  await prisma.$transaction(async (tx) => {
    // B9-2-02-R3: el mes se miro arriba, fuera de la transaccion. Otra vez aqui, con el ejercicio
    // y el mes bloqueados: si los cerraron o bloquearon entretanto, no se anula (el mismo 409).
    await bloquearYComprobarFechaAbierta(tx, companyId, a.fecha).catch((e) => {
      throw e instanceof HttpError ? mesNoAbierto() : e;
    });
    // Condicionado: si otra anulación llegó antes (B9-2-11), esta no anula nada ni deja auditoría.
    const { count } = await tx.journalEntry.updateMany({ where: { id: a.asientoId, companyId, estado: { not: 'REVERSED' } }, data: { estado: 'REVERSED' } });
    if (count === 0) throw conflict(`El resultado de ${ejercicio} no está aplicado.`, { motivo: 'sin_aplicar' });
    // D37: el rastro, en la misma transacción: o quedan la anulación y su fila, o ninguna de las dos.
    await registrarAuditoriaEnTransaccion(tx, {
      userId: opciones.userId ?? 'SYSTEM',
      companyId,
      action: 'ANULAR_APLICACION_RESULTADO',
      resourceType: 'JournalEntry',
      resourceId: a.asientoId,
      meta: { ejercicio },
    });
  });
  return { revertido: a.asientoId, contraasiento: null };
}
