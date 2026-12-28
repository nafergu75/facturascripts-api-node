/**
 * MC-01: asiento del Impuesto sobre Sociedades del ejercicio (gasto por
 * impuesto corriente), a 31/12 y antes del cierre:
 *
 *   Debe 6300 por la cuota líquida [00592] del 200;
 *   Haber 473 por las retenciones y pagos a cuenta (saldo deudor de la 473);
 *   Haber 4752 por lo que queda a pagar, o Debe 4709 si sale a devolver.
 *
 * La cuota sale del borrador del 200 con las opciones de su pantalla (que no
 * se guardan hasta presentarlo). No hay circularidad: el 200 reconstruye el
 * resultado antes de impuestos con la partida 18 (630/633/638).
 *
 * Un asiento por ejercicio (invoiceType IMPUESTO_SOCIEDADES, invoiceId
 * «200-2026-0A»). Se anula solo con el ejercicio y diciembre abiertos, y sin
 * contraasiento: uno en el año siguiente llevaría la 6300 a otro ejercicio.
 * No se apuntan impuestos diferidos ni el crédito por bases negativas (4745).
 */
import { prisma } from '../../config/database';
import { conflict, HttpError } from '../../utils/http-errors';
import { aCentimos } from '../../utils/money';
import { registrarAuditoriaEnTransaccion } from '../auditoria.service';
import { borrador200, type Opciones200 } from '../borradoresAeat.service';
import { opcionesCalendarioEmpresa } from '../impuestosModulo.service';
import { bloquearYComprobarFechaAbierta, comprobarFechaAbierta, estadoCierreAnio, fechaAbierta, prepararBloqueoFecha } from '../periodos.service';
import { prepararPlanEmpresa } from '../puestaEnMarcha/planCuentas';
import { conReintento, OPCIONES_TX } from '../nominas/tesoreria';
import { asientoVinculado, cuentaDe, eur, grabarAsientoFiscal, limpiarLineas, mismasLineas, saldosA, saldosDePrefijo, TIPO_IMPUESTO_SOCIEDADES, type LineaLiq } from './comun';

const NOMBRE_6300 = 'Impuesto corriente';
const NOMBRE_473 = 'Hacienda Pública, retenciones y pagos a cuenta';
const NOMBRE_4752 = 'Hacienda Pública, acreedora por impuesto sobre sociedades';
const NOMBRE_4709 = 'Hacienda Pública, deudora por devolución de impuestos';

const clave = (ejercicio: number) => `200-${ejercicio}-0A`;
export const conceptoImpuestoSociedades = (ejercicio: number) => `Impuesto sobre Sociedades de ${ejercicio}`;

/**
 * Líneas del asiento (céntimos). saldos473: saldo deudor de cada subcuenta 473
 * (las de saldo acreedor no se tocan).
 */
export function lineasImpuestoSociedades(e: { cuota: number; saldos473: Map<string, number>; cuentas: { c6300: string; c4752: string; c4709: string } }): LineaLiq[] {
  const lineas: LineaLiq[] = [];
  const g = Math.max(0, e.cuota);
  if (g > 0) lineas.push({ cuenta: e.cuentas.c6300, nombre: NOMBRE_6300, debe: g, haber: 0 });
  let a = 0;
  for (const [cuenta, s] of [...e.saldos473].sort()) {
    if (s <= 0) continue;
    a += s;
    lineas.push({ cuenta, nombre: NOMBRE_473, debe: 0, haber: s });
  }
  const d = g - a;
  if (d > 0) lineas.push({ cuenta: e.cuentas.c4752, nombre: NOMBRE_4752, debe: 0, haber: d });
  else if (d < 0) lineas.push({ cuenta: e.cuentas.c4709, nombre: NOMBRE_4709, debe: -d, haber: 0 });
  return limpiarLineas(lineas);
}

const euros = (c: number) => c / 100;
const lineasEnEuros = (l: LineaLiq[]) => l.map((x) => ({ ...x, debe: euros(x.debe), haber: euros(x.haber) }));

async function calcular(companyId: string, ejercicio: number, opciones: Opciones200) {
  const fecha = `${ejercicio}-12-31`;
  const asiento = await asientoVinculado(prisma, companyId, TIPO_IMPUESTO_SOCIEDADES, [clave(ejercicio)]);
  const [b, saldos, c6300, c4752, c4709] = await Promise.all([
    borrador200(companyId, ejercicio, opciones),
    saldosA(companyId, fecha, asiento?.asientoId),
    cuentaDe(companyId, '6300', '6300'),
    cuentaDe(companyId, '4752', '4752'),
    cuentaDe(companyId, '4709', '4709'),
  ]);
  const saldos473 = saldosDePrefijo(saldos, '473');
  const cuota = aCentimos(b.liquidacion.cuotaLiquida);
  const lineas = lineasImpuestoSociedades({ cuota, saldos473, cuentas: { c6300, c4752, c4709 } });
  const a = [...saldos473.values()].filter((s) => s > 0).reduce((s, v) => s + v, 0);
  const acreedoras = [...saldos473].filter(([, s]) => s < 0).map(([c]) => c);
  const delModelo = aCentimos(b.liquidacion.retenciones + b.liquidacion.pagosFraccionados);
  const provisional = b.cifraNegociosAnterior?.origen === 'ninguno' && b.liquidacion.tipo.clave !== 'nueva';
  return { fecha, asiento, b, cuota, lineas, a, acreedoras, delModelo, provisional };
}

