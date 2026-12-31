/**
 * La caja de una empresa es una sola cuenta. Las nominas pagadas en efectivo iban a la 570000
 * (o 57000000, segun la longitud del plan) y los cobros y pagos de facturas, a la 570: el diario
 * cuadraba, pero el balance sacaba el efectivo en una y una deuda en la otra. Ahora todo pasa por
 * cuentaCajaEmpresa: la que ya usa la empresa, tambien si la trae el plan de la gestoria.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { AccountingEngineController } from '../controllers/accounting-engine.controller';
import { liquidarPartida } from '../services/arranque/partidas.service';
import { registrarCobroFactura } from '../services/cobrosPagos.service';
import { cuentaCajaEmpresa } from '../services/cuentaCaja.service';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { pagarNominas } from '../services/nominas/tesoreria';
import { borrarEmpresasDePrueba, empresaConNomina, empresaNueva, Y } from './b9-2-02-r3-ayuda';

let n = 0;
/** Un asiento en firme de caja contra capital. `importe` negativo: sale dinero. */
const apunte = (E: string, cuenta: string, importe: number, origen = 'MANUAL', mas: { mes?: number; estado?: string; invoiceType?: string } = {}) =>
  prisma.journalEntry.create({
    data: {
      companyId: E,
      fecha: new Date(Date.UTC(Y, mas.mes ?? 0, 2)),
      invoiceType: mas.invoiceType,
      numeroAsiento: `PRU-${String(++n).padStart(5, '0')}`,
      descripcion: 'Caja de mentira',
      origen,
      estado: mas.estado ?? 'POSTED',
      lineas: {
        create: [
          { companyId: E, accountCode: cuenta, accountName: 'Caja', debe: Math.max(importe, 0), haber: Math.max(-importe, 0) },
          { companyId: E, accountCode: '100', accountName: 'Capital social', debe: Math.max(-importe, 0), haber: Math.max(importe, 0) },
        ],
      },
    },
  });
const enPlan = (E: string, codigo: string, activo = true) =>
  prisma.chartOfAccounts.create({
    data: { companyId: E, codigo, nombre: 'Caja', grupo: 5, nivel: 4, naturaleza: 'ACTIVO', tipoUso: 'BALANCE', esBasePGC: false, esPersonalizadaEmpresa: true, parentCodigo: '570', activo },
  });
/** Saldo de cada cuenta de caja en los asientos en firme. */
async function cajas(E: string): Promise<Record<string, number>> {
  const g = await prisma.journalEntryLine.groupBy({ by: ['accountCode'], where: { companyId: E, accountCode: { startsWith: '570' }, entry: { estado: 'POSTED' } }, _sum: { debe: true, haber: true } });
  return Object.fromEntries(g.map((x) => [x.accountCode, Math.round((Number(x._sum.debe) - Number(x._sum.haber)) * 100) / 100]));
}
async function cobrarVentaEnCaja(E: string): Promise<void> {
  const cliente = await prisma.customer.create({ data: { companyId: E, nombreFiscal: 'Cliente de Mentira SL', nifCif: 'B20000006' } });
  const f = await incomeInvoicesService.crearIngreso({ companyId: E, customer: { id: cliente.id }, fechaEmision: `${Y}-03-01`, fechaVencimiento: `${Y}-04-01`, lineas: [{ descripcion: 'Servicio', cantidad: 1, precioUnitario: 100, tipoIva: 21 }] });
  const r = await new AccountingEngineController().contabilizarFacturaIngreso(E, f.id);
  await prisma.journalEntry.update({ where: { id: r.journalEntryId }, data: { estado: 'POSTED' } });
  await registrarCobroFactura(E, 'INGRESO', f.id, { fecha: `${Y}-03-10`, caja: true });
}
async function pagarPartidaEnCaja(E: string): Promise<void> {
  const carga = await prisma.cargaArranque.create({ data: { companyId: E, ejercicio: Y, version: 1, tipo: 'PROVISIONAL', estado: 'CONFIRMADA', ficheros: [], createdBy: 'usuario-de-mentira' } });
  const p = await prisma.partidaPendiente.create({ data: { companyId: E, cargaId: carga.id, tipo: 'PAGO', subcuenta: '41000009', numeroDocumento: 'L-1', importePendiente: 50 } });
  await enPlan(E, '41000009');
  await liquidarPartida(E, p.id, { fecha: `${Y}-03-12`, importe: 50, caja: true }, 'usuario-de-mentira');
}

afterAll(borrarEmpresasDePrueba, 60_000);

