/**
 * CAL-03: lectura de la consulta del listado de asientos del motor contable
 * (GET /accounting/journal-entries), sin BD. Estados en lista, fechas de dia
 * completo y paginacion opcional (sin page ni limit, el modo antiguo).
 */
import { describe, it, expect } from '@jest/globals';
import { consultaListadoAsientos, ESTADOS_ASIENTO, MAX_LISTADO_SIN_PAGINAR } from '../utils/listadoAsientos';
import { HttpError } from '../utils/http-errors';

const error = (q: Record<string, unknown>): HttpError => {
  try {
    consultaListadoAsientos(q);
  } catch (e) {
    return e as HttpError;
  }
  throw new Error('No ha lanzado');
};

describe('consultaListadoAsientos', () => {
  it('sin nada: sin pagina (modo antiguo) y sin estados ni fechas', () => {
    const r = consultaListadoAsientos({});
    expect(r.pagina).toBeNull();
    expect(r.filtros.estados).toBeUndefined();
    expect(r.filtros.desde).toBeUndefined();
    expect(r.filtros.hastaExcl).toBeUndefined();
    expect(MAX_LISTADO_SIN_PAGINAR).toBe(1000);
  });

  it('estado admite una lista separada por comas, sin espacios ni vacios', () => {
    expect(consultaListadoAsientos({ estado: 'DRAFT,PENDING_REVIEW' }).filtros.estados).toEqual(['DRAFT', 'PENDING_REVIEW']);
    expect(consultaListadoAsientos({ estado: 'POSTED, ' }).filtros.estados).toEqual(['POSTED']);
    expect(consultaListadoAsientos({ estado: '' }).filtros.estados).toBeUndefined();
  });

  it('SUSTITUIDO se filtra tal cual, que es como se graba en la base (no con su etiqueta)', () => {
    expect(ESTADOS_ASIENTO).toContain('SUSTITUIDO');
    expect(consultaListadoAsientos({ estado: 'SUSTITUIDO' }).filtros.estados).toEqual(['SUSTITUIDO']);
    expect(consultaListadoAsientos({ estado: 'SUSTITUIDO,SUSTITUIDO' }).filtros.estados).toEqual(['SUSTITUIDO']);
  });

  it('un estado desconocido es un 400 que dice cuales valen', () => {
    const e = error({ estado: 'FOO' });
    expect(e).toBeInstanceOf(HttpError);
    expect(e.statusCode).toBe(400);
    expect(e.message).toContain('Estado no válido: FOO');
    expect(e.message).toContain('DRAFT, PENDING_REVIEW, POSTED, REVERSED o SUSTITUIDO');
  });

  it('fechas que no existen o en otro formato: 400', () => {
    expect(error({ desde: '2026-02-30' }).statusCode).toBe(400);
    expect(error({ desde: '31/03/2026' }).message).toContain('Fecha no válida en «desde»: usa AAAA-MM-DD.');
    expect(error({ hasta: 'x' }).message).toContain('«hasta»');
  });

  it('desde y hasta de dia completo: hastaExcl es el dia siguiente a medianoche UTC', () => {
    const { filtros } = consultaListadoAsientos({ desde: '2026-03-01', hasta: '2026-03-31' });
    expect(filtros.desde?.toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(filtros.hastaExcl?.toISOString()).toBe('2026-04-01T00:00:00.000Z');
  });

  it('desde posterior a hasta: 400', () => {
    expect(error({ desde: '2026-04-01', hasta: '2026-03-01' }).statusCode).toBe(400);
  });

  it('page o limit activan la paginacion (50 por defecto, 200 como mucho)', () => {
    expect(consultaListadoAsientos({ page: '3' }).pagina).toEqual({ limit: 50, offset: 100, page: 3 });
    expect(consultaListadoAsientos({ limit: '999' }).pagina?.limit).toBe(200);
    expect(consultaListadoAsientos({ page: '0', limit: 'x' }).pagina).toEqual({ limit: 50, offset: 0, page: 1 });
  });

  it('origen pasa tal cual', () => {
    expect(consultaListadoAsientos({ origen: 'NOMINA' }).filtros.origen).toBe('NOMINA');
  });
});