/** Lo que se apuntaría con esas opciones del 200 y lo que lo impide. Solo lee. */
export async function previsualizarImpuestoSociedades(companyId: string, ejercicio: number, opciones: Opciones200 = {}) {
  const motivosBloqueo: string[] = [];
  if ((await opcionesCalendarioEmpresa(companyId)).autonomo) motivosBloqueo.push('Es una persona física: no presenta el Impuesto sobre Sociedades.');
  if ((await estadoCierreAnio(companyId, ejercicio)) !== 'ABIERTO') motivosBloqueo.push(`El ejercicio ${ejercicio} está cerrado.`);
  const c = await calcular(companyId, ejercicio, opciones);
  const avisos = [
    'No se apuntan impuestos diferidos ni el crédito por bases imponibles negativas (4745): si proceden, hazlo con un asiento manual y revísalo con tu asesor.',
  ];
  if (c.acreedoras.length) avisos.push(`La 473 tiene saldo acreedor en ${c.acreedoras.join(', ')}: no entra en el asiento. Revísalo.`);
  if (c.delModelo !== c.a) avisos.push(`Las retenciones y pagos a cuenta del 200 (${eur(c.delModelo)}) no coinciden con el saldo de la 473 (${eur(c.a)}).`);
  if (c.provisional) motivosBloqueo.push('Indica la cifra de negocios del año anterior: sin ella el tipo de gravamen es provisional.');
  if (c.cuota === 0 && c.a === 0) motivosBloqueo.push('No hay impuesto ni retenciones que apuntar.');
  if (c.asiento) motivosBloqueo.push(`El Impuesto sobre Sociedades de ${ejercicio} ya está apuntado (asiento ${c.asiento.numero}).`);
  return {
    ejercicio,
    fecha: c.fecha,
    cuota: euros(c.cuota),
    tipo: c.b.liquidacion.tipo.descripcion,
    saldo473: euros(c.a),
    lineas: lineasEnEuros(c.lineas),
    avisos,
    motivosBloqueo,
    asiento: c.asiento ? { asientoId: c.asiento.asientoId, numero: c.asiento.numero, fecha: c.asiento.fecha } : null,
    descuadrado: !!c.asiento && !mismasLineas(c.asiento.lineas, c.lineas),
  };
}

export async function contabilizarImpuestoSociedades(
  companyId: string,
  ejercicio: number,
  opciones: { opciones?: Opciones200; userId?: string; aceptarDiferencias?: boolean } = {},
) {
  if ((await opcionesCalendarioEmpresa(companyId)).autonomo) {
    throw conflict('La empresa es una persona física: no presenta el Impuesto sobre Sociedades.', { motivo: 'persona_fisica' });
  }
  if ((await estadoCierreAnio(companyId, ejercicio)) !== 'ABIERTO') {
    throw conflict(`El ejercicio ${ejercicio} está cerrado: deshaz antes el cierre en Contabilidad > Cierre y traspaso de saldos.`, { motivo: 'ejercicio_cerrado' });
  }
  const c = await calcular(companyId, ejercicio, opciones.opciones ?? {});
  if (c.asiento) throw conflict(`El Impuesto sobre Sociedades de ${ejercicio} ya está apuntado (asiento ${c.asiento.numero}).`, { motivo: 'ya_contabilizado', asientoId: c.asiento.asientoId });
  if (c.provisional) throw conflict('Indica la cifra de negocios del año anterior: sin ella el tipo de gravamen es provisional.', { motivo: 'sin_cifra_negocios' });
  if (c.cuota === 0 && c.a === 0) throw conflict(`En ${ejercicio} no hay Impuesto sobre Sociedades ni retenciones que apuntar.`, { motivo: 'sin_impuesto' });
  if (c.b.congelada && c.delModelo !== c.a && !opciones.aceptarDiferencias) {
    throw conflict(
      `Las retenciones y pagos a cuenta del 200 presentado (${eur(c.delModelo)}) no coinciden con el saldo de la 473 (${eur(c.a)}). Revísalo o apunta lo de la contabilidad.`,
      { motivo: 'descuadre_473', contabilidad: euros(c.a), modelo: euros(c.delModelo) },
    );
  }
  await comprobarFechaAbierta(companyId, c.fecha, 'apuntar el Impuesto sobre Sociedades');
  await prepararBloqueoFecha(companyId, c.fecha);
  await prepararPlanEmpresa(companyId);
  const asiento = await conReintento(() =>
    prisma.$transaction(async (tx) => {
      // B9-2-02-R3: la fecha se comprobo arriba, fuera de la transaccion. Otra vez aqui, con el
      // ejercicio y el mes bloqueados: si los cerraron o bloquearon entretanto, no se graba.
      await bloquearYComprobarFechaAbierta(tx, companyId, c.fecha, 'apuntar el Impuesto sobre Sociedades');
      const otro = await asientoVinculado(tx, companyId, TIPO_IMPUESTO_SOCIEDADES, [clave(ejercicio)]);
      if (otro) throw conflict(`El Impuesto sobre Sociedades de ${ejercicio} ya está apuntado (asiento ${otro.numero}).`, { motivo: 'ya_contabilizado', asientoId: otro.asientoId });
      const creado = await grabarAsientoFiscal(tx, companyId, {
        fecha: c.fecha,
        concepto: conceptoImpuestoSociedades(ejercicio),
        lineas: c.lineas,
        invoiceType: TIPO_IMPUESTO_SOCIEDADES,
        invoiceId: clave(ejercicio),
        referencia: `200 ${ejercicio}`,
      });
      // D37: el rastro, en la misma transacción: o quedan el asiento y su fila, o ninguno de los dos.
      await registrarAuditoriaEnTransaccion(tx, {
        userId: opciones.userId ?? 'SYSTEM',
        companyId,
        action: 'ASIENTO_IMPUESTO_SOCIEDADES',
        resourceType: 'JournalEntry',
        resourceId: creado.asientoId,
        meta: { ejercicio, cuota: euros(c.cuota), saldo473: euros(c.a), opciones: (opciones.opciones ?? {}) as Record<string, unknown> },
      });
      return creado;
    }, OPCIONES_TX),
  );
  return { ejercicio, fecha: c.fecha, cuota: euros(c.cuota), lineas: lineasEnEuros(c.lineas), asiento: { ...asiento, fecha: c.fecha } };
}

