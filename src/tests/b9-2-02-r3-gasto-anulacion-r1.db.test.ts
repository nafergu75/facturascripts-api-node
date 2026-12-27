/**
 * B9-2-02-R3-R1, al anular con contraasiento un abono de compras que tiene traspaso AUTO.
 *
 * Un abono de marzo, con el 303 del 1T presentado y marzo abierto, compensa solo (AUTO) su
 * factura original; como van en subcuentas distintas (400N y 410N) lleva un asiento de traspaso
 * COMP-… con fecha de marzo. Al anularlo en junio hay contraasiento, y anularGasto solo bloqueaba
 * junio: dentro, el mes del traspaso se miraba con una lectura normal y, si estaba abierto, el
 * traspaso de marzo pasaba a REVERSED sin que quien bloquea marzo tuviera que esperar.
 *
 * Dos conexiones de verdad: la anulación se para cuando ya ha dejado el traspaso en REVERSED y
 * todavía no ha confirmado (al recalcular el estado de pago), y otra «persona» (un segundo
 * cliente, con su propia conexión) intenta bloquear marzo. Tiene que quedarse esperando.
 * Con connection_limit=1 el cliente compartido tiene su única conexión en la transacción parada:
 * mientras dura no se consulta nada con él.
 *
 * El ejercicio es siempre el año pasado. Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { crearClienteBD, prisma } from '../config/database';
import * as cobrosPagos from '../services/cobrosPagos.service';
import { anularGasto, registrarGasto } from '../services/expense-invoices.service';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { borrarEmpresasDePrueba, colarAntesDeLaTransaccion, empresaConProveedor, error, facturaGasto, USUARIO, Y } from './b9-2-02-r3-compras-ayuda';

/** La otra persona: un cliente con su propia conexión. */
const otro = crearClienteBD();

/**
 * Un abono toma la subcuenta de la primera factura que rectifica. Este, de marzo, rectifica dos
 * de enero: una compra (400N), ya pagada, y una de suministros (410N), sin pagar. Queda en la
 * 400N y se compensa solo (AUTO) con la de suministros, con asiento de traspaso con fecha de
 * marzo. El 303 del 1T está presentado y marzo sigue abierto: el abono se anula con contraasiento.
 */
async function abonoDeMarzoConTraspaso() {
  const { E, supplierId } = await empresaConProveedor('b9-2-02-r3-anul-r1');
  const banco = (await prisma.bankAccount.create({ data: { companyId: E, iban: 'ES0000000000000000000001', bancoNombre: 'Banco de Mentira', subcuentaCodigo: '5720001' } })).id;
  const linea = (precio: number, extra: Record<string, unknown> = {}) => ({ descripcion: 'Género', cantidad: 1, precioUnitario: precio, tipoIva: 21, ...extra });
  const compra = await registrarGasto(E, facturaGasto(supplierId, '01-10', { tipoGasto: 'COMPRA', lineas: [linea(100)] }), { contabilizar: 'POSTED', userId: USUARIO });
  await cobrosPagos.registrarCobroFactura(E, 'GASTO', compra.factura.id, { cuentaBancariaId: banco, fecha: `${Y}-01-11` });
  const suministros = await registrarGasto(E, facturaGasto(supplierId, '01-12', { tipoGasto: 'SUMINISTROS', lineas: [linea(100)] }), { contabilizar: 'POSTED', userId: USUARIO });
  const abono = await registrarGasto(
    E,
    facturaGasto(supplierId, '03-10', {
      tipoGasto: 'COMPRA',
      lineas: [linea(-200, { cuenta: '608' })],
      rectificativa: { tipo: 'I', causa: 'DEVOLUCION', originales: [{ id: compra.factura.id }, { id: suministros.factura.id }] },
    }),
    { contabilizar: 'POSTED', userId: USUARIO },
  );
  const auto = await prisma.compensacionGasto.findFirstOrThrow({ where: { companyId: E, abonoId: abono.factura.id, origen: 'AUTO', estado: 'ACTIVO' } });
  const traspaso = await prisma.journalEntry.findFirstOrThrow({ where: { id: auto.journalEntryId ?? '', companyId: E } });
  await prisma.modeloImpuesto.create({ data: { companyId: E, codigo: '303', ejercicio: Y, periodo: '1T', estado: 'presentado' } });
  const anular = () => anularGasto(E, abono.factura.id, { motivo: 'Registrado por error', fecha: `${Y}-06-15` }, { userId: USUARIO });
  return { E, abonoId: abono.factura.id, traspaso, anular };
}

