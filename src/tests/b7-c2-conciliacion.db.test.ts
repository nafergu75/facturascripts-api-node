/**
 * Bloque 7, tanda C2: conciliación bancaria por la ruta HTTP de la pantalla, con la
 * app REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 *
 *  (a) los tres movimientos que quedaban en la prueba ficticia (dos cobros de
 *      noviembre con su factura propuesta y la comisión de mantenimiento de
 *      -18,15) y un traspaso entre cuentas propias: cada uno tiene vía de principio
 *      a fin (GET …/propuestas y POST …/reconcile) y queda conciliado con su
 *      asiento cuadrado;
 *  (b) «Ya está apuntado» (tipoOrigen 'asiento') no crea un segundo asiento, ni
 *      repetido ni a la vez; y una factura no se cobra dos veces;
 *  (c) la comisión eligiendo cuenta: qué cuentas valen, qué apunta y cómo se deshace.
 *
 * Los tests marcados «FALLO REAL» (it.failing) describen lo que el código debería
 * hacer y hoy no hace: no se arreglan aquí.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { crearAsientoConApuntes } from '../services/asientos.service';
import { authService } from '../services/auth.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { listarCobros } from '../services/cobrosPagos.service';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { cambiarEstadoPeriodo } from '../services/periodos.service';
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

const SUF = `${Date.now()}${randomBytes(3).toString('hex')}`;
const E = `b7c2-${SUF}`;
const OTRA = `b7c2-${SUF}-otra`;
const CONTRASENA = randomBytes(18).toString('base64url');
const BANCO = '57200001';
const BANCO2 = '57200002';
/** Cuenta que solo existe en el plan de la OTRA empresa. */
const CUENTA_AJENA = '62600099';
/** Cuenta del plan de esta empresa, desactivada. */
const CUENTA_DESACTIVADA = '62900077';

let bancoId: string;
let banco2Id: string;
let bancoOtra: string;
let clientes: string[] = [];
let tkAdmin = '';
let tkLectura = '';
let idAdmin = '';

type Cuerpo = { data?: any; message?: string; details?: { campo?: string; codigo?: string } };
type Respuesta = { status: number; body: Cuerpo };

const ruta = (r: string, empresa = E) => `/companies/${empresa}/treasury${r}`;
const post = (r: string, body: unknown, tk = tkAdmin): Promise<Respuesta> =>
  request(app).post(ruta(r)).set('Authorization', `Bearer ${tk}`).send(body as object).then((x) => ({ status: x.status, body: x.body as Cuerpo }));
const get = (r: string, tk = tkAdmin): Promise<Respuesta> =>
  request(app).get(ruta(r)).set('Authorization', `Bearer ${tk}`).then((x) => ({ status: x.status, body: x.body as Cuerpo }));
const conciliar = (movId: string, tipoOrigen: string, origenId: string, tk = tkAdmin) => post(`/movements/${movId}/reconcile`, { tipoOrigen, origenId }, tk);
const propuestas = (movId: string, tk = tkAdmin) => get(`/movements/${movId}/propuestas`, tk);
const deshacer = (movId: string, body: unknown = {}, tk = tkAdmin) => post(`/movements/${movId}/unreconcile`, body, tk);

const movimiento = async (fecha: string, importe: number, concepto = 'Movimiento', cuentaBancariaId = bancoId, companyId = E) =>
  (await prisma.bankMovement.create({ data: { companyId, cuentaBancariaId, fecha, importe, concepto, origen: 'csv' } })).id;
const mov = (id: string) => prisma.bankMovement.findUniqueOrThrow({ where: { id } });
const numAsientos = (companyId = E) => prisma.journalEntry.count({ where: { companyId } });
const numLineas = (companyId = E) => prisma.journalEntryLine.count({ where: { companyId } });
/** Asientos que ha creado la conciliación contra cuenta de un movimiento (y su contraasiento). */
const asientosDe = (movId: string) => prisma.journalEntry.findMany({ where: { companyId: E, invoiceId: movId }, include: { lineas: true }, orderBy: { createdAt: 'asc' } });
type Linea = { accountCode: string; debe: unknown; haber: unknown };
const apuntes = (lineas: Linea[]) => lineas.map((l) => [l.accountCode, Number(l.debe), Number(l.haber)] as [string, number, number]).sort();
const centimos = (n: number) => Math.round(n * 100);
function cuadra(lineas: Linea[]): boolean {
  const debe = lineas.reduce((s, l) => s + centimos(Number(l.debe)), 0);
  const haber = lineas.reduce((s, l) => s + centimos(Number(l.haber)), 0);
  return debe > 0 && debe === haber;
}

