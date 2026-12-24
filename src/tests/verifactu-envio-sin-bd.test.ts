/**
 * El envio a VERI*FACTU cuando no se puede leer la base (sin BD real):
 * enviarPendientes no lanza, devuelve el resumen vacio marcado con
 * `sinBaseDeDatos` y lo anota en el log. Con esa marca, /cron/verifactu-envio
 * responde 503 (lo prueba verifactu-envios-rutas.test.ts) para que el
 * planificador externo (cron-job.org) cuente el fallo y avise si se repite.
 */
const mockGroupBy = jest.fn();
jest.mock('../config/database', () => ({ prisma: { verifactuRegistro: { groupBy: (...a: unknown[]) => mockGroupBy(...a) } } }));

import { describe, it, expect } from '@jest/globals';
import { logger } from '../config/logger';
import { enviarPendientes } from '../services/verifactu/envio.service';

describe('enviarPendientes sin base de datos', () => {
  it('devuelve el resumen vacio con sinBaseDeDatos y no lanza', async () => {
    mockGroupBy.mockRejectedValue(new Error("Can't reach database server at `host:4000`"));
    const log = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const r = await enviarPendientes({ presupuestoMs: 10_000 });
    expect(r).toEqual({
      cadenas: 0, lotes: 0, registros: 0, aceptados: 0, conErrores: 0, rechazados: 0, temporales: 0, bloqueados: 0, omitidas: [],
      sinBaseDeDatos: true,
    });
    expect(log).toHaveBeenCalledWith('[verifactu] envío: no se han podido leer las cadenas pendientes', expect.anything());
    log.mockRestore();
  });

  it('sin la marca cuando la base responde (aunque no haya nada que enviar)', async () => {
    mockGroupBy.mockResolvedValue([]);
    const r = await enviarPendientes({ presupuestoMs: 10_000 });
    expect(r.sinBaseDeDatos).toBeUndefined();
    expect(r.cadenas).toBe(0);
  });
});
