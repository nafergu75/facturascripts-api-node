/**
 * D37 (extractos del banco): el rastro de importar movimientos desde Tesorería (CSV pegado o
 * fichero) se graba DENTRO de la transacción que guarda los movimientos. Si el rastro no se puede
 * grabar, no entra ningún movimiento y el error llega al cliente; si se hace, deja exactamente
 * una fila con la acción y el detalle de siempre (el IBAN del nombre del fichero, tapado).
 *
 * Antes los movimientos se guardaban de uno en uno sin transacción y el rastro lo escribía el
 * controlador después: un fallo al escribirlo se callaba y el extracto quedaba importado sin
 * rastro; y un fallo a mitad dejaba medio extracto dentro.
 *
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { authService } from '../services/auth.service';
import { importarMovimientosDesdeCSV } from '../services/bancos.service';
import { claveConcepto } from '../services/tesoreriaCategorias.service';
import { hashPassword } from '../utils/password';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

// IBAN de ejemplo de los manuales (no es la cuenta de nadie).
const IBAN = 'ES9121000418450200051332';

let e: EmpresaDePrueba;
let idUsuario = '';
let cuentaId = '';
let token = '';

/** El rastro dentro de la transacción no se puede grabar (la tabla de auditoría falla). */
function rastroCaido() {
  return jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('rastro caído') as never);
}
const rastro = () => prisma.auditLog.findMany({ where: { companyId: e.id, action: 'IMPORTAR_EXTRACTO' }, orderBy: { timestamp: 'asc' } });
const movimientos = () => prisma.bankMovement.findMany({ where: { companyId: e.id }, orderBy: [{ fecha: 'asc' }, { id: 'asc' }] });
const pegar = (contenidoCSV: string) =>
  request(app).post(`/companies/${e.id}/treasury/bank-accounts/${cuentaId}/statements`).set('Authorization', `Bearer ${token}`).send({ contenidoCSV });
const subir = (csv: string, nombre: string, consulta = '') =>
  request(app)
    .post(`/companies/${e.id}/treasury/bank-accounts/${cuentaId}/statements/archivo${consulta}`)
    .set('Authorization', `Bearer ${token}`)
    .attach('archivo', Buffer.from(csv), nombre);

