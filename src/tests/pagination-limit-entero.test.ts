/**
 * AUTZB-07 (revision): limit=10.5 pasaba tal cual a Prisma (take: 10.5), que lo
 * rechaza con un 500 en /ocr/sessions, /ocr/status y /movements.
 */
import { parsePagination } from '../utils/pagination';

describe('parsePagination: limit entero', () => {
  it('un limit con decimales se redondea hacia abajo', () => {
    expect(parsePagination({ limit: '10.5' }).limit).toBe(10);
  });

  it('un limit entre 0 y 1 queda en 1', () => {
    expect(parsePagination({ limit: '0.5' }).limit).toBe(1);
  });

  it('el offset por pagina sale entero', () => {
    expect(parsePagination({ limit: '10.7', page: '3' }).offset).toBe(20);
  });
});
