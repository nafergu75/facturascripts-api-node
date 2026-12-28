/**
 * D38: el cambio de cuenta de pago de un proveedor es lo que se mira en un fraude.
 *
 *  A) su historial guarda también el IBAN ANTERIOR, entero, y distingue cambiar el IBAN de
 *     marcar otra cuenta como principal (antes, dos filas iguales con solo el nuevo);
 *  B) los dos cambios quedan además en el rastro general de la empresa (AuditLog), con los
 *     IBAN TAPADOS, en la misma transacción: si no se puede grabar, la cuenta no cambia;
 *  C) el historial guarda la empresa y se puede consultar aunque se borre el proveedor, sin
 *     que otra empresa lo vea. Las filas antiguas (sin empresa) solo salen si el proveedor
 *     existe y es de la empresa.
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { historialParaLector } from '../services/suppliers/ibanProveedor';
import { controlCif } from '../utils/nif';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const IBAN_1 = 'ES9121000418450200051332';
const IBAN_2 = 'ES7921000813610123456789';
const IBAN_3 = 'ES6000491500051234567892';
const TAPADO = { [IBAN_1]: 'ES** **** **** 1332', [IBAN_2]: 'ES** **** **** 6789', [IBAN_3]: 'ES** **** **** 7892' };

let e: EmpresaDePrueba;
let otra: EmpresaDePrueba;
let userId: string;
let email: string;
const proveedores: string[] = [];
let siete = 4000000 + (Date.now() % 5000000);

async function proveedor(): Promise<string> {
  const n = String(++siete);
  const r = await e.pide('post', '/proveedores', { nombreFiscal: `Proveedor D38 ${n} SL`, nifCif: `B${n}${controlCif(n).cifra}` });
  expect(r.status).toBe(201);
  proveedores.push(r.body.data.id);
  return r.body.data.id;
}
async function cuenta(sup: string, iban: string, esPrincipal = false): Promise<string> {
  const r = await e.pide('post', `/proveedores/${sup}/bank-accounts`, { iban, esPrincipal });
  expect(r.status).toBe(201);
  return r.body.data.id;
}
const historial = (sup: string) => prisma.supplierAudit.findMany({ where: { supplierId: sup, campo: 'cuenta_bancaria' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const rastro = (sup: string, action?: string) => prisma.auditLog.findMany({ where: { companyId: e.id, resourceType: 'PROVEEDOR', resourceId: sup, ...(action ? { action } : {}) } });
const cuentasDe = async (sup: string) =>
  (await prisma.supplierBankAccount.findMany({ where: { supplierId: sup }, orderBy: { iban: 'asc' } })).map((c) => ({ iban: c.iban, esPrincipal: c.esPrincipal }));
const sinIban = (v: unknown) => {
  for (const iban of [IBAN_1, IBAN_2, IBAN_3]) expect(JSON.stringify(v)).not.toContain(iban);
};

describeBd('D38: el IBAN anterior del proveedor y su historial', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d38');
    otra = await empresaDePrueba('d38-otra');
    const m = await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true, user: { select: { email: true } } } });
    userId = m.userId;
    email = m.user.email;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma.supplierAudit.deleteMany({ where: { supplierId: { in: proveedores } } });
    await e.limpiar();
    await otra.limpiar();
  }, 120_000);

  it('A y B: cambiar el IBAN guarda el anterior entero en el historial y tapado en el rastro general', async () => {
    const sup = await proveedor();
    const id = await cuenta(sup, IBAN_1);
    expect((await e.pide('put', `/proveedores/${sup}/bank-accounts/${id}`, { iban: 'ES79 2100 0813 6101 2345 6789' })).status).toBe(200);

    const [alta, cambio, ...mas] = await historial(sup);
    expect(mas).toHaveLength(0);
    expect(alta).toMatchObject({ tipoAccion: 'create', valorAnterior: null, valorNuevo: IBAN_1, companyId: e.id });
    expect(cambio).toMatchObject({
      tipoAccion: 'update',
      valorAnterior: IBAN_1,
      valorNuevo: IBAN_2,
      descripcion: `IBAN de la cuenta cambiado de ${IBAN_1} a ${IBAN_2}`,
      usuarioEmail: email,
      companyId: e.id,
    });
    // A quien solo lee le siguen llegando tapados los dos.
    sinIban(historialParaLector([alta, cambio], false));

    const filas = await rastro(sup);
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ action: 'CAMBIAR_IBAN_PROVEEDOR', userId, companyId: e.id });
    expect(filas[0].meta).toEqual({ cuentaId: id, ibanAnterior: TAPADO[IBAN_1], ibanNuevo: TAPADO[IBAN_2] });
    sinIban(filas);
  }, 60_000);

  it('cambiar solo otro dato de la cuenta no se anota como cambio de IBAN', async () => {
    const sup = await proveedor();
    const id = await cuenta(sup, IBAN_1);
    // El mismo IBAN escrito con espacios tampoco es un cambio.
    expect((await e.pide('put', `/proveedores/${sup}/bank-accounts/${id}`, { iban: 'ES91 2100 0418 4502 0005 1332', alias: 'Otra' })).status).toBe(200);
    expect((await historial(sup))[1]).toMatchObject({ tipoAccion: 'update', valorAnterior: null, valorNuevo: IBAN_1, descripcion: `Cuenta bancaria ${IBAN_1} actualizada` });
    expect(await rastro(sup)).toHaveLength(0);
  }, 60_000);

  it('A y B: la cuenta principal nueva se distingue del cambio de IBAN, por cualquiera de los tres caminos', async () => {
    const sup = await proveedor();
    const uno = await cuenta(sup, IBAN_1, true); // alta como principal: no había otra
    const dos = await cuenta(sup, IBAN_2);
    expect((await e.pide('put', `/proveedores/${sup}/bank-accounts/${dos}/set-principal`, {})).status).toBe(200);
    expect((await e.pide('put', `/proveedores/${sup}/bank-accounts/${uno}`, { esPrincipal: true })).status).toBe(200);
    const tres = await cuenta(sup, IBAN_3, true);

    const filas = (await historial(sup)).map((f) => [f.tipoAccion, f.valorAnterior, f.valorNuevo, f.descripcion]);
    expect(filas).toEqual([
      ['create', null, IBAN_1, `Cuenta bancaria ${IBAN_1} creada como principal`],
      ['create', null, IBAN_2, `Cuenta bancaria ${IBAN_2} creada`],
      ['update', IBAN_1, IBAN_2, `Cuenta bancaria ${IBAN_2} marcada como principal (antes, ${IBAN_1})`],
      ['update', IBAN_2, IBAN_1, `Cuenta bancaria ${IBAN_1} marcada como principal (antes, ${IBAN_2})`],
      ['create', IBAN_1, IBAN_3, `Cuenta bancaria ${IBAN_3} creada como principal (antes, ${IBAN_1})`],
    ]);
    const principal = await rastro(sup, 'CUENTA_PRINCIPAL_PROVEEDOR');
    expect(await rastro(sup)).toHaveLength(4);
    const metas = principal.map((f) => f.meta);
    expect(metas).toHaveLength(4);
    expect(metas).toEqual(
      expect.arrayContaining([
        { cuentaId: uno, ibanAnterior: null, ibanNuevo: TAPADO[IBAN_1] },
        { cuentaId: dos, ibanAnterior: TAPADO[IBAN_1], ibanNuevo: TAPADO[IBAN_2] },
        { cuentaId: uno, ibanAnterior: TAPADO[IBAN_2], ibanNuevo: TAPADO[IBAN_1] },
        { cuentaId: tres, ibanAnterior: TAPADO[IBAN_1], ibanNuevo: TAPADO[IBAN_3] },
      ]),
    );
    sinIban(principal);
    // Marcar la que ya es la principal no es un cambio.
    expect((await e.pide('put', `/proveedores/${sup}/bank-accounts/${tres}/set-principal`, {})).status).toBe(200);
    expect(await rastro(sup)).toHaveLength(4);
  }, 60_000);

  it('G1-04: con dos cuentas marcadas como principales, marcar una de ellas desmarca la otra', async () => {
    // Datos que el código anterior podía dejar así (dos altas principales a la vez, sin transacción).
    const dosPrincipales = async () => {
      const sup = await proveedor();
      await cuenta(sup, IBAN_1);
      const dos = await cuenta(sup, IBAN_2);
      await prisma.supplierBankAccount.updateMany({ where: { supplierId: sup }, data: { esPrincipal: true } });
      return { sup, dos };
    };
    const soloLaDos = [{ iban: IBAN_2, esPrincipal: true }, { iban: IBAN_1, esPrincipal: false }];

    // Por el botón de principal y por la edición de la cuenta.
    for (const [ruta, cuerpo] of [['/set-principal', {}], ['', { esPrincipal: true }]] as const) {
      const { sup, dos } = await dosPrincipales();
      const r = await e.pide('put', `/proveedores/${sup}/bank-accounts/${dos}${ruta}`, cuerpo);
      expect(r.status).toBe(200);
      expect(r.body.data.esPrincipal).toBe(true);
      expect(await cuentasDe(sup)).toEqual(soloLaDos);
      // Y consta: la que deja de serlo es la otra, no ella misma.
      expect((await rastro(sup, 'CUENTA_PRINCIPAL_PROVEEDOR')).map((f) => f.meta)).toEqual([{ cuentaId: dos, ibanAnterior: TAPADO[IBAN_1], ibanNuevo: TAPADO[IBAN_2] }]);
      // Repetirlo ya no cambia ni anota nada más.
      expect((await e.pide('put', `/proveedores/${sup}/bank-accounts/${dos}${ruta}`, cuerpo)).status).toBe(200);
      expect(await rastro(sup, 'CUENTA_PRINCIPAL_PROVEEDOR')).toHaveLength(1);
    }
  }, 60_000);

  describe('G1-01: con dos cambios a la vez, el IBAN anterior de cada uno es el que había de verdad', () => {
    /** Las filas de ese cambio van encadenadas desde la 1 (cada una parte de donde acabó la otra). Devuelve el IBAN en que acaban. */
    const encadenadas = async (sup: string, action: string) => {
      const metas = (await rastro(sup, action)).map((f) => f.meta as { ibanAnterior: string | null; ibanNuevo: string }).filter((m) => m.ibanAnterior);
      expect(metas).toHaveLength(2);
      const primera = metas.find((m) => m.ibanAnterior === TAPADO[IBAN_1]);
      const segunda = metas.find((m) => m !== primera);
      expect(segunda?.ibanAnterior).toBe(primera?.ibanNuevo);
      return segunda?.ibanNuevo;
    };
    const tapados = (cs: Array<{ iban: string }>) => cs.map((c) => TAPADO[c.iban as keyof typeof TAPADO]);

    it('dos cuentas marcadas como principales', async () => {
      for (let i = 0; i < 4; i++) {
        const sup = await proveedor();
        await cuenta(sup, IBAN_1, true);
        const ids = [await cuenta(sup, IBAN_2), await cuenta(sup, IBAN_3)];
        const rs = await Promise.all(ids.map((id) => e.pide('put', `/proveedores/${sup}/bank-accounts/${id}/set-principal`, {})));
        expect(rs.map((r) => r.status)).toEqual([200, 200]);
        const ultima = await encadenadas(sup, 'CUENTA_PRINCIPAL_PROVEEDOR');
        expect(tapados((await cuentasDe(sup)).filter((c) => c.esPrincipal))).toEqual([ultima]);
      }
    }, 60_000);

    it('dos cambios de IBAN de la misma cuenta', async () => {
      for (let i = 0; i < 4; i++) {
        const sup = await proveedor();
        const id = await cuenta(sup, IBAN_1);
        const rs = await Promise.all([IBAN_2, IBAN_3].map((iban) => e.pide('put', `/proveedores/${sup}/bank-accounts/${id}`, { iban })));
        expect(rs.map((r) => r.status)).toEqual([200, 200]);
        const ultimo = await encadenadas(sup, 'CAMBIAR_IBAN_PROVEEDOR');
        expect(tapados(await cuentasDe(sup))).toEqual([ultimo]);
      }
    }, 60_000);

    // C1-02: el borrado también espera al cambio a medias y anota el IBAN que de verdad se borra.
    it('borrar la cuenta mientras se cambia su IBAN', async () => {
      const sup = await proveedor();
      const id = await cuenta(sup, IBAN_1);
      let bloqueada!: () => void;
      let confirmar!: () => void;
      const conBloqueo = new Promise<void>((r) => (bloqueada = r));
      const alConfirmar = new Promise<void>((r) => (confirmar = r));
      const cambio = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM Supplier WHERE id = ${sup} FOR UPDATE`;
          await tx.supplierBankAccount.update({ where: { id }, data: { iban: IBAN_2 } });
          bloqueada();
          await alConfirmar;
        },
        { timeout: 20_000 },
      );
      await conBloqueo;
      const [r] = await Promise.all([
        e.pide('delete', `/proveedores/${sup}/bank-accounts/${id}`),
        new Promise((listo) => setTimeout(listo, 1500)).then(confirmar),
      ]);
      await cambio;
      expect(r.status).toBe(200);
      expect(await cuentasDe(sup)).toEqual([]);
      expect((await historial(sup)).filter((f) => f.tipoAccion === 'delete').map((f) => f.descripcion)).toEqual([`Cuenta bancaria ${IBAN_2} eliminada`]);
    }, 60_000);
  });

  it('B: el IBAN y la principal a la vez dejan una fila de cada; y quitar la principal también queda', async () => {
    const sup = await proveedor();
    await cuenta(sup, IBAN_1, true);
    const dos = await cuenta(sup, IBAN_2);
    expect((await e.pide('put', `/proveedores/${sup}/bank-accounts/${dos}`, { iban: IBAN_3, esPrincipal: true })).status).toBe(200);
    expect((await rastro(sup, 'CAMBIAR_IBAN_PROVEEDOR')).map((f) => f.meta)).toEqual([{ cuentaId: dos, ibanAnterior: TAPADO[IBAN_2], ibanNuevo: TAPADO[IBAN_3] }]);
    expect((await rastro(sup, 'CUENTA_PRINCIPAL_PROVEEDOR')).map((f) => f.meta)).toContainEqual({ cuentaId: dos, ibanAnterior: TAPADO[IBAN_1], ibanNuevo: TAPADO[IBAN_3] });

    expect((await e.pide('put', `/proveedores/${sup}/bank-accounts/${dos}`, { esPrincipal: false })).status).toBe(200);
    expect((await rastro(sup, 'CUENTA_PRINCIPAL_PROVEEDOR')).map((f) => f.meta)).toContainEqual({ cuentaId: dos, ibanAnterior: TAPADO[IBAN_3], ibanNuevo: null });
    expect((await historial(sup)).at(-1)).toMatchObject({ valorAnterior: IBAN_3, valorNuevo: null, descripcion: `Cuenta bancaria ${IBAN_3} deja de ser la principal` });
  }, 60_000);

  it('B: si el rastro no se puede grabar, la cuenta no cambia ni queda en el historial', async () => {
    const sup = await proveedor();
    const uno = await cuenta(sup, IBAN_1, true);
    const dos = await cuenta(sup, IBAN_2);
    const antes = { cuentas: await cuentasDe(sup), historial: (await historial(sup)).length, rastro: (await rastro(sup)).length };
    const cortes = jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('corte al grabar el rastro'));

    expect((await e.pide('put', `/proveedores/${sup}/bank-accounts/${uno}`, { iban: IBAN_3 })).status).toBe(500);
    expect((await e.pide('put', `/proveedores/${sup}/bank-accounts/${dos}/set-principal`, {})).status).toBe(500);
    expect((await e.pide('post', `/proveedores/${sup}/bank-accounts`, { iban: IBAN_3, esPrincipal: true })).status).toBe(500);
    expect(cortes).toHaveBeenCalledTimes(3);
    expect({ cuentas: await cuentasDe(sup), historial: (await historial(sup)).length, rastro: (await rastro(sup)).length }).toEqual(antes);
  }, 60_000);

  it('C: el historial de un proveedor borrado se puede consultar, y otra empresa no lo ve', async () => {
    const sup = await proveedor();
    const id = await cuenta(sup, IBAN_1);
    await e.pide('put', `/proveedores/${sup}/bank-accounts/${id}`, { iban: IBAN_2 });
    await e.pide('post', `/proveedores/${sup}/contacts`, { nombre: 'Marta' });
    await e.pide('put', `/proveedores/${sup}`, { telefono: '600111222' });
    expect((await otra.pide('get', `/proveedores/${sup}/audit-trail`)).status).toBe(404);
    expect((await e.pide('delete', `/proveedores/${sup}`)).status).toBe(200);

    const r = await e.pide('get', `/proveedores/${sup}/audit-trail`);
    expect(r.status).toBe(200);
    const filas = r.body.data as Array<Record<string, unknown>>;
    // El alta del proveedor, la de la cuenta, el cambio de IBAN, el contacto, el teléfono y el borrado: todas.
    expect(filas).toHaveLength(6);
    expect(filas).toContainEqual(expect.objectContaining({ campo: 'cuenta_bancaria', tipoAccion: 'update', valorAnterior: IBAN_1, valorNuevo: IBAN_2 }));
    expect(filas).toContainEqual(expect.objectContaining({ tipoAccion: 'delete' }));
    // El filtro por acción también, aunque no haya ninguna de ese tipo en la respuesta.
    expect((await e.pide('get', `/proveedores/${sup}/audit-trail?tipoAccion=delete`)).body.data).toHaveLength(1);
    // Todas llevan la empresa y otra empresa sigue sin verlo.
    expect(await prisma.supplierAudit.count({ where: { supplierId: sup, companyId: e.id } })).toBe(6);
    expect((await otra.pide('get', `/proveedores/${sup}/audit-trail`)).status).toBe(404);
    // El resto de la ficha del borrado sigue sin existir.
    expect((await e.pide('get', `/proveedores/${sup}/bank-accounts`)).status).toBe(404);
  }, 60_000);

  it('C: las filas antiguas sin empresa salen si el proveedor existe y es de la empresa; borrado, no', async () => {
    const sup = await proveedor();
    await prisma.supplierAudit.updateMany({ where: { supplierId: sup }, data: { companyId: null } });
    const vivo = await e.pide('get', `/proveedores/${sup}/audit-trail`);
    expect(vivo.status).toBe(200);
    expect(vivo.body.data).toHaveLength(1);
    expect((await otra.pide('get', `/proveedores/${sup}/audit-trail`)).status).toBe(404);

    // Borrado con su historial todo antiguo (como antes de este cambio): no hay forma de saber de quién era.
    await prisma.supplier.delete({ where: { id: sup } });
    expect((await e.pide('get', `/proveedores/${sup}/audit-trail`)).status).toBe(404);
    // Con alguna fila de la empresa, salen solo esas.
    await prisma.supplierAudit.create({ data: { supplierId: sup, companyId: e.id, tipoAccion: 'delete', descripcion: 'x' } });
    const borrado = await e.pide('get', `/proveedores/${sup}/audit-trail`);
    expect(borrado.status).toBe(200);
    expect(borrado.body.data.map((f: { tipoAccion: string }) => f.tipoAccion)).toEqual(['delete']);
  }, 60_000);

  it('C: el borrado y su fila del historial van juntos: sin la fila, el proveedor no se borra', async () => {
    const sup = await proveedor();
    const real = prisma.$transaction.bind(prisma) as (fn: (tx: any) => Promise<unknown>, o?: unknown) => Promise<unknown>;
    // La fila «delete» del historial falla, dentro o fuera de la transacción.
    const fallo = () => Promise.reject(new Error('corte al grabar el historial'));
    jest.spyOn(prisma.supplierAudit, 'create').mockImplementation(fallo as never);
    jest.spyOn(prisma, '$transaction').mockImplementation(((fn: (tx: any) => Promise<unknown>, o?: unknown) =>
      real((tx) => fn(new Proxy(tx, { get: (t, k) => (k === 'supplierAudit' ? { create: fallo } : t[k]) })), o)) as never);
    expect((await e.pide('delete', `/proveedores/${sup}`)).status).toBe(500);
    jest.restoreAllMocks();
    expect(await prisma.supplier.count({ where: { id: sup } })).toBe(1);
  }, 60_000);

  it('C: el proveedor creado al registrar una factura de gasto también lleva la empresa en su historial', async () => {
    const n = String(++siete);
    const r = await e.pide('post', '/expense-invoices', {
      proveedor: { nuevo: { nombreFiscal: 'Nuevo Con Factura SL', nifCif: `B${n}${controlCif(n).cifra}` } },
      numeroFacturaProveedor: 'D38-1',
      fechaEmision: '2026-03-04',
      tipoGasto: 'COMPRA',
      lineas: [{ descripcion: 'Género', cantidad: 1, precioUnitario: 100, tipoIva: 21 }],
    });
    expect(r.status).toBe(201);
    const sup = r.body.data.supplier.id as string;
    proveedores.push(sup);
    expect(await prisma.supplierAudit.findMany({ where: { supplierId: sup }, select: { tipoAccion: true, companyId: true } })).toEqual([{ tipoAccion: 'create', companyId: e.id }]);
  }, 60_000);
});
