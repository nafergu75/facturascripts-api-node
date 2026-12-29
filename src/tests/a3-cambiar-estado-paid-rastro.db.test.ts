/**
 * A-3: PATCH /income-invoices/:id/status a PAID deja el rastro de siempre.
 *
 * Con D37a, la rama PAID de cambiarEstado pasó del controlador al servicio sin una
 * prueba que la fijara. Esta la fija: marcar una factura emitida como cobrada deja
 * UNA fila CAMBIAR_ESTADO_FACTURA_INGRESO con el detalle de antes
 * ({ nuevoEstado: 'PAID', numeroCompleto }) y UNA REGISTRAR_COBRO_FACTURA, las dos en
 * la transacción del cobro (D37: si una no se puede grabar, no queda el cobro). También cuando ya no queda nada
 * pendiente (repetir el PATCH): otra fila del cambio de estado y ningún cobro más.
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { rastroCaido } from './d37n-ayuda';
import { BD_DE_PRUEBAS, empresaDePrueba, linea, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let userId: string;
let factura: { id: string; numeroCompleto: string };

/** PATCH /:id/status. La ayuda de ventas no declara el verbo patch, pero lo pasa tal cual a supertest. */
const aCobrada = (id: string): Promise<Respuesta> => e.pide('patch' as never, `/income-invoices/${id}/status`, { estado: 'PAID', caja: true, fecha: '2026-03-10' });

const filas = (action: string) => prisma.auditLog.findMany({ where: { companyId: e.id, action }, orderBy: { timestamp: 'asc' } });

describeBd('A-3: marcar una factura de venta como cobrada deja su rastro', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('a3-paid', { planContable: true });
    userId = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
    const r = await e.pide('post', '/income-invoices', { customer: { id: e.clienteId }, fechaEmision: '2026-03-04', lineas: [linea(100)] });
    expect(r.status).toBe(201);
    factura = r.body.data.invoice;
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('control: la factura está emitida y sin cobrar, sin rastro de cobro ni de cambio de estado', async () => {
    const f = await prisma.incomeInvoice.findUniqueOrThrow({ where: { id: factura.id } });
    // Sin cobrar: PENDING, u OVERDUE si su vencimiento ya ha pasado el día que corre la prueba.
    expect(f.estadoDocumento).toBe('FINAL');
    expect(['PENDING', 'OVERDUE']).toContain(f.estado);
    expect(factura.numeroCompleto).toBeTruthy();
    expect(await filas('CAMBIAR_ESTADO_FACTURA_INGRESO')).toHaveLength(0);
    expect(await filas('REGISTRAR_COBRO_FACTURA')).toHaveLength(0);
  });

  it('D37: si la fila del cambio de estado no se puede grabar, no queda ni el cobro ni su asiento', async () => {
    const foto = async () => ({
      factura: JSON.stringify(await prisma.incomeInvoice.findUniqueOrThrow({ where: { id: factura.id } })),
      asientos: await prisma.journalEntry.count({ where: { companyId: e.id } }),
      rastro: await prisma.auditLog.count({ where: { companyId: e.id } }),
    });
    const antes = await foto();
    rastroCaido('CAMBIAR_ESTADO_FACTURA_INGRESO');
    const r = await aCobrada(factura.id);
    jest.restoreAllMocks();
    expect(r.status).toBe(500);
    expect(await foto()).toEqual(antes);
  });

  it('PATCH a PAID: 200, la factura queda cobrada, una fila CAMBIAR_ESTADO_FACTURA_INGRESO con { nuevoEstado, numeroCompleto } y una REGISTRAR_COBRO_FACTURA', async () => {
    const r = await aCobrada(factura.id);
    expect(r.status).toBe(200);
    expect(r.body.data.invoice).toMatchObject({ id: factura.id, estado: 'PAID' });

    const cambio = await filas('CAMBIAR_ESTADO_FACTURA_INGRESO');
    expect(cambio).toHaveLength(1);
    expect(cambio[0]).toMatchObject({ userId, companyId: e.id, resourceType: 'INCOME_INVOICE', resourceId: factura.id });
    expect(cambio[0].meta).toEqual({ nuevoEstado: 'PAID', numeroCompleto: factura.numeroCompleto });

    expect(await filas('REGISTRAR_COBRO_FACTURA')).toHaveLength(1);
  });

  it('repetir el PATCH sin nada pendiente: otra fila del cambio de estado con el mismo detalle y ningún cobro más', async () => {
    const r = await aCobrada(factura.id);
    expect(r.status).toBe(200);
    const cambio = await filas('CAMBIAR_ESTADO_FACTURA_INGRESO');
    expect(cambio).toHaveLength(2);
    expect(cambio[1].meta).toEqual({ nuevoEstado: 'PAID', numeroCompleto: factura.numeroCompleto });
    expect(await filas('REGISTRAR_COBRO_FACTURA')).toHaveLength(1);
  });
});
