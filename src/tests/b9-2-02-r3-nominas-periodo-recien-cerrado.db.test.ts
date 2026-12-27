/**
 * B9-2-02-R3, al contabilizar las nóminas de un mes y al anularlas. contabilizarNominas
 * comprobaba la fecha de devengo FUERA de su transacción y grababa los asientos en firme sin
 * volver a mirarla; anularNominas decidía fuera si el mes seguía abierto y dentro dejaba los
 * asientos en REVERSED. Si entre medias otro usuario bloqueaba el mes o cerraba el ejercicio,
 * el gasto de personal entraba (o salía) de un periodo que ya no admite apuntes.
 *
 * El orden se fuerza sin reloj: el bloqueo del mes o el cierre, enteros, se cuelan justo antes
 * de que la operación abra su transacción. El ejercicio es siempre el año pasado. NIF inventado.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import { crearEmpleado } from '../services/empleados.service';
import { anularNominas, contabilizarNominas, crearNomina } from '../services/nominas.service';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { letraNif } from '../utils/nif';
import { saldosPorCuenta } from './b7-e1-ayuda';
import { asientoInicial, asientos, borrarEmpresasDePrueba, colarAntesDeLaTransaccion, conSaldo, empresaNueva, enY, error, Y } from './b9-2-02-r3-ayuda';

/** Empresa con una nómina en borrador de marzo del año pasado. */
async function empresaConNomina() {
  const E = await empresaNueva('b9-2-02-r3-nom');
  await asientoInicial(E);
  const d = await crearEmpleado(E, { nif: `20000004${letraNif(20000004)}`, nombre: 'Persona', apellidos: 'De Mentira', fechaAlta: `${Y}-01-15` });
  await crearNomina(E, { empleadoId: d.id, ejercicio: Y, mes: 3, brutoDinerario: 800, ssTrabajador: 50.8, irpf: 16, liquido: 733.2, ssEmpresa: 240 });
  return E;
}

const nominasEn = (E: string, estado: string) => prisma.nomina.count({ where: { companyId: E, estado } });

describe('B9-2-02-R3: contabilizar o anular nóminas mientras se bloquea el mes o se cierra el ejercicio', () => {
  afterAll(borrarEmpresasDePrueba, 60_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, las nóminas se contabilizan y se anulan como siempre', async () => {
    const E = await empresaConNomina();
    expect((await contabilizarNominas(E, Y, 3)).contabilizadas).toBe(1);
    expect(await asientos(E, ['POSTED'], 'NOMINA')).toBe(1);
    const a = await anularNominas(E, Y, 3);
    expect(a).toMatchObject({ anuladas: 1, contraasientos: [] });
    expect(await asientos(E, ['POSTED'], 'NOMINA')).toBe(0);
    expect(await asientos(E, ['REVERSED'], 'NOMINA')).toBe(1);
  });

  it('contabilizar: si bloquean el mes entre la comprobación y la transacción, no entra en el mes bloqueado', async () => {
    const E = await empresaConNomina();
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(contabilizarNominas(E, Y, 3));

    expect(colada.colado).toBe(true);
    expect(await asientos(E, ['POSTED'], 'NOMINA')).toBe(0);
    expect(await nominasEn(E, 'BORRADOR')).toBe(1);
    expect(e?.statusCode).toBe(400);
  });

  it('contabilizar: si cierran el ejercicio entre la comprobación y la transacción, el año cerrado sigue a cero', async () => {
    const E = await empresaConNomina();
    const colada = colarAntesDeLaTransaccion(() => ejecutarCierreEjercicio(E, Y));

    const e = await error(contabilizarNominas(E, Y, 3));

    expect(colada.resultado).toBeTruthy();
    expect((await prisma.fiscalYear.findFirst({ where: { companyId: E, label: String(Y) } }))?.estado).toBe('CLOSED');
    expect(await nominasEn(E, 'BORRADOR')).toBe(1);
    expect(conSaldo(await saldosPorCuenta(E, enY))).toEqual({});
    expect(e?.statusCode).toBe(400);
  });

  it('anular: si bloquean el mes entre la comprobación y la transacción, los asientos del mes bloqueado no cambian', async () => {
    const E = await empresaConNomina();
    await contabilizarNominas(E, Y, 3);
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(anularNominas(E, Y, 3));

    expect(colada.colado).toBe(true);
    expect(await asientos(E, ['POSTED'], 'NOMINA')).toBe(1);
    expect(await asientos(E, ['REVERSED'], 'NOMINA')).toBe(0);
    expect(await nominasEn(E, 'CONTABILIZADA')).toBe(1);
    expect(e?.statusCode).toBe(400);
  });

  it('anular: si cierran el ejercicio entre la comprobación y la transacción, el año cerrado sigue a cero', async () => {
    const E = await empresaConNomina();
    await contabilizarNominas(E, Y, 3);
    const colada = colarAntesDeLaTransaccion(() => ejecutarCierreEjercicio(E, Y));

    const e = await error(anularNominas(E, Y, 3));

    expect(colada.resultado).toBeTruthy();
    expect(await asientos(E, ['REVERSED'], 'NOMINA')).toBe(0);
    expect(await nominasEn(E, 'CONTABILIZADA')).toBe(1);
    expect(conSaldo(await saldosPorCuenta(E, enY))).toEqual({});
    expect(e?.statusCode).toBe(400);
  });
});