describe('todo lo que se mueve en efectivo va a la misma cuenta de caja', () => {
  it('empresa nueva: la nómina sale de la 570, donde está la aportación', async () => {
    const E = await empresaConNomina('caja-nueva', true);
    await apunte(E, '570', 3000);
    await pagarNominas(E, Y, 3, { fecha: `${Y}-04-05`, caja: true });
    await cobrarVentaEnCaja(E);
    expect(await cajas(E)).toEqual({ '570': 3000 - 733.2 + 121 });
  }, 60_000);

  it('empresa con el plan de la gestoría: la caja es su 57000000', async () => {
    const E = await empresaConNomina('caja-gestoria', true);
    await enPlan(E, '57000000');
    await apunte(E, '57000000', 3000, 'APERTURA');
    await pagarNominas(E, Y, 3, { fecha: `${Y}-04-05`, caja: true });
    await cobrarVentaEnCaja(E);
    await pagarPartidaEnCaja(E);
    expect(await cajas(E)).toEqual({ '57000000': 3000 - 733.2 + 121 - 50 });
  }, 60_000);
});

describe('la caja puesta en las reglas contables', () => {
  const regla = (E: string) => prisma.reglasContables.create({ data: { companyId: E, data: { nominas: { caja: '570009' } } } });

  it('si no está en el plan, el cobro y el pago la dan de alta, como las nóminas', async () => {
    const E = await empresaConNomina('caja-regla', true);
    await regla(E);
    await cobrarVentaEnCaja(E);
    expect(await prisma.chartOfAccounts.findFirst({ where: { companyId: E, codigo: '570009' }, select: { parentCodigo: true, activo: true } })).toEqual({ parentCodigo: '570', activo: true });
    const E2 = await empresaConNomina('caja-regla2', true);
    await regla(E2);
    await pagarPartidaEnCaja(E2);
    expect(await prisma.chartOfAccounts.count({ where: { companyId: E2, codigo: '570009' } })).toBe(1);
  }, 60_000);

  it('si está desactivada, no se apunta y se dice', async () => {
    const E = await empresaConNomina('caja-apagada', true);
    await regla(E);
    await enPlan(E, '570009', false);
    await expect(cobrarVentaEnCaja(E)).rejects.toThrow(/570009.*desactivada/);
    await expect(pagarPartidaEnCaja(E)).rejects.toThrow(/570009.*desactivada/);
    expect(await cajas(E)).toEqual({});
  }, 60_000);
});

