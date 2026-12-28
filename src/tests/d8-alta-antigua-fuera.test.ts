/**
 * D8: el alta antigua de facturas de gasto (sin asiento, sin validar y sin
 * rastro) ya no vive en el código de la aplicación. Solo la usaban las pruebas
 * para preparar datos, así que queda en src/tests/ayuda-gasto-sin-asiento.ts.
 * Sin base de datos: se mira el código.
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

const src = join(__dirname, '..');
const servicio = readFileSync(join(src, 'services', 'expense-invoices.service.ts'), 'utf8');

function ficheros(dir: string, salida: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    const ruta = join(dir, f);
    if (statSync(ruta).isDirectory()) {
      if (ruta !== join(src, 'tests')) ficheros(ruta, salida);
    } else if (f.endsWith('.ts')) salida.push(ruta);
  }
  return salida;
}

describe('D8: el alta antigua de gastos, fuera de la aplicación', () => {
  it('el servicio de gastos ya no tiene el alta sin asiento ni su numeración propia', () => {
    expect(servicio).not.toContain('crearGastoSinAsiento');
    expect(servicio).not.toContain('resolverNumeroFactura');
    expect(servicio).not.toContain('CrearFacturaGastoDTO');
  });

  it('crearGasto solo tiene la firma que valida y contabiliza', () => {
    const firmas = servicio.match(/^function crearGasto\(.*$/gm) ?? [];
    expect(firmas).toHaveLength(1);
    expect(firmas[0]).toContain("opciones: OpcionesAlta & { contabilizar: 'POSTED' | 'DRAFT' }");
    expect(firmas[0]).not.toContain('opciones: OpcionesAlta =');
  });

  it('nada de la aplicación importa la ayuda de las pruebas', () => {
    const culpables = ficheros(src).filter((f) => readFileSync(f, 'utf8').includes('ayuda-gasto-sin-asiento'));
    expect(culpables).toEqual([]);
  });
});
