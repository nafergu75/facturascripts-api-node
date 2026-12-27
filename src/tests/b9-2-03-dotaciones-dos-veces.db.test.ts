/**
 * B9-2-03. «Calcular amortización» dos veces seguidas (doble clic o reintento): la
 * segunda petición calculaba su plan ANTES de que la primera confirmara y abría su
 * transacción después, así que creaba otro asiento en borrador del mismo mes y la
 * dotación pasaba a apuntar al suyo. El de la primera quedaba huérfano y aprobable
 * (gasto y 281 dos veces).
 *
 * El orden se fuerza sin depender del reloj: la primera llamada, justo después de
 * calcular su plan (cuando prepara el plan de cuentas, que es lo último que hace
 * antes de abrir su transacción), deja pasar entera a la otra. Vale igual con una
 * sola conexión.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { calcularDotaciones, crearActivo } from '../services/arranque/inmovilizado.service';
import * as planCuentas from '../services/puestaEnMarcha/planCuentas';

const E = `b9-2-03-${Date.now()}${randomBytes(3).toString('hex')}`;
const U = 'usuario-b9-2-03';

describe('B9-2-03: dos cálculos de amortización seguidos', () => {
  beforeAll(async () => {
    await prisma.company.create({ data: { id: E, name: 'B9-2-03', fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
    await crearActivo(E, { descripcion: 'Torno', subcuentaBien: '2130000000', fechaAlta: '2027-01-01', coste: 12000, coeficiente: 10 }, U);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('la que calculó su plan antes de que la otra confirmara no crea un segundo asiento del mismo mes', async () => {
    const real = planCuentas.prepararPlanEmpresa;
    let otra: Awaited<ReturnType<typeof calcularDotaciones>> | undefined;
    let colada = false;
    jest.spyOn(planCuentas, 'prepararPlanEmpresa').mockImplementation(async (...args: Parameters<typeof real>) => {
      if (!colada) {
        colada = true;
        // La otra petición, entera, entre el plan de la primera y su transacción.
        otra = await calcularDotaciones(E, '2027-01', U);
      }
      return real(...args);
    });

    const primera = await calcularDotaciones(E, '2027-01', U);

    expect(colada).toBe(true);
    expect(otra!.meses.map((m) => m.periodo)).toEqual(['2027-01']);
    // Un solo asiento vivo de amortización para enero, y es el que referencia la dotación.
    const vivos = await prisma.journalEntry.findMany({
      where: { companyId: E, origen: 'AMORTIZACION', estado: { in: ['DRAFT', 'PENDING_REVIEW', 'POSTED'] } },
      select: { id: true, numeroAsiento: true },
    });
    expect(vivos.map((a) => a.numeroAsiento)).toEqual([otra!.meses[0].asiento!.numero]);
    const dotaciones = await prisma.dotacionAmortizacion.findMany({ where: { companyId: E, periodo: '2027-01' } });
    expect(dotaciones).toHaveLength(1);
    expect(dotaciones[0].journalEntryId).toBe(vivos[0].id);
    // La que llega tarde responde como cuando no queda nada por apuntar.
    expect(primera.meses).toEqual([]);
    expect(primera.texto).toBe('No hay amortización pendiente hasta 01/2027.');
  });
});
