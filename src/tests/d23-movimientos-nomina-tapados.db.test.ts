/**
 * D23: quien lleva Tesorería (o lee Contabilidad) sin permiso de Nóminas no ve el texto
 * del banco de los movimientos que son pago de nóminas: en todas las salidas sale
 * «Pago de nóminas», y esos movimientos no se encuentran buscando por texto. Quien tiene
 * Nóminas lo ve todo como siempre.
 *
 * Se consideran pago de nóminas: los conciliados al pagar las nóminas, los enlazados con el
 * asiento de ese pago, los conciliados contra una cuenta de sueldos (640, 465…) y los que
 * llevan la categoría de tesorería «Nóminas» (también en una parte de un desglose). Un cargo
 * sin conciliar ni clasificar no se distingue de cualquier otro y conserva su texto.
 *
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { crearAsientoConApuntes } from '../services/asientos.service';
import { authService } from '../services/auth.service';
import { hashPassword } from '../utils/password';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

// IBAN de ejemplo de los manuales (no es la cuenta de nadie).
const IBAN = 'ES9121000418450200051332';
const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const CONTRASENA = randomBytes(18).toString('base64url');
const TAPADO = 'Pago de nóminas';
/** Apellidos inventados que van en el texto del banco de los pagos de nómina. */
const NOMBRES = ['GARCIA', 'PEREZ', 'MARTINEZ', 'DOMINGUEZ', 'TORRES'];

/** T-02: la referencia que trae el extracto (4.ª columna del CSV) también puede llevar el nombre. */
const REFERENCIA_BANCO = 'NOMINA MARTINEZ SOLER EVA';

let e: EmpresaDePrueba;
let bancoId = '';
let tkTesorero = '';
let tkLector = '';
const usuarios: string[] = [];
/** Los movimientos de la prueba, por nombre. */
const m: Record<'pago' | 'asiento' | 'luz' | 'categoria' | 'cuenta' | 'desglose', string> = { pago: '', asiento: '', luz: '', categoria: '', cuenta: '', desglose: '' };

type Respuesta = { status: number; body: any; text: string };
const pide = (tk: string, verbo: 'get' | 'put' | 'post', ruta: string, cuerpo?: object): Promise<Respuesta> => {
  const r = request(app)[verbo](`/companies/${e.id}${ruta}`).set('Authorization', `Bearer ${tk}`);
  return (cuerpo ? r.send(cuerpo) : r).then((x) => ({ status: x.status, body: x.body, text: x.text }));
};

async function usuario(nombre: string, permisos: string[]): Promise<string> {
  const email = `d23-${nombre}-${SUFIJO}@test.local`;
  const u = await prisma.user.create({
    data: { email, passwordHash: await hashPassword(CONTRASENA), memberships: { create: { companyId: e.id, role: 'contable', permisosPersonalizados: permisos } } },
    select: { id: true },
  });
  usuarios.push(u.id);
  return (await authService.login({ email, password: CONTRASENA })).token;
}

const movimiento = async (fecha: string, importe: number, concepto: string, extra: { conciliado?: boolean; referencia?: string; categoriaId?: string } = {}) =>
  (await prisma.bankMovement.create({ data: { companyId: e.id, cuentaBancariaId: bancoId, fecha, importe, concepto, origen: 'csv', ...extra } })).id;

/** Texto por movimiento de una lista de movimientos de la respuesta. */
const conceptos = (lista: Array<{ id: string; concepto: string }>) => Object.fromEntries(lista.map((x) => [x.id, x.concepto]));
const sinNombres = (texto: string) => NOMBRES.forEach((n) => expect(texto).not.toContain(n));
const TAPADOS = () => ({ [m.pago]: TAPADO, [m.asiento]: TAPADO, [m.categoria]: TAPADO, [m.cuenta]: TAPADO, [m.desglose]: TAPADO, [m.luz]: 'RECIBO LUZ' });

