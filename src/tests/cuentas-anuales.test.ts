// FS mockeado: 1 asiento real (venta) -> 430 debe 363 / 700 haber 300 / 477 haber 63.
const fsClientMock = {
  listWithMeta: jest.fn(async (resource: string) => {
    if (resource === 'asientos') {
      return { items: [{ idasiento: 1, fecha: '10-06-2026', numero: 1, concepto: 'Factura venta F2026A1' }], total: 1 };
    }
    if (resource === 'partidas') {
      return {
        items: [
          { codsubcuenta: '4300000000', debe: 363, haber: 0 },
          { codsubcuenta: '7000000000', debe: 0, haber: 300 },
          { codsubcuenta: '4770000000', debe: 0, haber: 63 },
        ],
        total: 3,
      };
    }
    return { items: [], total: 0 };
  }),
  getOne: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
  remove: jest.fn(),
};

jest.mock('../services/facturascripts-client', () => ({
  getFsClientForCompany: jest.fn().mockResolvedValue(fsClientMock),
}));
// Tras ADR-002 Paso 3, los estados financieros (cuentas anuales, Modelo 200, EFE)
// leen los asientos de Prisma `journalEntry` (POSTED), no de FacturaScripts. El
// asiento equivalente al mock FS de abajo: venta F2026A1 -> 430 debe 363 / 700
// haber 300 / 477 haber 63.
jest.mock('../config/database', () => ({
  prisma: {
    // authMiddleware lee el usuario de la BD en cada peticion: admin de la empresa 1.
    user: {
      findUnique: jest.fn(async () => ({
        isActive: true,
        isGlobalAdmin: false,
        passwordHash: 'sal:hash',
        memberships: [{ companyId: '1', role: 'admin' }],
      })),
    },
    journalEntry: {
      findMany: jest.fn(async (args?: { where?: { fecha?: { gte?: Date; lt?: Date } } }) => {
        // El asiento es de 2026: solo entra si el rango lo incluye.
        const f = args?.where?.fecha;
        const fecha = new Date(Date.UTC(2026, 5, 10));
        if ((f?.gte && fecha < f.gte) || (f?.lt && fecha >= f.lt)) return [];
        return [
          {
            id: 'a1',
            fecha: new Date(Date.UTC(2026, 5, 10)),
            numeroAsiento: '1',
            descripcion: 'Factura venta F2026A1',
            estado: 'POSTED',
            lineas: [
              { accountCode: '4300000000', debe: 363, haber: 0 },
              { accountCode: '7000000000', debe: 0, haber: 300 },
              { accountCode: '4770000000', debe: 0, haber: 63 },
            ],
          },
        ];
      }),
    },
  },
  connectDatabase: jest.fn(),
  disconnectDatabase: jest.fn(),
}));

import request from 'supertest';
import { app } from '../app';
import { authService, huellaContrasena } from '../services/auth.service';
import { generarCuentasAnuales, generarEstadoFlujosEfectivo } from '../services/cuentasAnuales.service';
import { calcularModelo200 } from '../services/impuestoSociedadesCalculo.service';

const token = authService.generateToken({ huellaContrasena: huellaContrasena('sal:hash'), userId: 'u1', email: 'u1@test.com', roles: ['admin'], companies: ['1'] });
const auth = { Authorization: `Bearer ${token}` };

describe('Modelo 200', () => {
  // La ruta /modelo-200/preview se retiro (B7): el borrador del 200 esta en
  // /impuestos/borradores/200. El calculo sigue siendo el mismo.
  it('calculo: resultado 300, base 300, cuota integra 75 (25%)', async () => {
    const d = await calcularModelo200('1', 2026);
    expect(d.pyg.importeNetoCifraNegocios).toBe(300);
    expect(d.resultadoContableAntesImpuestos).toBe(300);
    expect(d.baseImponibleFinal).toBe(300);
    expect(d.cuotaIntegra).toBe(75);
  });

  it('la ruta antigua /modelo-200/preview ya no existe', async () => {
    const res = await request(app).get('/companies/1/modelo-200/preview?ejercicio=2026').set(auth);
    expect(res.status).toBe(404);
  });
});

// Ruta legacy /cuentas-anuales retirada en el cleanup del spine FS: se prueba el
// servicio directamente (el front Chakra usa /reports). La autenticacion de ruta
// esta cubierta por otros tests (p.ej. clientes.test 401/403).
describe('Cuentas Anuales (RM) + EFE (servicio)', () => {
  it('balance cuadra (activo = PN + pasivo) y PyG resultado 300', async () => {
    const ca = await generarCuentasAnuales('1', 2026);
    expect(ca.pyg.resultadoEjercicio).toBe(300);
    expect(ca.balance.totalActivo).toBe(363); // clientes 430
    expect(ca.balance.totalPatrimonioNetoYPasivo).toBe(363); // resultado 300 + IVA 63
    expect(ca.aplicacionResultado.aReservas).toBe(300);
  });

  it('EFE: sin movimientos de tesoreria (factura no cobrada) -> variacion 0', async () => {
    const efe = await generarEstadoFlujosEfectivo('1', 2026);
    expect(efe.variacionNetaEfectivo).toBe(0);
    expect(efe.efectivoFinal).toBe(0);
  });
});