/** Asiento ya apuntado a mano que mueve la 572 del banco por ese importe (con su signo). */
async function asiento(fecha: string, importe: number, contra = '555'): Promise<string> {
  const n = Math.abs(importe);
  const r = await crearAsientoConApuntes(E, {
    fecha,
    concepto: `Apunte de ${importe}`,
    origen: 'AJUSTE_MANUAL',
    apuntes: [
      { subcuenta: BANCO, debe: importe > 0 ? n : 0, haber: importe > 0 ? 0 : n, concepto: 'Banco' },
      { subcuenta: contra, debe: importe > 0 ? 0 : n, haber: importe > 0 ? n : 0, concepto: 'Contrapartida' },
    ],
  });
  return String(r.asiento.idasiento);
}

async function venta(cliente: number, fecha: string, lineas: Array<{ descripcion: string; cantidad: number; precioUnitario: number; tipoIva: number }>) {
  const f = await incomeInvoicesService.crearIngreso({ companyId: E, customer: { id: clientes[cliente] }, fechaEmision: fecha, fechaVencimiento: '2099-12-31', lineas });
  const guardada = await prisma.incomeInvoice.findUniqueOrThrow({ where: { id: f.id }, select: { id: true, numeroCompleto: true, totalFactura: true } });
  return { id: guardada.id, numero: guardada.numeroCompleto ?? '', total: Number(guardada.totalFactura) };
}

/** Borra todo lo de las dos empresas de este fichero (y solo eso). */
async function limpiar(): Promise<void> {
  const empresas = [E, OTRA];
  const usuarios = (await prisma.user.findMany({ where: { email: { endsWith: `-${SUF}@test.local` } }, select: { id: true } })).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: usuarios } }, { companyId: { in: empresas } }] } });
  const modelos = Prisma.dmmf.datamodel.models.filter((m) => m.name !== 'Company' && m.fields.some((f) => f.name === 'companyId'));
  // Varias pasadas: las tablas con claves ajenas entre ellas se vacían cuando ya no las apunta nadie.
  for (let pasada = 0; pasada < 6; pasada++) {
    let quedan = 0;
    for (const m of modelos) {
      const tabla = (prisma as unknown as Record<string, { deleteMany: (a: unknown) => Promise<unknown> }>)[m.name.charAt(0).toLowerCase() + m.name.slice(1)];
      try {
        await tabla.deleteMany({ where: { companyId: { in: empresas } } });
      } catch {
        quedan += 1;
      }
    }
    if (!quedan) break;
  }
  await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
  await prisma.company.deleteMany({ where: { id: { in: empresas } } });
}

