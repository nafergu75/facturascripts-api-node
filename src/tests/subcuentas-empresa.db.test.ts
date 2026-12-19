/**
 * Subcuentas propias de la empresa (/plan-contable/subcuentas) sobre BD real.
 *
 * Regresion: se guardaban en un Map en memoria. En Vercel cada funcion arranca
 * de cero, asi que una subcuenta creada desaparecia en la siguiente peticion.
 * Ahora son filas de ChartOfAccounts (esPersonalizadaEmpresa).
 *
 * Necesita MySQL (en GitHub Actions lo levanta el workflow de tests).
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import {
  actualizarSubcuentaEmpresa,
  crearSubcuentaEmpresa,
  crearSubcuentaGastoEmpresa,
  desactivarSubcuentaEmpresa,
  listarSubcuentasEmpresa,
} from '../services/planContable.service';

const SUFIJO = Date.now();
const EMPRESA = `subemp-${SUFIJO}`;
const OTRA = `subemp2-${SUFIJO}`;
const SIN_PLAN = `subemp3-${SUFIJO}`;

async function crearEmpresa(id: string, conPlan = true) {
  await prisma.company.create({ data: { id, name: `Empresa ${id}`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  if (conPlan) await asegurarPlanContableEmpresa(id);
}

beforeAll(async () => {
  await crearEmpresa(EMPRESA);
  await crearEmpresa(OTRA);
  await crearEmpresa(SIN_PLAN, false);
});

describe('subcuentas de gasto', () => {
  it('crea 6270001 a partir de la cuenta base 627 y la guarda en el plan de la empresa', async () => {
    const sub = await crearSubcuentaGastoEmpresa(EMPRESA, '627', 'Luz oficina');
    expect(sub.codigo).toBe('6270001');
    expect(sub.cuentaBaseCodigo).toBe('627');
    expect(sub.activa).toBe(true);

    const fila = await prisma.chartOfAccounts.findFirst({ where: { companyId: EMPRESA, codigo: '6270001' } });
    expect(fila).toMatchObject({ nombre: 'Luz oficina', esPersonalizadaEmpresa: true, esBasePGC: false, parentCodigo: '627', grupo: 6 });
  });

  it('la segunda subcuenta toma el siguiente correlativo', async () => {
    const sub = await crearSubcuentaGastoEmpresa(EMPRESA, '627', 'Luz almacen');
    expect(sub.codigo).toBe('6270002');
  });

  it('salta los codigos ya ocupados', async () => {
    await crearSubcuentaEmpresa(EMPRESA, { codigo: '6280001', nombre: 'Ocupada', cuentaBaseCodigo: '628', activa: true });
    const sub = await crearSubcuentaGastoEmpresa(EMPRESA, '628', 'Agua', '1');
    expect(sub.codigo).toBe('6280002');
  });

  it('rechaza cuentas que no son de gasto', async () => {
    await expect(crearSubcuentaGastoEmpresa(EMPRESA, '430', 'X')).rejects.toThrow(/no es de tipo gasto/);
  });

  it('completa el plan si a la empresa le falta la cuenta madre', async () => {
    const sub = await crearSubcuentaGastoEmpresa(SIN_PLAN, '629', 'Material oficina');
    expect(sub.codigo).toBe('6290001');
  });
});

describe('alta, lista, cambios y baja', () => {
  it('lista lo creado (sigue ahi en otra consulta, no en memoria)', async () => {
    const lista = await listarSubcuentasEmpresa(EMPRESA);
    expect(lista.map((s) => s.codigo)).toEqual(expect.arrayContaining(['6270001', '6270002', '6280001', '6280002']));
    expect(lista.every((s) => s.companyId === EMPRESA)).toBe(true);
  });

  it('otra empresa no ve las subcuentas', async () => {
    expect(await listarSubcuentasEmpresa(OTRA)).toEqual([]);
  });

  it('guarda la analitica y cambia el nombre', async () => {
    const sub = await crearSubcuentaEmpresa(EMPRESA, { codigo: '6230001', nombre: 'Asesoria', cuentaBaseCodigo: '623', activa: true, analitica: 'Centro' });
    expect(sub.analitica).toBe('Centro');
    const cambiada = await actualizarSubcuentaEmpresa(EMPRESA, sub.id, { nombre: 'Asesoria fiscal' });
    expect(cambiada?.nombre).toBe('Asesoria fiscal');
    expect(cambiada?.analitica).toBe('Centro');
  });

  it('no deja cambiar el codigo', async () => {
    const [sub] = (await listarSubcuentasEmpresa(EMPRESA)).filter((s) => s.codigo === '6270001');
    await expect(actualizarSubcuentaEmpresa(EMPRESA, sub.id, { codigo: '6270009' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('no deja tocar la subcuenta desde otra empresa', async () => {
    const [sub] = (await listarSubcuentasEmpresa(EMPRESA)).filter((s) => s.codigo === '6270001');
    expect(await actualizarSubcuentaEmpresa(OTRA, sub.id, { nombre: 'X' })).toBeNull();
    expect(await desactivarSubcuentaEmpresa(OTRA, sub.id)).toBe(false);
  });

  it('no trata una cuenta del PGC como subcuenta propia', async () => {
    const base = await prisma.chartOfAccounts.findFirst({ where: { companyId: EMPRESA, codigo: '627' } });
    expect(await desactivarSubcuentaEmpresa(EMPRESA, base!.id)).toBe(false);
  });

  it('desactiva', async () => {
    const [sub] = (await listarSubcuentasEmpresa(EMPRESA)).filter((s) => s.codigo === '6270002');
    expect(await desactivarSubcuentaEmpresa(EMPRESA, sub.id)).toBe(true);
    const [despues] = (await listarSubcuentasEmpresa(EMPRESA)).filter((s) => s.codigo === '6270002');
    expect(despues.activa).toBe(false);
  });

  it('las subcuentas de clientes salen de su ficha, no de aqui', async () => {
    await expect(
      crearSubcuentaEmpresa(EMPRESA, { codigo: '4300001', nombre: 'Cliente suelto', cuentaBaseCodigo: '430', activa: true }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});
