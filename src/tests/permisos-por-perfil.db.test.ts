/**
 * Bloque 7, tanda A: datos por perfil con la app REAL (token, sesion leida de la BD,
 * empresa de la ruta y authorize), no con un usuario puesto a mano. Necesita MySQL.
 *
 * Una fila por tarjeta del panel y por listado sensible, y una columna por perfil
 * (los cuatro fijos y dos a medida). Ademas de quien entra, se mira QUE recibe: ni
 * IBAN entero en los listados, ni coste de producto para Ventas, ni nominas en el
 * panel sin el permiso de Nominas.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { hashPassword } from '../utils/password';

function hostDeLaBd(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBd());
const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const CONTRASENA = randomBytes(18).toString('base64url');
const IBAN = 'ES9121000418450200051332';
const IBAN_PROVEEDOR = 'ES7921000813610123456789';

type Perfil = 'admin' | 'contable' | 'ventas' | 'solo_lectura' | 'tesoreria' | 'compras';
const PERFILES: Perfil[] = ['admin', 'contable', 'ventas', 'solo_lectura', 'tesoreria', 'compras'];
/** Los dos a medida: perfil base y la lista que lo recorta. */
const A_MEDIDA: Partial<Record<Perfil, string[]>> = { tesoreria: ['tesoreria:read'], compras: ['compras:read'] };

let E: string;
let proveedorId: string;
const token: Partial<Record<Perfil, string>> = {};
const get = (perfil: Perfil, ruta: string) => request(app).get(`/companies/${E}${ruta}`).set('Authorization', `Bearer ${token[perfil]}`);

// Quien entra en cada lectura. S = entra (no 403), - = 403.
//                                                              admin contable ventas lectura tesoreria compras
const TABLA: Array<[string, string, string]> = [
  ['panel: resumen (ingresos, gastos, resultado)', '/movements/stats/summary?anio=2026', 'S S - S S -'],
  ['panel: IVA y retenciones', '/movements/stats/fiscal?anio=2026', 'S S - S S -'],
  ['panel: gastos por categoria', '/movements/stats/by-category?anio=2026', 'S S - S S -'],
  ['panel: evolucion mensual', '/movements/stats/by-month?anio=2026', 'S S - S S -'],
  ['panel: ventas por cliente', '/movements/stats/ingresos-por-cliente?anio=2026', 'S S S S S -'],
  ['panel: gastos por proveedor', '/movements/stats/gastos-por-proveedor?anio=2026', 'S S - S S -'],
  ['panel: ultimas facturas', '/movements/stats/ultimas-facturas?anio=2026', 'S S - S S -'],
  ['panel: cobros de clientes', '/income-invoices/stats/cobros?anio=2026', 'S S S S - -'],
  ['panel: ventas sin asiento', '/income-invoices/control/sin-asiento?anio=2026', 'S S S S - -'],
  ['panel: certificado de VERI*FACTU', '/verifactu/red-seguridad', 'S - S S - -'],
  ['nominas del mes', '/nominas?ejercicio=2026', 'S S - - - -'],
  ['coste de personal', '/nominas/informes/coste?ejercicio=2026', 'S S - - - -'],
  ['trabajadores', '/empleados', 'S S - - - -'],
  ['perdidas y ganancias', '/informes-contables/perdidas-ganancias?ejercicio=2026', 'S S - S - -'],
  ['balance', '/informes-contables/balance?ejercicio=2026', 'S S - S - -'],
  ['libro diario', '/informes-contables/diario?ejercicio=2026', 'S S - S - -'],
  ['libro mayor', '/informes-contables/mayor?ejercicio=2026', 'S S - S - -'],
  ['reglas contables (mapa de cuentas)', '/reglas-contables', 'S S - S - -'],
  ['compras', '/expense-invoices', 'S S - S - S'],
  ['proveedores', '/proveedores', 'S S - S - S'],
  ['tesoreria: resumen', '/treasury/summary', 'S S - S S -'],
  ['tesoreria: cuentas bancarias', '/treasury/bank-accounts', 'S S - S S -'],
  ['tesoreria: cobros y pagos', '/treasury/movimientos', 'S S - S S -'],
  ['cuentas para cobrar o pagar', '/bancos/cuentas', 'S S S S S S'],
  ['clientes', '/clientes', 'S S S S - -'],
  ['facturas emitidas', '/income-invoices', 'S S S S - -'],
  ['productos', '/productos', 'S S S S - -'],
];