const estadoAsiento = async (id: string) => (await prisma.journalEntry.findUniqueOrThrow({ where: { id } })).estado;
const estadoFactura = async (id: string) => (await prisma.expenseInvoice.findUniqueOrThrow({ where: { id } })).estado;
const estadoMarzo = async (E: string) => (await prisma.periodo.findFirst({ where: { companyId: E, ejercicio: Y, mes: 3 } }))?.estado;
const traspasosEnFirme = (E: string) => prisma.journalEntry.findMany({ where: { companyId: E, numeroAsiento: { startsWith: 'COMP-' }, estado: 'POSTED' }, orderBy: { fecha: 'asc' } });

/**
 * Para la operación la primera vez que llama a recalcularEstadoPagoGasto: dentro de su
 * transacción, con el traspaso ya tocado y sin confirmar. `llego` avisa; `seguir` la suelta.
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
 * Otra persona bloquea marzo mientras la anulación está parada con su transacción abierta.
 * Si la anulación tiene bloqueada la fila del mes, este UPDATE no puede terminar hasta que ella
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

describe('B9-2-02-R3-R1: anular con contraasiento un abono con traspaso AUTO mientras se bloquea el mes del traspaso', () => {
  afterAll(async () => {
    await otro.$disconnect();
    await borrarEmpresasDePrueba();
  }, 60_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera y con marzo abierto, el traspaso de marzo se anula sin contraasiento y el abono, con el suyo en junio', async () => {
    const { E, abonoId, traspaso, anular } = await abonoDeMarzoConTraspaso();
    expect(traspaso.fecha.toISOString().slice(0, 10)).toBe(`${Y}-03-10`);

    const r = await anular();

    expect(r.contraasiento).toBe(true);
    expect(await estadoFactura(abonoId)).toBe('ANULADA');
    expect(await estadoAsiento(traspaso.id)).toBe('REVERSED');
    expect(await traspasosEnFirme(E)).toHaveLength(0);
  });

  it('si bloquean marzo antes de la transacción, el traspaso sigue contando y su contraasiento va en junio', async () => {
    const { E, abonoId, traspaso, anular } = await abonoDeMarzoConTraspaso();
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const r = await anular();

    expect(colada.colado).toBe(true);
    expect(r.contraasiento).toBe(true);
    expect(await estadoFactura(abonoId)).toBe('ANULADA');
    expect(await estadoAsiento(traspaso.id)).toBe('POSTED');
    expect((await traspasosEnFirme(E)).map((a) => [a.numeroAsiento, a.fecha.toISOString().slice(0, 10)])).toEqual([
      [traspaso.numeroAsiento, `${Y}-03-10`],
      [`${traspaso.numeroAsiento}-ANUL`, `${Y}-06-15`],
    ]);
  });

  it('quien bloquea el mes del traspaso espera a que la anulación del abono confirme (dos conexiones)', async () => {
    const { E, abonoId, traspaso, anular } = await abonoDeMarzoConTraspaso();
    const parada = pararAntesDeConfirmar();

    const enVuelo = error(anular());
    // La anulación ya ha dejado el traspaso de marzo en REVERSED y no ha confirmado (o ha fallado antes).
    await Promise.race([parada.llego, enVuelo]);
    const { bloqueo, aMedias } = await otroBloqueaMarzo(E);
    parada.seguir();
    const e = await enVuelo;
    expect(await bloqueo).toBe(1);

    expect(aMedias).toBe(false);
    // La anulación iba primero: se confirma, y marzo queda bloqueado después.
    expect(e).toBeNull();
    expect(await estadoFactura(abonoId)).toBe('ANULADA');
    expect(await estadoAsiento(traspaso.id)).toBe('REVERSED');
    expect(await estadoMarzo(E)).toBe('bloqueado');
  }, 60_000);
});
