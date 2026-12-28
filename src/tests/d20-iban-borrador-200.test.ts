/**
 * D20 (modelo 200): el borrador que se enseña en pantalla lleva la línea de cada página
 * del fichero; la del documento de ingreso o devolución (DID00) lleva el IBAN de la
 * empresa cuando sale a devolver. En la respuesta de pantalla esa línea va con el IBAN
 * tapado (se tapa, no se quita, y conserva su longitud). El fichero oficial se descarga
 * aparte y no pasa por aquí.
 */
import express from 'express';
import request from 'supertest';

const mockBorrador200 = jest.fn();
const mockFichero200 = jest.fn();
jest.mock('../services/borradoresAeat.service', () => ({
  ...jest.requireActual('../services/borradoresAeat.service'),
  borrador200: (...a: unknown[]) => mockBorrador200(...a),
  fichero200: (...a: unknown[]) => mockFichero200(...a),
}));
jest.mock('../services/auditoria.service', () => ({ auditarDescarga: jest.fn(async () => undefined) }));

import { DISENO_200 } from '../aeat/oficial/modelo200';
import { borradoresAeatController, borradorParaPantalla } from '../controllers/borradoresAeat.controller';

const IBAN = 'ES9121000418450200051332';

describe('D20 · borrador del 200 en pantalla', () => {
  const did = DISENO_200.paginas.DID00;
  const campo = did.campos.find((c) => /IBAN/i.test(c.desc))!;
  const linea = (iban: string) => {
    const base = ' '.repeat(did.longitud).split('');
    iban.padEnd(campo.len, ' ').split('').forEach((ch, i) => (base[campo.pos - 1 + i] = ch));
    return base.join('');
  };

  it('el diseño del 200 tiene el IBAN en la página DID00', () => {
    expect(campo).toMatchObject({ pos: 243, len: 34 });
  });

  it('tapa el IBAN de la línea DID00 sin cambiar su longitud ni el resto de páginas', () => {
    const b = {
      ejercicio: 2026,
      paginas: [
        { codigo: '01000', titulo: 'Página 1', casillas: { '00552': 100 }, linea: 'X'.repeat(50) },
        { codigo: 'DID00', titulo: 'Documento de ingreso o devolución', casillas: {}, linea: linea(IBAN) },
      ],
    };

    const r = borradorParaPantalla('200', b);

    expect(JSON.stringify(r)).not.toContain(IBAN);
    expect(r.paginas[1].linea).toHaveLength(did.longitud);
    expect(r.paginas[1].linea.slice(campo.pos - 1, campo.pos - 1 + campo.len)).toBe('ES******************1332'.padEnd(campo.len, ' '));
    expect(r.paginas[0]).toEqual(b.paginas[0]);
    // El borrador de origen (del que sale el fichero) no se toca.
    expect(b.paginas[1].linea).toContain(IBAN);
  });

  it('sin IBAN en la línea, o en el 390 y el 347 (no llevan cuenta), no cambia nada', () => {
    const sin = { paginas: [{ codigo: 'DID00', titulo: 't', casillas: {}, linea: linea('') }] };
    expect(borradorParaPantalla('200', sin)).toEqual(sin);
    const b390 = { paginas: [{ codigo: '39001', titulo: 't', casillas: {}, linea: `A${IBAN}` }] };
    expect(borradorParaPantalla('390', b390)).toEqual(b390);
  });

  it('la respuesta del borrador va sin el IBAN entero y la descarga del fichero oficial, con él', async () => {
    const paginas = [{ codigo: 'DID00', titulo: 'Documento de ingreso o devolución', casillas: {}, linea: linea(IBAN) }];
    mockBorrador200.mockResolvedValue({ ejercicio: 2025, paginas, errores: [], fichero: linea(IBAN) });
    mockFichero200.mockResolvedValue({ nombre: '200_2025.txt', contenido: linea(IBAN), advertencias: [] });
    const app = express();
    app.get('/borradores/:modelo', borradoresAeatController.borrador);
    app.get('/borradores/:modelo/fichero', borradoresAeatController.fichero);

    const pantalla = await request(app).get('/borradores/200?ejercicio=2025');
    expect(pantalla.status).toBe(200);
    expect(JSON.stringify(pantalla.body)).toContain('ES******************1332');
    expect(JSON.stringify(pantalla.body)).not.toContain(IBAN);

    const fichero = await request(app).get('/borradores/200/fichero?ejercicio=2025');
    expect(fichero.status).toBe(200);
    expect(fichero.text).toBe(linea(IBAN));
  });
});