describeBd('conciliación bancaria por la ruta de la pantalla (bloque 7, C2)', () => {
  beforeAll(async () => {
    for (const id of [E, OTRA]) {
      await prisma.company.create({ data: { id, name: `Empresa ${id}`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k', isActive: true } });
      await prisma.legalConfig.create({ data: { companyId: id, denominacion: `Empresa ${id}`, nif: 'B10000008' } });
      await asegurarPlanContableEmpresa(id);
      await prisma.chartOfAccounts.createMany({
        data: [BANCO, BANCO2].map((codigo) => ({ companyId: id, codigo, nombre: `Banco ${codigo}`, grupo: 5, nivel: 4, naturaleza: 'ACTIVO', tipoUso: 'BALANCE' })),
      });
    }
    const cuentaGasto = { grupo: 6, nivel: 4, naturaleza: 'GASTO', tipoUso: 'PYG', esBasePGC: false, esPersonalizadaEmpresa: true };
    await prisma.chartOfAccounts.create({ data: { companyId: OTRA, codigo: CUENTA_AJENA, nombre: 'Comisiones de la otra empresa', ...cuentaGasto } });
    await prisma.chartOfAccounts.create({ data: { companyId: E, codigo: CUENTA_DESACTIVADA, nombre: 'Cuenta desactivada', ...cuentaGasto, activo: false } });
    const cuenta = async (companyId: string, iban: string, subcuentaCodigo: string) =>
      (await prisma.bankAccount.create({ data: { companyId, iban, subcuentaCodigo, bancoNombre: 'Banco' } })).id;
    bancoId = await cuenta(E, 'ES9121000418450200051332', BANCO);
    banco2Id = await cuenta(E, 'ES6000491500051234567892', BANCO2);
    bancoOtra = await cuenta(OTRA, 'ES1001822370420201234567', BANCO);
    clientes = [
      (await prisma.customer.create({ data: { companyId: E, nombreFiscal: 'Reformas Inventadas SL', nifCif: 'B20000006' } })).id,
      (await prisma.customer.create({ data: { companyId: E, nombreFiscal: 'Obras de Mentira SL', nifCif: 'B30000004' } })).id,
    ];
    const hash = await hashPassword(CONTRASENA);
    for (const [role, guardar] of [
      ['admin', (t: string) => (tkAdmin = t)],
      ['solo_lectura', (t: string) => (tkLectura = t)],
    ] as const) {
      const email = `${role}-${SUF}@test.local`;
      const u = await prisma.user.create({ data: { email, passwordHash: hash, memberships: { create: { companyId: E, role } } }, select: { id: true } });
      if (role === 'admin') idAdmin = u.id;
      guardar((await authService.login({ email, password: CONTRASENA })).token);
    }
  }, 120_000);

  afterAll(async () => {
    await limpiar();
  }, 120_000);

  // ---------------------------------------------------------------------------------
  describe('(a) los movimientos que quedaban en la prueba ficticia tienen vía de principio a fin', () => {
    // Las dos ventas de noviembre de la siembra (prueba-ficticia/siembra.cjs:53): entran en el
    // extracto el 05/12/2026 como «TRANSFERENCIA <número>» sin haber registrado el cobro.
    const COBROS: Array<[string, number, string, Array<{ descripcion: string; cantidad: number; precioUnitario: number; tipoIva: number }>, number]> = [
      ['primer cobro de noviembre (6.751,80)', 0, '2026-11-08', [{ descripcion: 'Azulejo blanco 20x20', cantidad: 310, precioUnitario: 18, tipoIva: 21 }], 6751.8],
      [
        'segundo cobro de noviembre (5.136,45)',
        1,
        '2026-11-16',
        [
          { descripcion: 'Pavimento gres 60x60', cantidad: 150, precioUnitario: 27.5, tipoIva: 21 },
          { descripcion: 'Transporte', cantidad: 1, precioUnitario: 120, tipoIva: 21 },
        ],
        5136.45,
      ],
    ];
    const ventas: Array<{ id: string; numero: string; total: number }> = [];

    beforeAll(async () => {
      for (const [, cliente, fecha, lineas] of COBROS) ventas.push(await venta(cliente, fecha, lineas));
    }, 60_000);

    it.each(COBROS.map((c, i) => [c[0], i, c[4]] as [string, number, number]))(
      '%s: la pantalla propone su factura, se concilia con ella y queda el cobro con su asiento cuadrado',
      async (_nombre, i, importe) => {
        const f = ventas[i];
        expect(f.total).toBe(importe);
        const m = await movimiento('2026-12-05', importe, `TRANSFERENCIA ${f.numero}`);
        const antes = await numAsientos();

        const p = await propuestas(m);
        expect(p.status).toBe(200);
        const propuesta = p.body.data.facturas[0];
        expect(propuesta).toMatchObject({ id: f.id, tipoOrigen: 'factura_ingreso', pendiente: importe, exacta: true });

        const r = await conciliar(m, propuesta.tipoOrigen, propuesta.id);
        expect(r.status).toBe(201);
        expect(r.body.data).toMatchObject({ movimientoConciliado: true });

        // Un cobro, por el importe del movimiento, y la factura cobrada del todo.
        const cobros = await listarCobros(E, 'INGRESO', f.id);
        expect(cobros).toMatchObject({ importeCobrado: importe, importePendiente: 0 });
        expect(cobros.cobros).toHaveLength(1);
        expect(cobros.cobros[0].id).toBe(r.body.data.cobroId);
        expect(await mov(m)).toMatchObject({ conciliado: true, referencia: `cobro:${cobros.cobros[0].id}` });

        // Su asiento: uno solo, cuadrado, con la 572 del banco al debe y el cliente (43x) al haber.
        expect(await numAsientos()).toBe(antes + 1);
        const asientoCobro = await prisma.journalEntry.findUniqueOrThrow({ where: { id: cobros.cobros[0].asientoId! }, include: { lineas: true } });
        expect(asientoCobro.estado).toBe('POSTED');
        expect(asientoCobro.fecha.toISOString().slice(0, 10)).toBe('2026-12-05');
        expect(cuadra(asientoCobro.lineas)).toBe(true);
        const lineas = apuntes(asientoCobro.lineas);
        expect(lineas).toContainEqual([BANCO, importe, 0]);
        expect(lineas.filter((l) => l[0].startsWith('43') && l[2] === importe)).toHaveLength(1);

        // Ya no está en la lista de pendientes: no se le proponen más cosas.
        expect((await propuestas(m)).status).toBe(409);
      },
      60_000,
    );

    it('la comisión de mantenimiento de -18,15: sin factura que proponer, se apunta en la 626 y queda conciliada', async () => {
      const m = await movimiento('2026-12-10', -18.15, 'COMISION MANTENIMIENTO');
      const antes = await numAsientos();
      const p = await propuestas(m);
      expect(p.status).toBe(200);
      expect(p.body.data).toMatchObject({ asientos: [], facturas: [] });

      const r = await conciliar(m, 'cuenta', '626');
      expect(r.status).toBe(201);
      expect(r.body.data).toMatchObject({ movimientoConciliado: true });
      expect(await mov(m)).toMatchObject({ conciliado: true, referencia: 'subcuenta:626' });

      expect(await numAsientos()).toBe(antes + 1);
      const [a] = await asientosDe(m);
      expect(a).toMatchObject({ estado: 'POSTED', origen: 'TESORERIA', invoiceType: 'CONCILIACION_CUENTA' });
      expect(a.fecha.toISOString().slice(0, 10)).toBe('2026-12-10');
      expect(cuadra(a.lineas)).toBe(true);
      // El gasto al debe y el banco al haber.
      expect(apuntes(a.lineas)).toEqual([
        [BANCO, 0, 18.15],
        ['626', 18.15, 0],
      ]);
      expect((await propuestas(m)).status).toBe(409);
    });

    it('un traspaso entre cuentas propias: la salida contra la 572 de la otra cuenta y la entrada se enlaza con ese mismo asiento', async () => {
      const sale = await movimiento('2026-10-14', -500, 'TRASPASO A CUENTA 2');
      const entra = await movimiento('2026-10-14', 500, 'TRASPASO DESDE CUENTA 1', banco2Id);
      const antes = await numAsientos();

      expect((await conciliar(sale, 'cuenta', BANCO2)).status).toBe(201);
      const [a] = await asientosDe(sale);
      expect(cuadra(a.lineas)).toBe(true);
      expect(apuntes(a.lineas)).toEqual([
        [BANCO, 0, 500],
        [BANCO2, 500, 0],
      ]);

      // La entrada en la otra cuenta: «Ya está apuntado» propone ese asiento y solo ese.
      const p = await propuestas(entra);
      expect(p.status).toBe(200);
      expect(p.body.data.asientos.map((x: { id: string }) => x.id)).toEqual([a.id]);
      expect((await conciliar(entra, 'asiento', a.id)).status).toBe(201);

      expect(await mov(sale)).toMatchObject({ conciliado: true, referencia: `subcuenta:${BANCO2}` });
      expect(await mov(entra)).toMatchObject({ conciliado: true, referencia: `asiento:${a.id}` });
      // Un traspaso, un asiento: el dinero no se cuenta dos veces.
      expect(await numAsientos()).toBe(antes + 1);
    });

    it('un movimiento de 0 € no se apunta contra una cuenta y sigue pendiente', async () => {
      const m = await movimiento('2026-10-15', 0, 'APUNTE SIN IMPORTE');
      const antes = await numAsientos();
      expect((await conciliar(m, 'cuenta', '626')).status).toBe(400);
      expect(await mov(m)).toMatchObject({ conciliado: false, referencia: null });
      expect(await numAsientos()).toBe(antes);
    });
  });

  // ---------------------------------------------------------------------------------
  describe('(b) «Ya está apuntado» y la factura: ni un asiento ni un cobro de más', () => {
    /** Espera a que haya `n` transacciones paradas en el bloqueo del asiento (o pasa el tiempo). */
    async function esperarBloqueadas(n: number): Promise<void> {
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 150));
        try {
          const [fila] = await prisma.$queryRaw<Array<{ c: bigint | number }>>`
            SELECT COUNT(*) AS c FROM information_schema.innodb_trx
            WHERE trx_state = 'LOCK WAIT' AND trx_query LIKE '%FROM JournalEntry WHERE id%FOR UPDATE%'`;
          if (Number(fila.c) >= n) return;
        } catch {
          // Sin permiso para mirar las transacciones: se espera el tiempo entero.
        }
      }
    }

    /**
     * Dos peticiones a la vez DE VERDAD: el test bloquea la fila del asiento, lanza las
     * dos (las dos pasan la comprobación previa y se paran en el FOR UPDATE del
     * servicio) y suelta el bloqueo. Sin esto el resultado depende de quién llega antes.
     */
    async function dosALaVez(asientoId: string, lanzar: () => Promise<Respuesta>): Promise<Respuesta[]> {
      // Con UNA conexión (como en producción) el candado del test se quedaría con la única
      // conexión y las dos peticiones no podrían entrar: aquí van una detrás de otra, que es
      // lo que pasa de verdad con una conexión, y el resultado que se exige es el mismo.
      if (new URL(process.env.DATABASE_URL ?? 'mysql://x/y').searchParams.get('connection_limit') === '1') {
        return Promise.all([lanzar(), lanzar()]);
      }
      let soltar: () => void = () => undefined;
      let avisar: () => void = () => undefined;
      const suelto = new Promise<void>((r) => (soltar = r));
      const bloqueado = new Promise<void>((r) => (avisar = r));
      const candado = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM JournalEntry WHERE id = ${asientoId} FOR UPDATE`;
          avisar();
          await suelto;
        },
        { timeout: 30_000, maxWait: 15_000 },
      );
      // Las peticiones se lanzan fuera de la transacción del test (es otra «persona»).
      await Promise.race([bloqueado, candado]);
      const enVuelo = [lanzar(), lanzar()];
      await esperarBloqueadas(2);
      soltar();
      await candado;
      return Promise.all(enVuelo);
    }

    it('enlaza con el asiento que ya existe sin crear otro, y la segunda llamada recibe 409', async () => {
      const a = await asiento('2026-05-22', -71);
      const m = await movimiento('2026-05-22', -71);
      const [antes, lineasAntes] = [await numAsientos(), await numLineas()];

      const r1 = await conciliar(m, 'asiento', a);
      expect(r1.status).toBe(201);
      expect(r1.body.data).toMatchObject({ movimientoConciliado: true, asiento: { id: a } });
      expect(await mov(m)).toMatchObject({ conciliado: true, referencia: `asiento:${a}` });
      expect(await numAsientos()).toBe(antes);
      expect(await numLineas()).toBe(lineasAntes);

      const r2 = await conciliar(m, 'asiento', a);
      expect(r2.status).toBe(409);
      expect(await numAsientos()).toBe(antes);
      expect(await numLineas()).toBe(lineasAntes);
      expect(await prisma.bankMovement.count({ where: { companyId: E, referencia: `asiento:${a}` } })).toBe(1);
      // El asiento sigue como estaba.
      expect((await prisma.journalEntry.findUniqueOrThrow({ where: { id: a } })).estado).toBe('POSTED');
    });

    it('dos llamadas a la vez sobre el mismo movimiento: una sola gana y no cambia el número de asientos', async () => {
      const a = await asiento('2026-05-23', -72);
      const m = await movimiento('2026-05-23', -72);
      const [antes, lineasAntes] = [await numAsientos(), await numLineas()];

      const r = await dosALaVez(a, () => conciliar(m, 'asiento', a));
      const estados = r.map((x) => x.status).sort();
      expect(estados[0]).toBe(201);
      expect(estados[1]).toBeGreaterThanOrEqual(400);
      expect(estados[1]).toBeLessThan(500);

      expect(await numAsientos()).toBe(antes);
      expect(await numLineas()).toBe(lineasAntes);
      expect(await prisma.bankMovement.count({ where: { companyId: E, referencia: `asiento:${a}` } })).toBe(1);
      expect(await mov(m)).toMatchObject({ conciliado: true, referencia: `asiento:${a}` });
      // Un solo rastro de «conciliado con el asiento» para este movimiento.
      expect(await prisma.auditLog.count({ where: { companyId: E, action: 'CONCILIAR_CON_ASIENTO', resourceId: m } })).toBe(1);
    });

    // B7-C2-03 (arreglado). Antes, conciliacionAsiento.service.ts:314-320: la que pierde la carrera relee el movimiento
    // ya conciliado y, en vez de 409 «ya está conciliado», recibe 400 ASIENTO_NO_CASA («ese asiento no
    // corresponde a este movimiento»), que es falso: sí corresponde, es que ya lo enlazó la otra.
    it('B7-C2-03: de dos llamadas a la vez, la que pierde recibe 409 «ya está conciliado», no «ese asiento no corresponde»', async () => {
      const a = await asiento('2026-05-24', -73);
      const m = await movimiento('2026-05-24', -73);
      const r = await dosALaVez(a, () => conciliar(m, 'asiento', a));
      expect(r.map((x) => x.status).sort()).toEqual([201, 409]);
    });

    it('dos movimientos iguales a la vez no se quedan con el mismo asiento', async () => {
      const a = await asiento('2026-05-25', -74);
      const ms = [await movimiento('2026-05-25', -74), await movimiento('2026-05-25', -74)];
      const antes = await numAsientos();
      let turno = 0;
      const r = await dosALaVez(a, () => conciliar(ms[turno++], 'asiento', a));
      expect(r.filter((x) => x.status === 201)).toHaveLength(1);
      expect(await prisma.bankMovement.count({ where: { companyId: E, referencia: `asiento:${a}` } })).toBe(1);
      expect(await prisma.bankMovement.count({ where: { id: { in: ms }, conciliado: false } })).toBe(1);
      expect(await numAsientos()).toBe(antes);
    });

    it('la misma factura dos veces con el mismo movimiento: un solo cobro y un solo asiento', async () => {
      const f = await venta(0, '2026-11-17', [{ descripcion: 'Servicio', cantidad: 1, precioUnitario: 1000, tipoIva: 21 }]);
      const m = await movimiento('2026-12-11', 1210, `TRANSFERENCIA ${f.numero}`);
      const antes = await numAsientos();

      expect((await conciliar(m, 'factura_ingreso', f.id)).status).toBe(201);
      const r2 = await conciliar(m, 'factura_ingreso', f.id);
      expect(r2.status).toBe(409); // B7-C2-04

      const cobros = await listarCobros(E, 'INGRESO', f.id);
      expect(cobros.cobros).toHaveLength(1);
      expect(cobros).toMatchObject({ importeCobrado: 1210, importePendiente: 0 });
      expect(await numAsientos()).toBe(antes + 1);
      expect(await prisma.invoicePayment.count({ where: { companyId: E, invoiceId: f.id } })).toBe(1);
    });

    it('doble clic (dos llamadas a la vez) con una factura a la que le caben dos cobros: se cobra una vez', async () => {
      // A la factura le quedan 2.420: si el movimiento no se reclamara, cabrían los dos cobros.
      const f = await venta(1, '2026-11-18', [{ descripcion: 'Servicio', cantidad: 1, precioUnitario: 2000, tipoIva: 21 }]);
      const m = await movimiento('2026-12-12', 1210);
      const antes = await numAsientos();

      const r = await Promise.all([conciliar(m, 'factura_ingreso', f.id), conciliar(m, 'factura_ingreso', f.id)]);
      const estados = r.map((x) => x.status).sort();
      expect(estados[0]).toBe(201);
      expect(estados[1]).toBe(409); // B7-C2-04

      const cobros = await listarCobros(E, 'INGRESO', f.id);
      expect(cobros.cobros).toHaveLength(1);
      expect(cobros).toMatchObject({ importeCobrado: 1210, importePendiente: 1210 });
      expect(await numAsientos()).toBe(antes + 1);
      expect((await mov(m)).referencia).toBe(`cobro:${cobros.cobros[0].id}`);
    });

    it('otro movimiento igual contra la factura ya cobrada: se rechaza, no hay segundo cobro y sigue pendiente', async () => {
      const f = await venta(0, '2026-11-19', [{ descripcion: 'Servicio', cantidad: 1, precioUnitario: 300, tipoIva: 21 }]);
      const m1 = await movimiento('2026-12-13', 363);
      const m2 = await movimiento('2026-12-13', 363);
      expect((await conciliar(m1, 'factura_ingreso', f.id)).status).toBe(201);
      const antes = await numAsientos();

      const r = await conciliar(m2, 'factura_ingreso', f.id);
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
      expect((await listarCobros(E, 'INGRESO', f.id)).cobros).toHaveLength(1);
      expect(await numAsientos()).toBe(antes);
      expect(await mov(m2)).toMatchObject({ conciliado: false, referencia: null });
      // Y la pantalla ya no la propone para ese segundo movimiento.
      const p = await propuestas(m2);
      expect(p.body.data.facturas.map((x: { id: string }) => x.id)).not.toContain(f.id);
    });
  });

  // ---------------------------------------------------------------------------------
  describe('(c) la comisión eligiendo cuenta', () => {
    it('una salida contra otra cuenta válida del plan (669): el gasto al debe y la 572 al haber, por el importe exacto', async () => {
      const m = await movimiento('2026-09-10', -7.26, 'GASTOS DE TRANSFERENCIA');
      expect((await conciliar(m, 'cuenta', '669')).status).toBe(201);
      const [a] = await asientosDe(m);
      expect(cuadra(a.lineas)).toBe(true);
      expect(apuntes(a.lineas)).toEqual([
        [BANCO, 0, 7.26],
        ['669', 7.26, 0],
      ]);
      expect(await mov(m)).toMatchObject({ conciliado: true, referencia: 'subcuenta:669' });
    });

    it('una entrada (intereses a favor, 769): la 572 al debe y la cuenta al haber', async () => {
      const m = await movimiento('2026-09-11', 12.34, 'INTERESES A FAVOR');
      expect((await conciliar(m, 'cuenta', '769')).status).toBe(201);
      const [a] = await asientosDe(m);
      expect(cuadra(a.lineas)).toBe(true);
      expect(apuntes(a.lineas)).toEqual([
        [BANCO, 12.34, 0],
        ['769', 0, 12.34],
      ]);
    });

    it('una cuenta que solo está en el plan de OTRA empresa se rechaza y el movimiento sigue pendiente', async () => {
      // La cuenta existe, y activa, pero en la otra empresa.
      expect(await prisma.chartOfAccounts.count({ where: { companyId: OTRA, codigo: CUENTA_AJENA, activo: true } })).toBe(1);
      expect(await prisma.chartOfAccounts.count({ where: { companyId: E, codigo: CUENTA_AJENA } })).toBe(0);
      const m = await movimiento('2026-09-12', -18.15, 'COMISION');
      const antes = await numAsientos();

      const r = await conciliar(m, 'cuenta', CUENTA_AJENA);
      expect(r.status).toBe(400);
      expect(r.body.message).toMatch(/no está en el plan contable/);
      expect(r.body.details).toMatchObject({ campo: 'subcuenta' });
      expect(await mov(m)).toMatchObject({ conciliado: false, referencia: null });
      expect(await numAsientos()).toBe(antes);
      expect(await asientosDe(m)).toHaveLength(0);
      // Ni se ha colado la cuenta en el plan de esta empresa.
      expect(await prisma.chartOfAccounts.count({ where: { companyId: E, codigo: CUENTA_AJENA } })).toBe(0);
    });

    it('una cuenta desactivada se rechaza y el movimiento sigue pendiente', async () => {
      const m = await movimiento('2026-09-13', -18.15, 'COMISION');
      const antes = await numAsientos();
      const r = await conciliar(m, 'cuenta', CUENTA_DESACTIVADA);
      expect(r.status).toBe(400);
      expect(r.body.message).toMatch(/desactivada/);
      expect(r.body.details).toMatchObject({ campo: 'subcuenta' });
      expect(await mov(m)).toMatchObject({ conciliado: false, referencia: null });
      expect(await numAsientos()).toBe(antes);
    });

    it.each([['6'], ['62']])('el grupo o subgrupo %s (1-2 dígitos) se rechaza y el movimiento sigue pendiente', async (codigo) => {
      // Está en el plan de la empresa: lo que lo impide es que no lleva apuntes.
      expect(await prisma.chartOfAccounts.count({ where: { companyId: E, codigo } })).toBe(1);
      const m = await movimiento('2026-09-14', -18.15, 'COMISION');
      const antes = await numAsientos();
      const r = await conciliar(m, 'cuenta', codigo);
      expect(r.status).toBe(400);
      expect(r.body.message).toMatch(/grupo o subgrupo/);
      expect(r.body.details).toMatchObject({ campo: 'subcuenta' });
      expect(await mov(m)).toMatchObject({ conciliado: false, referencia: null });
      expect(await numAsientos()).toBe(antes);
    });

    it('deshacer con el mes abierto: el asiento queda anulado (REVERSED) y el movimiento vuelve a pendiente', async () => {
      const m = await movimiento('2026-09-15', -18.15, 'COMISION MANTENIMIENTO');
      expect((await conciliar(m, 'cuenta', '626')).status).toBe(201);
      const antes = await numAsientos();

      const r = await deshacer(m);
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject({ movimientoConciliado: false, contraasiento: null });
      const [a] = await asientosDe(m);
      expect(a.estado).toBe('REVERSED');
      expect(r.body.data.asientoRevertido).toBe(a.numeroAsiento);
      expect(await mov(m)).toMatchObject({ conciliado: false, referencia: null });
      expect(await numAsientos()).toBe(antes);
      // Vuelve a la lista de pendientes y se puede conciliar otra vez.
      expect((await propuestas(m)).status).toBe(200);
      expect((await conciliar(m, 'cuenta', '626')).status).toBe(201);
    });

    it('deshacer con el mes cerrado: contraasiento que devuelve el gasto y el banco, y el movimiento vuelve a pendiente', async () => {
      const m = await movimiento('2026-07-10', -18.15, 'COMISION MANTENIMIENTO');
      expect((await conciliar(m, 'cuenta', '626')).status).toBe(201);
      const [original] = await asientosDe(m);
      await cambiarEstadoPeriodo(E, 2026, 7, 'bloqueado');
      const antes = await numAsientos();

      const r = await deshacer(m, { fecha: '2026-08-03' });
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject({ movimientoConciliado: false, asientoRevertido: null });
      expect(r.body.data.contraasiento).not.toBeNull();
      expect(await numAsientos()).toBe(antes + 1);

      const contra = await prisma.journalEntry.findUniqueOrThrow({ where: { id: r.body.data.contraasiento.id }, include: { lineas: true } });
      expect(contra.estado).toBe('POSTED');
      expect(contra.fecha.toISOString().slice(0, 10)).toBe('2026-08-03');
      expect(cuadra(contra.lineas)).toBe(true);
      // Al revés que el original: el banco al debe y el gasto al haber.
      expect(apuntes(contra.lineas)).toEqual([
        [BANCO, 18.15, 0],
        ['626', 0, 18.15],
      ]);
      // El original sigue en su mes cerrado, sin tocar, y ya no cuenta como la conciliación viva.
      expect(await prisma.journalEntry.findUniqueOrThrow({ where: { id: original.id } })).toMatchObject({ estado: 'POSTED', invoiceType: 'CONCILIACION_CUENTA_ANULADA' });
      // Entre los dos, el gasto y el banco quedan a cero.
      const neto = await prisma.journalEntryLine.groupBy({ by: ['accountCode'], where: { entryId: { in: [original.id, contra.id] } }, _sum: { debe: true, haber: true } });
      for (const c of neto) expect(centimos(Number(c._sum.debe)) - centimos(Number(c._sum.haber))).toBe(0);
      expect(await mov(m)).toMatchObject({ conciliado: false, referencia: null });
      // Y queda en la auditoría quién lo deshizo.
      expect(await prisma.auditLog.count({ where: { companyId: E, action: 'DESHACER_CONCILIACION_CUENTA', resourceId: m, userId: idAdmin } })).toBe(1);
    });

    it('deshacer con el mes cerrado y sin fecha de anulación abierta no deja nada a medias', async () => {
      // El mes de julio ya está bloqueado por el test anterior; se concilia antes de bloquear junio.
      const m = await movimiento('2026-06-10', -18.15, 'COMISION MANTENIMIENTO');
      expect((await conciliar(m, 'cuenta', '626')).status).toBe(201);
      await cambiarEstadoPeriodo(E, 2026, 6, 'bloqueado');
      const antes = await numAsientos();
      // La fecha de anulación cae en julio, que está bloqueado.
      const r = await deshacer(m, { fecha: '2026-07-15' });
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
      expect(await numAsientos()).toBe(antes);
      expect(await mov(m)).toMatchObject({ conciliado: true, referencia: 'subcuenta:626' });
      expect((await asientosDe(m))[0]).toMatchObject({ estado: 'POSTED', invoiceType: 'CONCILIACION_CUENTA' });
    });

    // B7-C2-01 (arreglado). Antes, conciliacionConfirmar.service.ts:136-140: no se comparaba la cuenta elegida con la
    // subcuenta del propio banco: sale un asiento de la 572 contra sí misma (no mueve nada) y el
    // movimiento queda «conciliado» sin contrapartida.
    it('B7-C2-01: la MISMA 572 del banco como contrapartida se rechaza y el movimiento sigue pendiente', async () => {
      const m = await movimiento('2026-09-16', -18.15, 'COMISION');
      const antes = await numAsientos();
      const r = await conciliar(m, 'cuenta', BANCO);
      expect(r.status).toBe(400);
      expect(await mov(m)).toMatchObject({ conciliado: false, referencia: null });
      expect(await numAsientos()).toBe(antes);
    });

    // B7-C2-02 (arreglado). Antes, conciliacionConfirmar.service.ts:118-178 no llamaba a registrarAuditoria y
    // treasury.service.ts:333 ni le pasa el usuario. Enlazar con un asiento sí deja rastro (test siguiente).
    it('B7-C2-02: conciliar contra una cuenta deja rastro en la auditoría (quién y qué movimiento)', async () => {
      const m = await movimiento('2026-09-17', -18.15, 'COMISION');
      expect((await conciliar(m, 'cuenta', '626')).status).toBe(201);
      const rastro = await prisma.auditLog.findMany({ where: { companyId: E, resourceType: 'BankMovement', resourceId: m } });
      expect(rastro).toHaveLength(1);
      expect(rastro[0]).toMatchObject({ action: 'CONCILIAR_CON_CUENTA', userId: idAdmin });
      expect(rastro[0].meta).toMatchObject({ subcuenta: '626' });
    });

    it('enlazar con un asiento («Ya está apuntado») sí deja rastro en la auditoría, con el usuario', async () => {
      const a = await asiento('2026-09-18', -19);
      const m = await movimiento('2026-09-18', -19);
      expect((await conciliar(m, 'asiento', a)).status).toBe(201);
      const rastro = await prisma.auditLog.findMany({ where: { companyId: E, resourceType: 'BankMovement', resourceId: m } });
      expect(rastro).toHaveLength(1);
      expect(rastro[0]).toMatchObject({ action: 'CONCILIAR_CON_ASIENTO', userId: idAdmin });
    });
  });

  // ---------------------------------------------------------------------------------
  describe('quién puede y sobre qué', () => {
    it('solo lectura (sin tesoreria:write) no ve propuestas, ni concilia, ni deshace', async () => {
      const m = await movimiento('2026-09-20', -18.15, 'COMISION');
      const antes = await numAsientos();
      expect((await propuestas(m, tkLectura)).status).toBe(403);
      expect((await conciliar(m, 'cuenta', '626', tkLectura)).status).toBe(403);
      expect(await mov(m)).toMatchObject({ conciliado: false, referencia: null });
      expect(await numAsientos()).toBe(antes);

      expect((await conciliar(m, 'cuenta', '626')).status).toBe(201);
      expect((await deshacer(m, {}, tkLectura)).status).toBe(403);
      expect((await mov(m)).conciliado).toBe(true);
    });

    it('un movimiento de otra empresa ni se propone ni se concilia desde esta', async () => {
      const ajeno = await movimiento('2026-09-21', -18.15, 'COMISION AJENA', bancoOtra, OTRA);
      const [antes, antesOtra] = [await numAsientos(), await numAsientos(OTRA)];
      expect((await propuestas(ajeno)).status).toBe(404);
      for (const [tipo, id] of [
        ['cuenta', '626'],
        ['asiento', 'no-existe'],
      ]) {
        const r = await conciliar(ajeno, tipo, id);
        expect([400, 404]).toContain(r.status);
      }
      expect((await deshacer(ajeno)).status).toBe(404);
      expect(await mov(ajeno)).toMatchObject({ conciliado: false, referencia: null });
      expect(await numAsientos()).toBe(antes);
      expect(await numAsientos(OTRA)).toBe(antesOtra);
      // Y el administrador de esta empresa no entra por la ruta de la otra.
      const r = await request(app).post(ruta(`/movements/${ajeno}/reconcile`, OTRA)).set('Authorization', `Bearer ${tkAdmin}`).send({ tipoOrigen: 'cuenta', origenId: '626' });
      expect(r.status).toBe(403);
      expect((await mov(ajeno)).conciliado).toBe(false);
    });

    it('sin decir con qué, o con un tipo que no existe, no se concilia nada', async () => {
      const m = await movimiento('2026-09-22', -18.15, 'COMISION');
      expect((await conciliar(m, 'cuenta', '   ')).status).toBe(400);
      expect((await conciliar(m, 'lo-que-sea', '626')).status).toBe(400);
      expect((await mov(m)).conciliado).toBe(false);
    });
  });
});