describeBd('datos por perfil con la app real (bloque 7, tanda A)', () => {
  beforeAll(async () => {
    E = (await prisma.company.create({ data: { name: `Perfiles ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    const cuenta = await prisma.bankAccount.create({ data: { companyId: E, iban: IBAN, bancoNombre: 'Banco de prueba', subcuentaCodigo: '5720001' }, select: { id: true } });
    // Un movimiento, para que el listado de cobros y pagos lleve la cuenta (y su IBAN) en cada fila.
    await prisma.bankMovement.create({ data: { companyId: E, cuentaBancariaId: cuenta.id, fecha: '2026-03-10', importe: 100, concepto: 'Cobro de prueba', origen: 'csv' } });
    await prisma.product.create({ data: { companyId: E, referencia: 'P1', descripcion: 'Producto', precio: 10, precioCompra: 6.5 } });
    proveedorId = (
      await prisma.supplier.create({
        data: { companyId: E, nombreFiscal: `Proveedor ${SUFIJO}`, nifCif: 'B12345674', bankAccounts: { create: { iban: IBAN_PROVEEDOR, banco: 'Banco' } } } as never,
        select: { id: true },
      })
    ).id;
    await prisma.supplierAudit.create({
      data: { supplierId: proveedorId, tipoAccion: 'create', campo: 'cuenta_bancaria', valorNuevo: IBAN_PROVEEDOR, descripcion: `Cuenta bancaria ${IBAN_PROVEEDOR} creada` },
    });
    const hash = await hashPassword(CONTRASENA);
    for (const perfil of PERFILES) {
      const medida = A_MEDIDA[perfil];
      const email = `${perfil}-${SUFIJO}@test.local`;
      await prisma.user.create({
        data: { email, passwordHash: hash, memberships: { create: { companyId: E, role: medida ? 'contable' : (perfil as 'admin'), ...(medida ? { permisosPersonalizados: medida } : {}) } } },
      });
      token[perfil] = (await authService.login({ email, password: CONTRASENA })).token;
    }
  });

  afterAll(async () => {
    const ids = (await prisma.user.findMany({ where: { email: { endsWith: `-${SUFIJO}@test.local` } }, select: { id: true } })).map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: ids } }, { companyId: E }] } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.supplierAudit.deleteMany({ where: { supplierId: proveedorId } });
    await prisma.supplier.deleteMany({ where: { companyId: E } });
    await prisma.product.deleteMany({ where: { companyId: E } });
    await prisma.bankAccount.deleteMany({ where: { companyId: E } });
    await prisma.company.deleteMany({ where: { id: E } });
  });

  describe('quien entra en cada tarjeta y listado', () => {
    it.each(TABLA)('%s', async (_nombre, ruta, fila) => {
      const esperado = fila.trim().split(/\s+/);
      const visto: string[] = [];
      for (const perfil of PERFILES) {
        const r = await get(perfil, ruta);
        expect(r.status).toBeLessThan(500);
        visto.push(r.status === 403 ? '-' : 'S');
      }
      expect(Object.fromEntries(PERFILES.map((p, i) => [p, visto[i]]))).toEqual(Object.fromEntries(PERFILES.map((p, i) => [p, esperado[i]])));
    });
  });

  describe('que recibe cada uno', () => {
    // D26: el total (sin nombres) tambien con Contabilidad en lectura (Solo lectura); con solo Tesoreria, no.
    it('el coste de las nominas del panel, con Nominas o con Contabilidad; con solo Tesoreria, no', async () => {
      const incluidas: Record<string, unknown> = {};
      for (const perfil of ['admin', 'contable', 'solo_lectura', 'tesoreria'] as Perfil[]) {
        incluidas[perfil] = (await get(perfil, '/movements/stats/summary?anio=2026')).body.data.nominasIncluidas;
      }
      expect(incluidas).toEqual({ admin: true, contable: true, solo_lectura: true, tesoreria: false });
    });

    it('nadie recibe el IBAN de la empresa entero en un listado, salvo el administrador en sus cuentas', async () => {
      const rutas = ['/bancos/cuentas', '/treasury/summary', '/treasury/bank-accounts', '/treasury/movimientos', '/ajustes-facturacion', '/cuadre-bancos?ejercicio=2026'];
      const conIban: string[] = [];
      for (const perfil of PERFILES) {
        for (const ruta of rutas) {
          const r = await get(perfil, ruta);
          if (JSON.stringify(r.body).includes(IBAN)) conIban.push(`${perfil} ${ruta}`);
        }
      }
      // El administrador da de alta las cuentas y elige la que se imprime en la factura; Ventas, solo esto ultimo.
      expect(conIban.sort()).toEqual(['admin /ajustes-facturacion', 'admin /treasury/bank-accounts', 'ventas /ajustes-facturacion']);
      const filas = (await get('tesoreria', '/treasury/movimientos')).body.data.items;
      expect(filas).toEqual([expect.objectContaining({ concepto: 'Cobro de prueba', cuentaBancaria: expect.objectContaining({ iban: 'ES** **** **** 1332' }) })]);
      const cuentas = (await get('ventas', '/bancos/cuentas')).body.data;
      expect(cuentas).toEqual([expect.objectContaining({ iban: 'ES** **** **** 1332', subcuentaValida: true })]);
      expect(cuentas[0].subcuentaCodigo).toBeUndefined();
    });

    it('el IBAN de un proveedor, entero solo con Compras en escritura', async () => {
      const rutas = [`/proveedores/${proveedorId}/bank-accounts`, `/proveedores/${proveedorId}/audit-trail`, `/proveedores/${proveedorId}/export?formato=json&incluirCuentasBancarias=true`];
      const conIban: string[] = [];
      for (const perfil of PERFILES) {
        for (const ruta of rutas) {
          const r = await get(perfil, ruta);
          if ((r.text ?? JSON.stringify(r.body)).includes(IBAN_PROVEEDOR)) conIban.push(`${perfil} ${ruta.split('/').pop()!.split('?')[0]}`);
        }
      }
      expect(conIban.sort()).toEqual(['admin audit-trail', 'admin bank-accounts', 'admin export', 'contable audit-trail', 'contable bank-accounts', 'contable export']);
      const lector = (await get('solo_lectura', `/proveedores/${proveedorId}/bank-accounts`)).body.data;
      expect(lector).toEqual([expect.objectContaining({ iban: 'ES** **** **** 6789' })]);
    });

    it('el precio de compra de un producto no llega a Ventas; a Contabilidad si', async () => {
      const coste: Record<string, unknown> = {};
      for (const perfil of ['admin', 'contable', 'ventas', 'solo_lectura'] as Perfil[]) {
        const r = await get(perfil, '/productos');
        coste[perfil] = r.body.data.items[0].precioCompra ?? 'no';
      }
      expect(coste).toEqual({ admin: 6.5, contable: 6.5, ventas: 'no', solo_lectura: 6.5 });
    });
  });
});
