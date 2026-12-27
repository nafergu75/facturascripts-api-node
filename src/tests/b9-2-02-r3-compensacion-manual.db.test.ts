/**
 * B9-2-02-R3, al aplicar a mano un abono de compras a otra factura (aplicarAbono).
 *
 *  1. La fecha se comprobaba FUERA de la transacción. Si el abono y la factura comparten
 *     subcuenta no hay asiento de traspaso y dentro no se volvía a mirar: si entre medias otro
 *     usuario bloqueaba el mes, la aplicación quedaba registrada con fecha de un mes bloqueado.
 *     Se fuerza colando el bloqueo, entero, justo antes de que se abra la transacción.
 *
 *  2. Con subcuentas distintas (400N y 410N) sí se volvía a mirar dentro, pero con una lectura
 *     normal, sin bloquear la fila del mes: quien bloquea el mes no esperaba a la transacción,
 *     y el asiento de traspaso se confirmaba después en un mes que ya estaba bloqueado. Aquí hay
 *     dos conexiones de verdad: la aplicación se para cuando ya ha grabado su asiento y todavía
 *     no ha confirmado (al recalcular el estado de pago), y otra «persona» (un segundo cliente,
 *     con su propia conexión) intenta bloquear el mes. Tiene que quedarse esperando.
 *     Con connection_limit=1 el cliente compartido tiene su única conexión en la transacción
 *     parada: mientras dura no se consulta nada con él.
 *
 *  3. Anular una aplicación con asiento de traspaso (anularCompensacion) miraba dentro, también
 *     con una lectura normal, si el mes del traspaso seguía abierto, y entonces lo dejaba en
 *     REVERSED: quien bloquea el mes tampoco esperaba. Misma prueba con dos conexiones.
 *
 * El ejercicio es siempre el año pasado. Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { crearClienteBD, prisma } from '../config/database';
import * as cobrosPagos from '../services/cobrosPagos.service';
import { anularCompensacion, aplicarAbono } from '../services/compensacionesGasto.service';
import { registrarGasto } from '../services/expense-invoices.service';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { borrarEmpresasDePrueba, colarAntesDeLaTransaccion, empresaConProveedor, error, facturaGasto, USUARIO, Y } from './b9-2-02-r3-compras-ayuda';

/** La otra persona: un cliente con su propia conexión. */
const otro = crearClienteBD();

/**
 * Un abono de 121 a favor (su original, de enero, ya está pagada) y una factura de marzo del
 * mismo proveedor a la que aplicarlo: de compras (misma subcuenta 400N que el abono) o de
 * suministros (410N: aplicar el abono lleva asiento de traspaso).
 */
async function abonoYFactura(tipoGasto: 'COMPRA' | 'SUMINISTROS') {
  const { E, supplierId } = await empresaConProveedor('b9-2-02-r3-comp');
  const banco = (await prisma.bankAccount.create({ data: { companyId: E, iban: 'ES0000000000000000000001', bancoNombre: 'Banco de Mentira', subcuentaCodigo: '5720001' } })).id;
  const linea = (precio: number, extra: Record<string, unknown> = {}) => ({ descripcion: 'Género', cantidad: 1, precioUnitario: precio, tipoIva: 21, ...extra });
  const original = await registrarGasto(E, facturaGasto(supplierId, '01-10', { tipoGasto: 'COMPRA', lineas: [linea(100)] }), { contabilizar: 'POSTED', userId: USUARIO });
  await cobrosPagos.registrarCobroFactura(E, 'GASTO', original.factura.id, { cuentaBancariaId: banco, fecha: `${Y}-01-11` });
  const abono = await registrarGasto(
    E,
    facturaGasto(supplierId, '01-20', { tipoGasto: 'COMPRA', lineas: [linea(-100, { cuenta: '608' })], rectificativa: { tipo: 'I', causa: 'DEVOLUCION', originales: [{ id: original.factura.id }] } }),
    { contabilizar: 'POSTED', userId: USUARIO },
  );
  const factura = await registrarGasto(E, facturaGasto(supplierId, '03-05', { tipoGasto, lineas: [linea(200)] }), { contabilizar: 'POSTED', userId: USUARIO });
  const aplicar = () => aplicarAbono(E, abono.factura.id, { facturaId: factura.factura.id, importe: 50, fecha: `${Y}-03-10` }, { userId: USUARIO });
  return { E, aplicar, abonoId: abono.factura.id };
}

const aplicaciones = (E: string) => prisma.compensacionGasto.count({ where: { companyId: E, origen: 'MANUAL', estado: 'ACTIVO' } });
const traspasos = (E: string) => prisma.journalEntry.count({ where: { companyId: E, numeroAsiento: { startsWith: 'COMP-' }, estado: 'POSTED' } });
const estadoAsiento = async (id: string) => (await prisma.journalEntry.findUniqueOrThrow({ where: { id } })).estado;
const estadoMarzo = async (E: string) => (await prisma.periodo.findFirst({ where: { companyId: E, ejercicio: Y, mes: 3 } }))?.estado;

/**
 * Para la operación la primera vez que llama a recalcularEstadoPagoGasto: dentro de su
 * transacción, con el asiento ya grabado y sin confirmar. `llego` avisa; `seguir` la suelta.
 */