describeBd('D23: el texto de los pagos de nómina no sale sin permiso de Nóminas', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d23', { planContable: true });
    const alta = await e.pide('post', '/treasury/bank-accounts', { iban: IBAN, bancoNombre: 'Banco Inventado' });
    expect(alta.status).toBe(201);
    bancoId = String(alta.body.data.id);
    const subBanco = String(alta.body.data.subcuentaCodigo);
    tkTesorero = await usuario('tesorero', ['tesoreria:read', 'tesoreria:write']);
    tkLector = await usuario('lector', ['contabilidad:read']);

    // La categoría «Nóminas» de la plantilla (se crea al pedir las categorías).
    const categorias = await e.pide('get', '/treasury/categorias');
    const nominas = (categorias.body.data as Array<{ hijas: Array<{ id: string; nombre: string }> }>).flatMap((c) => c.hijas).find((h) => h.nombre === 'Nóminas');
    expect(nominas).toBeTruthy();

    // El asiento del pago de las nóminas, ya apuntado (el movimiento se enlaza con él).
    const pago = await crearAsientoConApuntes(e.id, {
      fecha: '2026-03-31',
      concepto: 'Pago de las nóminas de marzo',
      origen: 'NOMINA_PAGO',
      invoiceType: 'NOMINA_PAGO',
      apuntes: [
        { subcuenta: '465', debe: 1400, haber: 0, concepto: 'Remuneraciones pendientes de pago' },
        { subcuenta: subBanco, debe: 0, haber: 1400, concepto: 'Banco' },
      ],
    });

    m.pago = await movimiento('2026-02-28', -1500, 'TRANSF NOMINA GARCIA LOPEZ ANA', { conciliado: true, referencia: 'nominas-pago:un-asiento' });
    m.asiento = await movimiento('2026-03-31', -1400, 'TRANSF PEREZ RUIZ LUIS', { conciliado: true, referencia: `asiento:${String(pago.asiento.idasiento)}` });
    m.luz = await movimiento('2026-03-05', -80, 'RECIBO LUZ', { referencia: 'RECIBO-77' });
    m.categoria = await movimiento('2026-04-30', -1300, 'TRANSFERENCIA MARTINEZ SOLER EVA', { categoriaId: nominas!.id, referencia: REFERENCIA_BANCO });
    m.cuenta = await movimiento('2026-04-15', -200, 'ANTICIPO DOMINGUEZ', { conciliado: true, referencia: 'subcuenta:640' });
    m.desglose = await movimiento('2026-05-31', -900, 'REMESA VARIOS TORRES');
    await prisma.bankMovementSplit.createMany({
      data: [
        { movementId: m.desglose, importe: -600, categoriaId: nominas!.id, concepto: 'Sueldo de TORRES' },
        { movementId: m.desglose, importe: -300, concepto: 'Otros' },
      ],
    });
  }, 120_000);

  afterAll(async () => {
    if (!e) return;
    await prisma.auditLog.deleteMany({ where: { userId: { in: usuarios } } });
    await prisma.membership.deleteMany({ where: { userId: { in: usuarios } } });
    await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
    await e.limpiar();
  }, 120_000);

  describe('sin permiso de Nóminas', () => {
    it('el extracto de la cuenta', async () => {
      const r = await pide(tkTesorero, 'get', `/extractos/cuentas/${bancoId}/extracto`);
      expect(r.status).toBe(200);
      const textos = (r.body.data.lineas as Array<{ concepto: string }>).map((l) => l.concepto).sort();
      expect(textos).toEqual([TAPADO, TAPADO, TAPADO, TAPADO, TAPADO, 'RECIBO LUZ'].sort());
      sinNombres(r.text);
      // Los importes y los saldos no cambian.
      expect(r.body.data).toMatchObject({ numMovimientos: 6, totalCargos: 5380, saldoFinal: -5380 });
    }, 60_000);

    it('la descarga del extracto', async () => {
      const r = await pide(tkTesorero, 'get', `/extractos/cuentas/${bancoId}/extracto.csv`);
      expect(r.status).toBe(200);
      sinNombres(r.text);
      expect(r.text.split(TAPADO).length - 1).toBe(5);
      expect(r.text).toContain('RECIBO LUZ');
    }, 60_000);

    it('los movimientos de una cuenta (la pantalla de conciliación)', async () => {
      const r = await pide(tkTesorero, 'get', `/treasury/bank-accounts/${bancoId}/movements`);
      expect(r.status).toBe(200);
      expect(conceptos(r.body.data)).toEqual(TAPADOS());
      sinNombres(r.text);
    }, 60_000);

    it('las cuentas con sus últimos movimientos pendientes', async () => {
      const r = await pide(tkTesorero, 'get', '/treasury/bank-accounts');
      expect(r.status).toBe(200);
      expect(conceptos(r.body.data[0].movimientos)).toEqual({ [m.categoria]: TAPADO, [m.desglose]: TAPADO, [m.luz]: 'RECIBO LUZ' });
      sinNombres(r.text);
    }, 60_000);

    it('la lista de movimientos de bancos, con solo Contabilidad en lectura', async () => {
      const r = await pide(tkLector, 'get', '/bancos/movimientos');
      expect(r.status).toBe(200);
      expect(conceptos(r.body.data)).toEqual(TAPADOS());
      sinNombres(r.text);
    }, 60_000);

    it('la lista de cobros y pagos, con las partes del desglose sin su texto', async () => {
      const r = await pide(tkTesorero, 'get', '/treasury/movimientos');
      expect(r.status).toBe(200);
      expect(r.body.data.total).toBe(6);
      expect(conceptos(r.body.data.items)).toEqual(TAPADOS());
      sinNombres(r.text);
    }, 60_000);

    it('T-02: la referencia del banco no sale; las internas de la conciliación, sí', async () => {
      const REFERENCIAS = { [m.pago]: 'nominas-pago:un-asiento', [m.asiento]: expect.stringMatching(/^asiento:/), [m.cuenta]: 'subcuenta:640', [m.categoria]: undefined, [m.desglose]: undefined, [m.luz]: 'RECIBO-77' };
      const referencias = (lista: Array<{ id: string; referencia?: string | null }>) => Object.fromEntries(lista.map((x) => [x.id, x.referencia ?? undefined]));
      expect(referencias((await pide(tkTesorero, 'get', `/treasury/bank-accounts/${bancoId}/movements`)).body.data)).toEqual(REFERENCIAS);
      expect(referencias((await pide(tkLector, 'get', '/bancos/movimientos')).body.data)).toEqual(REFERENCIAS);
      const ext = await pide(tkTesorero, 'get', `/extractos/cuentas/${bancoId}/extracto`);
      const delExtracto = (ext.body.data.lineas as Array<{ referencia?: string | null }>).map((l) => l.referencia ?? '');
      expect(delExtracto.filter((x) => x === '')).toHaveLength(2);
      expect(ext.text).toContain('subcuenta:640');
      expect(ext.text).toContain('RECIBO-77');
      expect(ext.text).not.toContain(REFERENCIA_BANCO);
    }, 60_000);

    it.each([
      ['GARCIA', 0],
      ['PEREZ', 0],
      ['MARTINEZ', 0],
      ['DOMINGUEZ', 0],
      ['TORRES', 0],
      ['NOMINA', 0],
      ['LUZ', 1],
    ])('buscando «%s» en cobros y pagos salen %i', async (q, cuantos) => {
      const r = await pide(tkTesorero, 'get', `/treasury/movimientos?q=${q}`);
      expect(r.status).toBe(200);
      expect(r.body.data.total).toBe(cuantos);
      expect(r.body.data.items).toHaveLength(cuantos);
    }, 60_000);

    it('las respuestas de categorizar, similares, ignorar y desglosar', async () => {
      const categoriaId = (await prisma.bankMovement.findUniqueOrThrow({ where: { id: m.categoria }, select: { categoriaId: true } })).categoriaId;
      const cat = await pide(tkTesorero, 'put', `/treasury/movimientos/${m.categoria}/categoria`, { categoriaId });
      expect(cat.status).toBe(200);
      expect(cat.body.data.movimiento.concepto).toBe(TAPADO);
      // La clave de «parecidos» sale del texto del banco: tampoco se devuelve.
      expect(cat.body.data.clave).toBe('');
      sinNombres(cat.text);

      const sim = await pide(tkTesorero, 'post', `/treasury/movimientos/${m.categoria}/similares`, { recordar: false });
      expect(sim.status).toBe(200);
      expect(sim.body.data.clave).toBe('');
      sinNombres(sim.text);

      for (const ignorado of [true, false]) {
        const ign = await pide(tkTesorero, 'put', `/treasury/movimientos/${m.categoria}/ignorado`, { ignorado });
        expect(ign.status).toBe(200);
        expect(ign.body.data.concepto).toBe(TAPADO);
        sinNombres(ign.text);
      }

      const partes = (await prisma.bankMovementSplit.findMany({ where: { movementId: m.desglose }, orderBy: { importe: 'asc' } })).map((p) => ({
        importe: Number(p.importe),
        categoriaId: p.categoriaId,
        concepto: p.concepto,
      }));
      const des = await pide(tkTesorero, 'put', `/treasury/movimientos/${m.desglose}/desglose`, { partes });
      expect(des.status).toBe(200);
      expect(des.body.data.concepto).toBe(TAPADO);
      sinNombres(des.text);
      // Lo guardado no cambia: solo se tapa lo que se devuelve.
      expect((await prisma.bankMovementSplit.findMany({ where: { movementId: m.desglose } })).map((p) => p.concepto).sort()).toEqual(['Otros', 'Sueldo de TORRES']);
    }, 60_000);
  });

  describe('con permiso de Nóminas (el administrador) todo sale como siempre', () => {
    const ENTEROS = () => ({
      [m.pago]: 'TRANSF NOMINA GARCIA LOPEZ ANA',
      [m.asiento]: 'TRANSF PEREZ RUIZ LUIS',
      [m.categoria]: 'TRANSFERENCIA MARTINEZ SOLER EVA',
      [m.cuenta]: 'ANTICIPO DOMINGUEZ',
      [m.desglose]: 'REMESA VARIOS TORRES',
      [m.luz]: 'RECIBO LUZ',
    });

    it('el extracto y las tres listas llevan el texto del banco', async () => {
      const ext = await e.pide('get', `/extractos/cuentas/${bancoId}/extracto`);
      expect((ext.body.data.lineas as Array<{ concepto: string }>).map((l) => l.concepto).sort()).toEqual(Object.values(ENTEROS()).sort());
      expect(conceptos((await e.pide('get', `/treasury/bank-accounts/${bancoId}/movements`)).body.data)).toEqual(ENTEROS());
      expect(conceptos((await e.pide('get', '/bancos/movimientos')).body.data)).toEqual(ENTEROS());
      expect(JSON.stringify(ext.body)).toContain(REFERENCIA_BANCO);
      const lista = await e.pide('get', '/treasury/movimientos');
      expect(conceptos(lista.body.data.items)).toEqual(ENTEROS());
      const desglosado = (lista.body.data.items as Array<{ id: string; partes: Array<{ concepto: string | null }> }>).find((x) => x.id === m.desglose)!;
      expect(desglosado.partes.map((p) => p.concepto).sort()).toEqual(['Otros', 'Sueldo de TORRES']);
    }, 60_000);

    it('y la búsqueda por texto los encuentra', async () => {
      const r = await e.pide('get', '/treasury/movimientos?q=GARCIA');
      expect(r.body.data.total).toBe(1);
      expect(r.body.data.items[0].concepto).toBe('TRANSF NOMINA GARCIA LOPEZ ANA');
    }, 60_000);
  });

  // T-03: el asiento de la conciliación copiaba el texto del banco, y el diario, el mayor y los
  // apuntes lo enseñan con Contabilidad en lectura.
  describe('el asiento de conciliar un pago de nómina contra una cuenta no copia el texto del banco', () => {
    const INFORMES = (cuenta: string) => [
      '/informes-contables/diario?ejercicio=2026',
      `/informes-contables/mayor?ejercicio=2026&cuenta=${cuenta}`,
      '/informes-contables/apuntes?ejercicio=2026',
    ];
    const descripcion = async (movId: string) =>
      (await prisma.journalEntry.findFirstOrThrow({ where: { companyId: e.id, invoiceId: movId, estado: 'POSTED' }, select: { descripcion: true } })).descripcion;

    it('contra una cuenta de sueldos (465)', async () => {
      const id = await movimiento('2026-06-30', -1200, 'TRANSF NOMINA IBARRA LOPEZ ANA');
      const r = await pide(tkTesorero, 'post', `/bancos/movimientos/${id}/conciliar-cuenta`, { subcuenta: '465' });
      expect(r.status).toBe(201);
      expect(r.text).not.toContain('IBARRA');
      expect(await descripcion(id)).toBe('Conciliacion Pago de nóminas');
      for (const ruta of INFORMES('465')) {
        const inf = await pide(tkLector, 'get', ruta);
        expect(inf.status).toBe(200);
        // D22: sin Nóminas, un asiento con una cuenta de sueldos llega dentro del agrupado del mes.
        expect(inf.text).toMatch(/Conciliacion Pago de nóminas|Pago de nóminas 06\/2026 \(agrupado\)/);
        expect(inf.text).not.toContain('IBARRA');
      }
    }, 60_000);

    it('contra otra cuenta (555), si el movimiento está clasificado como Nóminas', async () => {
      const { categoriaId } = await prisma.bankMovement.findUniqueOrThrow({ where: { id: m.categoria }, select: { categoriaId: true } });
      const id = await movimiento('2026-07-31', -1250, 'TRANSF IBARRA LOPEZ ANA', { categoriaId: categoriaId! });
      expect((await pide(tkTesorero, 'post', `/bancos/movimientos/${id}/conciliar-cuenta`, { subcuenta: '555' })).status).toBe(201);
      expect(await descripcion(id)).toBe('Conciliacion Pago de nóminas');
    }, 60_000);

    it('los demás movimientos siguen llevando el texto del banco, y el concepto escrito a mano se respeta', async () => {
      const comision = await movimiento('2026-08-03', -5, 'COMISION MANTENIMIENTO');
      expect((await pide(tkTesorero, 'post', `/bancos/movimientos/${comision}/conciliar-cuenta`, { subcuenta: '555' })).status).toBe(201);
      expect(await descripcion(comision)).toBe('Conciliacion COMISION MANTENIMIENTO');
      const aMano = await movimiento('2026-08-31', -900, 'TRANSF IBARRA LOPEZ ANA');
      expect((await pide(tkTesorero, 'post', `/bancos/movimientos/${aMano}/conciliar-cuenta`, { subcuenta: '465', concepto: 'Nómina de agosto' })).status).toBe(201);
      expect(await descripcion(aMano)).toBe('Nómina de agosto');
    }, 60_000);
  });

  // T-05: la categoría principal de la plantilla se puede asignar directamente a un movimiento.
  it('con la categoría «RRHH / Retribuciones» el movimiento también sale tapado; con su hija «Seguridad Social», no', async () => {
    const deCategoria = async (nombre: string) => (await prisma.treasuryCategory.findFirstOrThrow({ where: { companyId: e.id, nombre }, select: { id: true } })).id;
    const rrhh = await movimiento('2026-10-30', -1300, 'TRANSF IBARRA RUIZ', { categoriaId: await deCategoria('RRHH / Retribuciones') });
    const seguros = await movimiento('2026-10-31', -400, 'TGSS COTIZACION', { categoriaId: await deCategoria('Seguridad Social') });
    const lista = conceptos((await pide(tkTesorero, 'get', `/treasury/bank-accounts/${bancoId}/movements`)).body.data);
    expect(lista[seguros]).toBe('TGSS COTIZACION');
    expect(lista[rrhh]).toBe(TAPADO);
    expect((await pide(tkTesorero, 'get', '/treasury/movimientos?q=IBARRA RUIZ')).body.data.total).toBe(0);
    expect(conceptos((await e.pide('get', `/treasury/bank-accounts/${bancoId}/movements`)).body.data)[rrhh]).toBe('TRANSF IBARRA RUIZ');
  }, 60_000);
});
