/**
 * B9-2-02-R1, el hueco de la carga de arranque. «Traer la contabilidad» crea el ejercicio
 * anterior (si no existía) y lo pasa a la gestoría (EXTERNA) dentro de su transacción, y
 * retira los asientos de ese año hechos en la app. El cierre bloquea antes los meses; la carga
 * no esperaba a nadie: un apunte de ese año que otra persona tenía a medio grabar (con el mes
 * bloqueado, que es lo que hace bloquearYComprobarFechaAbierta) no lo veía, y al confirmarse
 * después quedaba en firme en un año de solo lectura, sin retirar.
 *
 * Dos conexiones de verdad. Otra «persona» (un segundo cliente) abre su transacción como la
 * abren los cobros de partidas y la aprobación de asientos (READ COMMITTED), mira el ejercicio
 * (aún no existe), bloquea la fila del mes, graba un asiento y NO confirma. Se lanza la fase
 * «Ejercicios» de la carga: tiene que esperar a esa fila. Cuando la otra persona confirma, la
 * carga tiene que ver su asiento y retirarlo con los demás.
 *
 * Mientras dura el candado no se consulta nada con el cliente compartido (vale con una sola
 * conexión). Los años son los de la carga (el arranque solo admite ese ejercicio), no dependen
 * del día. Necesita MySQL.
 */
import { describe, it, expect, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { crearClienteBD, prisma } from '../config/database';
import { aplicarFase, confirmarCarga } from '../services/arranque/aplicar.service';
import { EJERCICIO_ARRANQUE } from '../services/arranque/analisis.service';
import { subirYAnalizar } from '../services/arranque/cargas.service';
import { borrarEmpresas } from './b7-c1-limpieza';
import { AJUSTES_A, ficherosEmpresaA } from './fixtures/arranque/generar';
import { empresaDePrueba, TODOS, USUARIO_PRUEBA as U } from './fixtures/arranque/importar';

const E = `b9-2-02-r1-hueco-${Date.now()}${randomBytes(3).toString('hex')}`;
/** El año que la carga pasa a la gestoría. */
const ANIO = EJERCICIO_ARRANQUE - 1;
const otro = crearClienteBD();

describe('B9-2-02-R1: la carga de arranque espera a quien está grabando en el año que pasa a la gestoría', () => {
  afterAll(async () => {
    await otro.$disconnect();
    await prisma.auditLog.deleteMany({ where: { companyId: E } });
    await borrarEmpresas([E]);
  }, 60_000);

  it('un asiento a medio grabar en ese año no queda en firme sin retirar', async () => {
    await empresaDePrueba(E);
    const r = await subirYAnalizar(E, EJERCICIO_ARRANQUE, U, Object.values(ficherosEmpresaA()), AJUSTES_A, TODOS);
    await confirmarCarga(E, EJERCICIO_ARRANQUE, r.carga.id, r.vista.huella, U);
    expect(await prisma.fiscalYear.count({ where: { companyId: E, label: String(ANIO) } })).toBe(0);
    // La fila del mes ya existe (la deja prepararBloqueoFecha antes de cada transacción que graba).
    await prisma.periodo.create({ data: { companyId: E, ejercicio: ANIO, mes: 3, estado: 'abierto', fechaApertura: new Date().toISOString() } });

    let avisar: () => void = () => undefined;
    let marcarLanzada: () => void = () => undefined;
    const grabado = new Promise<void>((res) => (avisar = res));
    const lanzada = new Promise<void>((res) => (marcarLanzada = res));
    let terminada = false;
    let seguiaPendiente = false;
    let asientoId = '';
    const quienGraba = otro.$transaction(
      async (tx) => {
        // Lo mismo que bloquearYComprobarFechaAbierta: el ejercicio (no existe) y el mes, bloqueados.
        expect(await tx.$queryRaw<unknown[]>`SELECT estado, llevanza FROM FiscalYear WHERE companyId = ${E} AND label = ${String(ANIO)} FOR UPDATE`).toHaveLength(0);
        expect(await tx.$queryRaw<unknown[]>`SELECT estado FROM Periodo WHERE companyId = ${E} AND ejercicio = ${ANIO} AND mes = 3 FOR UPDATE`).toHaveLength(1);
        const a = await tx.journalEntry.create({
          data: {
            companyId: E,
            fecha: new Date(Date.UTC(ANIO, 2, 10)),
            numeroAsiento: 'COB-90001',
            descripcion: 'Cobro de mentira a medio grabar',
            origen: 'TESORERIA',
            estado: 'POSTED',
            lineas: {
              create: [
                { companyId: E, accountCode: '570', accountName: 'Caja', debe: 100, haber: 0 },
                { companyId: E, accountCode: '4300000001', accountName: 'Cliente de mentira', debe: 0, haber: 100 },
              ],
            },
          },
        });
        asientoId = a.id;
        avisar();
        await lanzada;
        // Se le da tiempo a la carga: si no espera a la fila del mes, termina antes.
        for (let i = 0; i < 40 && !terminada; i++) await new Promise((res) => setTimeout(res, 150));
        seguiaPendiente = !terminada;
      },
      { timeout: 30_000, maxWait: 15_000, isolationLevel: 'ReadCommitted' },
    );
    await Promise.race([grabado, quienGraba]);
    const enVuelo = aplicarFase(E, EJERCICIO_ARRANQUE, r.carga.id, U)
      .then(
        (f) => f.fase,
        (e: { message?: string }) => `ERROR: ${e.message}`,
      )
      .finally(() => {
        terminada = true;
      });
    marcarLanzada();
    await quienGraba;

    expect(await enVuelo).toBe('EJERCICIOS');
    expect((await prisma.fiscalYear.findFirstOrThrow({ where: { companyId: E, label: String(ANIO) } })).llevanza).toBe('EXTERNA');
    // El asiento de la otra persona se retira con los demás del año: no queda en firme en un año de solo lectura.
    expect((await prisma.journalEntry.findUniqueOrThrow({ where: { id: asientoId } })).estado).toBe('SUSTITUIDO');
    expect(seguiaPendiente).toBe(true);
  }, 90_000);
});