describe('qué cuenta es la caja de la empresa', () => {
  const caso = async (preparar: (E: string) => Promise<unknown>) => {
    const E = await empresaNueva('caja-cual');
    await preparar(E);
    return (await cuentaCajaEmpresa(E)).codigo;
  };

  it('sin nada apuntado: la 570, o la que traiga su plan', async () => {
    expect(await caso(async () => undefined)).toBe('570');
    expect(await caso((E) => enPlan(E, '57000000'))).toBe('57000000');
    expect(await caso((E) => enPlan(E, '57000000', false))).toBe('570');
  });

  it('con la caja partida por el fallo antiguo: manda la 570, no la que pusieron las nóminas', async () => {
    expect(
      await caso(async (E) => {
        await enPlan(E, '570000');
        await apunte(E, '570', 3000);
        for (let i = 0; i < 3; i++) await apunte(E, '570000', -100, 'NOMINA_PAGO');
      }),
    ).toBe('570');
  });

  it('si solo hay nóminas pagadas en la 570000, se sigue en ella: no se parte ahora', async () => {
    expect(
      await caso(async (E) => {
        await enPlan(E, '570000');
        await apunte(E, '570000', -100, 'NOMINA_PAGO');
      }),
    ).toBe('570000');
  });

  it('con la caja de la gestoría y algún cobro suelto en la 570: la de la gestoría', async () => {
    expect(
      await caso(async (E) => {
        await enPlan(E, '57000000');
        for (let i = 0; i < 3; i++) await apunte(E, '57000000', 10, 'HISTORICO');
        await apunte(E, '570', 5, 'TESORERIA');
      }),
    ).toBe('57000000');
  });

  it('una segunda caja con más apuntes no se queda con el sitio de la principal', async () => {
    expect(
      await caso(async (E) => {
        await enPlan(E, '570001');
        await apunte(E, '570', 5);
        for (let i = 0; i < 4; i++) await apunte(E, '570001', 10);
      }),
    ).toBe('570');
  });

  it('la gestoría solo trae la apertura y hay más cobros sueltos en la 570: la de la gestoría', async () => {
    expect(
      await caso(async (E) => {
        await enPlan(E, '57000000');
        await apunte(E, '57000000', 3000, 'APERTURA');
        for (const mes of [1, 2]) await apunte(E, '570', 5, 'TESORERIA', { mes });
        for (const mes of [1, 2, 3]) await apunte(E, '57000000', -100, 'NOMINA_PAGO', { mes });
      }),
    ).toBe('57000000');
  });

  it('la única caja de la gestoría es la 57000001: un apunte suelto en la 570 no la cambia', async () => {
    expect(
      await caso(async (E) => {
        await enPlan(E, '57000001');
        await apunte(E, '57000001', 3000, 'APERTURA');
        for (const mes of [1, 2, 3]) await apunte(E, '57000001', 10, 'TESORERIA', { mes });
        await apunte(E, '570', 50, 'AJUSTE_MANUAL', { mes: 4 });
      }),
    ).toBe('57000001');
  });

  it('un asiento en borrador no decide', async () => {
    expect(
      await caso(async (E) => {
        await enPlan(E, '57000001');
        await enPlan(E, '570000');
        await apunte(E, '57000001', 10, 'APERTURA');
        await apunte(E, '570000', 50, 'AJUSTE_MANUAL', { estado: 'DRAFT' });
      }),
    ).toBe('57000001');
  });

  it('los pagos del 111 con el fallo antiguo cuentan como los de nóminas: manda la 570', async () => {
    expect(
      await caso(async (E) => {
        await enPlan(E, '570000');
        for (const mes of [3, 6]) await apunte(E, '570000', -90, 'TESORERIA', { mes, invoiceType: 'MODELO_111' });
        await apunte(E, '570', 3000, 'MANUAL', { mes: 7 });
      }),
    ).toBe('570');
  });

  it('la gestoría trae la principal a cero y el dinero en la segunda: la principal', async () => {
    expect(
      await caso(async (E) => {
        await enPlan(E, '57000000');
        await enPlan(E, '57000001');
        await apunte(E, '57000001', 200, 'APERTURA');
      }),
    ).toBe('57000000');
  });

  it('en el diario de la gestoría la segunda caja empieza antes: la principal', async () => {
    expect(
      await caso(async (E) => {
        await enPlan(E, '57000000');
        await enPlan(E, '57000001');
        await apunte(E, '57000001', 200, 'HISTORICO_APERTURA');
        for (const mes of [1, 2, 3]) await apunte(E, '57000000', 10, 'HISTORICO', { mes });
      }),
    ).toBe('57000000');
  });

  it('un apunte de la segunda caja con fecha anterior no cambia la caja', async () => {
    expect(
      await caso(async (E) => {
        await enPlan(E, '570001');
        for (const mes of [1, 2, 3]) await apunte(E, '570', 10, 'TESORERIA', { mes });
        await apunte(E, '570001', 300, 'AJUSTE_MANUAL');
      }),
    ).toBe('570');
  });

  it('anular el primer cobro no cambia la caja', async () => {
    expect(
      await caso(async (E) => {
        await enPlan(E, '570001');
        await apunte(E, '570', 10, 'TESORERIA', { estado: 'REVERSED' });
        await apunte(E, '570001', 300, 'AJUSTE_MANUAL', { mes: 1 });
        for (const mes of [2, 3]) await apunte(E, '570', 10, 'TESORERIA', { mes });
      }),
    ).toBe('570');
  });

  it('dar de alta y usar una caja de tienda no la convierte en la de la empresa', async () => {
    expect(await caso((E) => enPlan(E, '570001'))).toBe('570');
    expect(
      await caso(async (E) => {
        await enPlan(E, '570001');
        await apunte(E, '570001', 300, 'AJUSTE_MANUAL');
      }),
    ).toBe('570');
  });

  it('un asiento manual anulado con su contraasiento no decide', async () => {
    expect(
      await caso(async (E) => {
        await enPlan(E, '57000000');
        await apunte(E, '570', 300, 'AJUSTE_MANUAL', { mes: 1, invoiceType: 'MANUAL_ANULADO' });
        await apunte(E, '570', -300, 'AJUSTE_MANUAL', { mes: 2, invoiceType: 'MANUAL_ANULACION' });
      }),
    ).toBe('57000000');
  });

  it('la caja principal vacía al cerrar el año sigue siendo la principal', async () => {
    expect(
      await caso(async (E) => {
        await enPlan(E, '570001');
        await apunte(E, '570', 5, 'MANUAL', { mes: -11 });
        await apunte(E, '570001', 5, 'MANUAL', { mes: -10 });
        await apunte(E, '570', -5, 'MANUAL', { mes: -9 });
        for (const mes of [0, 1, 2]) await apunte(E, '570001', 5, 'APERTURA', { mes });
      }),
    ).toBe('570');
  });

  it('la elegida en las reglas contables manda siempre', async () => {
    expect(
      await caso(async (E) => {
        await apunte(E, '570', 5);
        await prisma.reglasContables.create({ data: { companyId: E, data: { nominas: { caja: '570009' } } } });
      }),
    ).toBe('570009');
  });
});