function pararAntesDeConfirmar() {
  const real = cobrosPagos.recalcularEstadoPagoGasto;
  let avisar: () => void = () => undefined;
  let seguir: () => void = () => undefined;
  const llego = new Promise<void>((r) => (avisar = r));
  const suelta = new Promise<void>((r) => (seguir = r));
  let parada = false;
  jest.spyOn(cobrosPagos, 'recalcularEstadoPagoGasto').mockImplementation((async (...args: Parameters<typeof real>) => {
    if (!parada) {
      parada = true;
      avisar();
      await suelta;
    }
    return real(...args);
  }) as typeof real);
  return { llego, seguir: () => seguir() };
}

/**
 * Otra persona bloquea marzo mientras la operación está parada con su transacción abierta.
 * Si la operación tiene bloqueada la fila del mes, este UPDATE no puede terminar hasta que ella
 * confirme, por mucho que se espere; si no, termina al momento. `aMedias`: si terminó antes.
 */
async function otroBloqueaMarzo(E: string) {
  const bloqueo = otro.$executeRaw`UPDATE Periodo SET estado = 'bloqueado' WHERE companyId = ${E} AND ejercicio = ${Y} AND mes = 3`;
  let reloj: NodeJS.Timeout | undefined;
  const tope = new Promise<boolean>((r) => (reloj = setTimeout(() => r(false), 2_000)));
  const aMedias = await Promise.race([bloqueo.then(() => true), tope]);
  clearTimeout(reloj);
  return { bloqueo, aMedias };
}

afterAll(async () => {
  await otro.$disconnect();
  await borrarEmpresasDePrueba();
}, 60_000);

describe('B9-2-02-R3: aplicar un abono de compras a mano mientras se bloquea el mes', () => {

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, el abono se aplica; entre la 400N y la 410N, con su asiento de traspaso', async () => {
    const { E, aplicar } = await abonoYFactura('SUMINISTROS');
    const c = await aplicar();
    expect(c).toMatchObject({ origen: 'MANUAL', importe: 50 });
    expect(c.asientoId).not.toBeNull();
    expect(await traspasos(E)).toBe(1);
  });

  it('sin asiento de traspaso: si bloquean el mes entre la comprobación y la transacción, la aplicación no se registra', async () => {
    const { E, aplicar } = await abonoYFactura('COMPRA');
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(aplicar());

    expect(colada.colado).toBe(true);
    expect(await aplicaciones(E)).toBe(0);
    expect(e?.statusCode).toBe(400);
  });

  it('con asiento de traspaso: quien bloquea el mes espera a que la aplicación confirme (dos conexiones)', async () => {
    const { E, aplicar } = await abonoYFactura('SUMINISTROS');
    const parada = pararAntesDeConfirmar();

    const enVuelo = error(aplicar());
    // La aplicación ya ha grabado su asiento de marzo y no ha confirmado (o ha fallado antes).
    await Promise.race([parada.llego, enVuelo]);
    const { bloqueo, aMedias: bloqueadoConLaAplicacionAMedias } = await otroBloqueaMarzo(E);
    parada.seguir();
    const e = await enVuelo;
    expect(await bloqueo).toBe(1);

    expect(bloqueadoConLaAplicacionAMedias).toBe(false);
    // La aplicación iba primero: se confirma con su asiento, y el mes queda bloqueado después.
    expect(e).toBeNull();
    expect(await traspasos(E)).toBe(1);
    expect(await estadoMarzo(E)).toBe('bloqueado');
  }, 60_000);
});

describe('B9-2-02-R3: anular la aplicación de un abono de compras mientras se bloquea el mes', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera y con el mes abierto, el asiento de traspaso se anula sin contraasiento', async () => {
    const { E, aplicar, abonoId } = await abonoYFactura('SUMINISTROS');
    const c = await aplicar();
    await anularCompensacion(E, abonoId, c.id, {}, { userId: USUARIO });
    expect(await estadoAsiento(c.asientoId!)).toBe('REVERSED');
    expect(await aplicaciones(E)).toBe(0);
  });

  it('si bloquean el mes del traspaso antes de la transacción, se anula con contraasiento, como siempre', async () => {
    const { E, aplicar, abonoId } = await abonoYFactura('SUMINISTROS');
    const c = await aplicar();
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    await anularCompensacion(E, abonoId, c.id, {}, { userId: USUARIO });

    expect(colada.colado).toBe(true);
    // El traspaso de marzo sigue contando; su contraasiento va con fecha de hoy.
    expect(await estadoAsiento(c.asientoId!)).toBe('POSTED');
    expect(await traspasos(E)).toBe(2);
    expect(await aplicaciones(E)).toBe(0);
  });

  it('quien bloquea el mes del traspaso espera a que la anulación confirme (dos conexiones)', async () => {
    const { E, aplicar, abonoId } = await abonoYFactura('SUMINISTROS');
    const c = await aplicar();
    const parada = pararAntesDeConfirmar();

    const enVuelo = error(anularCompensacion(E, abonoId, c.id, {}, { userId: USUARIO }));
    // La anulación ya ha dejado el traspaso de marzo en REVERSED y no ha confirmado (o ha fallado antes).
    await Promise.race([parada.llego, enVuelo]);
    const { bloqueo, aMedias } = await otroBloqueaMarzo(E);
    parada.seguir();
    const e = await enVuelo;
    expect(await bloqueo).toBe(1);

    expect(aMedias).toBe(false);
    // La anulación iba primero: se confirma, y el mes queda bloqueado después.
    expect(e).toBeNull();
    expect(await estadoAsiento(c.asientoId!)).toBe('REVERSED');
    expect(await estadoMarzo(E)).toBe('bloqueado');
  }, 60_000);
});
