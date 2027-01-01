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
const enPlan = (E: string, codigo: string, activo = true, notas: string | null = null) =>
  prisma.chartOfAccounts.create({
    data: { companyId: E, codigo, nombre: 'Caja', grupo: 5, nivel: 4, naturaleza: 'ACTIVO', tipoUso: 'BALANCE', esBasePGC: false, esPersonalizadaEmpresa: true, parentCodigo: '570', activo, notas },
  });
/** Un cobro de factura en efectivo hecho en la app, con su asiento. */
async function cobro(E: string, cuenta: string, mes = 1, estado = 'ACTIVO'): Promise<void> {
  const a = await apunte(E, cuenta, 10, 'TESORERIA', { mes, estado: estado === 'ACTIVO' ? 'POSTED' : 'REVERSED', invoiceType: 'INGRESO' });
  await prisma.invoicePayment.create({ data: { companyId: E, invoiceType: 'INGRESO', invoiceId: a.id, fecha: '2027-01-10', importe: 10, cuentaTesoreria: cuenta, estado, journalEntryId: a.id } });
}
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

  it('el plan de la gestoría trae una sola caja y no es la principal: esa', async () => {
    expect(await caso((E) => enPlan(E, '57000001', true, 'Creada al importar datos de otro programa (puesta en marcha).'))).toBe('57000001');
  });

  it('dar de alta y usar a mano una caja de tienda no la convierte en la de la empresa', async () => {
    expect(await caso((E) => enPlan(E, '570001'))).toBe('570');
    expect(
      await caso(async (E) => {
        await enPlan(E, '570001');
        await apunte(E, '570001', 300, 'AJUSTE_MANUAL');
      }),
    ).toBe('570');
  });

  describe('sin cobros ni pagos en efectivo todavía: la que trajo la gestoría', () => {
    it('su única caja es la 57000001', async () => {
      expect(
        await caso(async (E) => {
          await enPlan(E, '57000001');
          await apunte(E, '57000001', 3000, 'APERTURA');
          await apunte(E, '570', 50, 'AJUSTE_MANUAL', { mes: 4 });
        }),
      ).toBe('57000001');
    });

    it('trae la principal a cero y el dinero en la segunda: la principal', async () => {
      expect(
        await caso(async (E) => {
          await enPlan(E, '57000000');
          await enPlan(E, '57000001');
          await apunte(E, '57000001', 200, 'APERTURA');
        }),
      ).toBe('57000000');
    });

    it('en su diario la segunda caja empieza antes y se usa más: la principal', async () => {
      expect(
        await caso(async (E) => {
          for (const mes of [0, 1, 2, 3]) await apunte(E, '57000001', 200, 'HISTORICO', { mes });
          await apunte(E, '57000000', 10, 'HISTORICO', { mes: 5 });
        }),
      ).toBe('57000000');
    });

    it('la apertura que hace la app al cerrar el año no es de la gestoría', async () => {
      expect(
        await caso(async (E) => {
          await enPlan(E, '570001');
          await apunte(E, '570001', 5, 'MANUAL', { mes: -10 });
          await apunte(E, '570001', 5, 'APERTURA');
        }),
      ).toBe('570');
    });
  });

  describe('con cobros o pagos en efectivo: se sigue en la misma', () => {
    const sigue = (nombre: string, cuenta: string, despues: (E: string) => Promise<unknown>) =>
      it(nombre, async () => {
        const E = await empresaNueva('caja-sigue');
        if (cuenta !== '570') {
          await enPlan(E, cuenta);
          await apunte(E, cuenta, 3000, 'APERTURA');
        }
        await cobro(E, cuenta, 1);
        expect((await cuentaCajaEmpresa(E)).codigo).toBe(cuenta);
        await despues(E);
        expect((await cuentaCajaEmpresa(E)).codigo).toBe(cuenta);
      });

    sigue('un apunte de la segunda caja con fecha anterior', '570', (E) => apunte(E, '570001', 300, 'AJUSTE_MANUAL'));
    sigue('importar un diario con un apunte en la segunda caja', '570', (E) => apunte(E, '570001', 300, 'IMPORTACION'));
    sigue('un asiento manual atrasado en la 570', '57000000', (E) => apunte(E, '570', 300, 'AJUSTE_MANUAL'));
    sigue('un cobro con fecha anterior a la apertura de la gestoría', '57000001', (E) => cobro(E, '57000001', -1));
    sigue('anular la apertura de la gestoría', '57000001', (E) => prisma.journalEntry.updateMany({ where: { companyId: E, origen: 'APERTURA' }, data: { estado: 'REVERSED' } }));
    sigue('dar de alta la principal en el plan', '57000001', (E) => enPlan(E, '57000000'));
    sigue('la gestoría trae después también la principal', '57000001', (E) => apunte(E, '57000000', 100, 'APERTURA_AJUSTE'));
    sigue('cerrar el año con la caja a cero y dinero en la segunda', '570', (E) => apunte(E, '570001', 5, 'APERTURA', { mes: 11 }));

    it('aunque ese cobro se anule', async () => {
      expect(
        await caso(async (E) => {
          await enPlan(E, '57000001');
          await cobro(E, '57000001', 1, 'ANULADO');
          await apunte(E, '570', 300, 'AJUSTE_MANUAL', { mes: 1 });
        }),
      ).toBe('57000001');
    });

    it('también si solo se han pagado nóminas o el 111', async () => {
      for (const [origen, invoiceType] of [['NOMINA_PAGO', 'NOMINA_PAGO'], ['TESORERIA', 'MODELO_111']]) {
        expect(
          await caso(async (E) => {
            await enPlan(E, '570000');
            await apunte(E, '570000', -100, origen, { invoiceType });
            await apunte(E, '570', 3000);
          }),
        ).toBe('570000');
      }
    });

    it('conciliar una retirada del cajero contra otra caja no la cambia', async () => {
      expect(
        await caso(async (E) => {
          await cobro(E, '570');
          await apunte(E, '570001', 100, 'TESORERIA', { mes: 2, invoiceType: 'CONCILIACION' });
        }),
      ).toBe('570');
    });

    it('salvo que la app usara la 570 por defecto y la gestoría traiga después la suya', async () => {
      const E = await empresaNueva('caja-tarde');
      await cobro(E, '570', 1);
      await cobro(E, '570', 2);
      await apunte(E, '57000000', 3000, 'APERTURA');
      expect((await cuentaCajaEmpresa(E)).codigo).toBe('57000000');
      await cobro(E, '57000000', 3);
      await prisma.journalEntry.updateMany({ where: { companyId: E, origen: 'APERTURA' }, data: { estado: 'REVERSED' } });
      expect((await cuentaCajaEmpresa(E)).codigo).toBe('57000000');
    });

    it('o que la cuenta se desactive', async () => {
      expect(
        await caso(async (E) => {
          await enPlan(E, '57000001', false);
          await cobro(E, '57000001');
        }),
      ).toBe('570');
    });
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