describeBd('D37: el rastro de importar un extracto va dentro de la transacción que lo guarda', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37l-ext');
    const u = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { user: { select: { id: true, email: true } } } })).user;
    idUsuario = u.id;
    // `e.pide` no sube ficheros: una sesión propia del mismo administrador (la suya deja de valer).
    const contrasena = randomBytes(18).toString('base64url');
    await prisma.user.update({ where: { id: u.id }, data: { passwordHash: await hashPassword(contrasena) } });
    token = (await authService.login({ email: u.email, password: contrasena })).token;
    cuentaId = (await prisma.bankAccount.create({ data: { companyId: e.id, iban: IBAN, subcuentaCodigo: '57200001', bancoNombre: 'Banco Inventado' } })).id;
    // Una regla guardada: los movimientos nuevos con ese concepto se categorizan solos.
    const categoria = await prisma.treasuryCategory.create({ data: { companyId: e.id, nombre: 'Suministros inventados', tipo: 'GASTO', color: '#16a34a' } });
    await prisma.treasuryCategoryRule.create({ data: { companyId: e.id, tipo: 'GASTO', clave: claveConcepto('AGUA INVENTADA'), categoriaId: categoria.id } });
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  const CSV = 'fecha;importe;concepto;referencia\n2026-03-02;1.100,10;COBRO UNO;R-1\n2026-03-02;-25,50;AGUA INVENTADA';

  it('CSV pegado: si el rastro no se puede grabar, no entra ningún movimiento', async () => {
    const espia = rastroCaido();
    const r = await pegar(CSV);
    expect(espia).toHaveBeenCalledTimes(1);
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(await movimientos()).toHaveLength(0);
    expect(await rastro()).toHaveLength(0);
  }, 60_000);

  it('CSV pegado: con el rastro en pie entran todos, en su orden y con su categoría, y deja una sola fila', async () => {
    const r = await pegar(CSV);
    expect(r.status).toBe(201);
    const filas = await movimientos();
    expect(filas.map((m) => [m.concepto, Number(m.importe), m.referencia, m.origen, m.conciliado])).toEqual([
      ['COBRO UNO', 1100.1, 'R-1', 'csv', false],
      ['AGUA INVENTADA', -25.5, null, 'csv', false],
    ]);
    expect(filas.map((m) => m.categoriaId !== null)).toEqual([false, true]);
    expect(r.body.data.movimientosCreados).toBe(2);
    expect(r.body.data.detalles.map((d: { id: string; importe: number }) => [d.id, d.importe])).toEqual(filas.map((m) => [m.id, Number(m.importe)]));

    const rastros = await rastro();
    expect(rastros).toHaveLength(1);
    expect(rastros[0]).toMatchObject({ userId: idUsuario, resourceType: 'BankAccount', resourceId: cuentaId });
    expect(rastros[0].meta).toEqual({ via: 'csv', importados: 2 });
  }, 60_000);

  // Uno ya importado arriba (repetido) y uno nuevo.
  const FICHERO = 'Fecha;Concepto;Importe\n02/03/2026;COBRO UNO;1.100,10\n05/03/2026;COBRO TRES;40,00\n';

  it('fichero: si el rastro no se puede grabar, no entra ningún movimiento', async () => {
    const espia = rastroCaido();
    const r = await subir(FICHERO, `${IBAN}_marzo.csv`);
    expect(espia).toHaveBeenCalledTimes(1);
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(await movimientos()).toHaveLength(2);
    expect(await rastro()).toHaveLength(1);
  }, 60_000);

  it('fichero: la vista previa no deja fila; importarlo deja una sola, con el detalle de siempre', async () => {
    const previa = await subir(FICHERO, `${IBAN}_marzo.csv`, '?vistaPrevia=1');
    expect(previa.status).toBe(200);
    expect(await rastro()).toHaveLength(1);

    const r = await subir(FICHERO, `${IBAN}_marzo.csv`);
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ importados: 1, repetidos: 1, anteriores: 0 });
    expect(await movimientos()).toHaveLength(3);
    const rastros = await rastro();
    expect(rastros).toHaveLength(2);
    expect(rastros[1]).toMatchObject({ userId: idUsuario, resourceType: 'BankAccount', resourceId: cuentaId });
    const { archivo, ...meta } = rastros[1].meta as Record<string, unknown>;
    expect(meta).toEqual({ via: 'archivo', formato: 'csv', total: 2, importados: 1, repetidos: 1, anteriores: 0, desde: '2026-03-02', hasta: '2026-03-05' });
    expect(archivo).toMatch(/1332.*\.csv$/);
    expect(String(archivo).replace(/[\s-]/g, '')).not.toContain(IBAN);
  }, 60_000);

  it('un extracto de 1.200 movimientos del mismo día entra entero y en el orden del fichero', async () => {
    const conceptos = Array.from({ length: 1200 }, (_, i) => `MOVIMIENTO ${String(i).padStart(4, '0')}`);
    const r = await pegar(conceptos.map((c, i) => `2026-04-01;${i + 1},00;${c}`).join('\n'));
    expect(r.status).toBe(201);
    expect(r.body.data.movimientosCreados).toBe(1200);
    const deAbril = (await movimientos()).filter((m) => m.fecha === '2026-04-01');
    expect(deAbril.map((m) => m.concepto)).toEqual(conceptos);
    expect(await rastro()).toHaveLength(3);
  }, 60_000);

  it('sin usuario, importar sigue sin dejar rastro', async () => {
    expect(await importarMovimientosDesdeCSV(e.id, cuentaId, '2026-05-04;-9,00;Comisión inventada')).toHaveLength(1);
    expect(await rastro()).toHaveLength(3);
  }, 60_000);
});