/** Anula el asiento del impuesto: solo con el ejercicio y su mes abiertos, sin contraasiento. */
export async function anularImpuestoSociedades(companyId: string, ejercicio: number, opciones: { userId?: string } = {}) {
  const ejercicioCerrado = () =>
    conflict(`El ejercicio ${ejercicio} está cerrado: deshaz antes el cierre en Contabilidad > Cierre y traspaso de saldos.`, { motivo: 'ejercicio_cerrado' });
  if ((await estadoCierreAnio(companyId, ejercicio)) !== 'ABIERTO') throw ejercicioCerrado();
  const a = await asientoVinculado(prisma, companyId, TIPO_IMPUESTO_SOCIEDADES, [clave(ejercicio)]);
  if (!a) throw conflict(`El Impuesto sobre Sociedades de ${ejercicio} no está apuntado.`, { motivo: 'sin_asiento' });
  const mesBloqueado = () =>
    conflict(`El mes del asiento (${a.fecha.slice(5, 7)}/${ejercicio}) está bloqueado: desbloquéalo para anularlo.`, { motivo: 'periodo_bloqueado' });
  if (!(await fechaAbierta(companyId, a.fecha))) throw mesBloqueado();
  await prepararBloqueoFecha(companyId, a.fecha);
  await prisma.$transaction(async (tx) => {
    // B9-2-02-R3: el ejercicio y el mes se miraron arriba, fuera de la transaccion. Otra vez aqui,
    // con los dos bloqueados: si los cerraron o bloquearon entretanto, no se anula (los mismos 409).
    await bloquearYComprobarFechaAbierta(tx, companyId, a.fecha, 'anular el asiento del Impuesto sobre Sociedades').catch((e) => {
      if (!(e instanceof HttpError)) throw e;
      throw (e.details as { motivo?: string } | undefined)?.motivo === 'ejercicio_cerrado' ? ejercicioCerrado() : mesBloqueado();
    });
    // Condicionado: si otra anulación llegó antes (B9-2-11), esta no anula nada ni deja auditoría.
    const { count } = await tx.journalEntry.updateMany({ where: { id: a.asientoId, companyId, estado: { not: 'REVERSED' } }, data: { estado: 'REVERSED' } });
    if (count === 0) throw conflict(`El Impuesto sobre Sociedades de ${ejercicio} no está apuntado.`, { motivo: 'sin_asiento' });
    // D37: el rastro, en la misma transacción: o quedan la anulación y su fila, o ninguna de las dos.
    await registrarAuditoriaEnTransaccion(tx, {
      userId: opciones.userId ?? 'SYSTEM',
      companyId,
      action: 'ANULAR_ASIENTO_IMPUESTO_SOCIEDADES',
      resourceType: 'JournalEntry',
      resourceId: a.asientoId,
      meta: { ejercicio },
    });
  });
  return { revertido: a.asientoId, contraasiento: null };
}

/** ¿Tiene apuntado el impuesto ese ejercicio? (aviso del cierre). */
export async function hayAsientoImpuestoSociedades(companyId: string, ejercicio: number): Promise<boolean> {
  return !!(await asientoVinculado(prisma, companyId, TIPO_IMPUESTO_SOCIEDADES, [clave(ejercicio)]));
}
