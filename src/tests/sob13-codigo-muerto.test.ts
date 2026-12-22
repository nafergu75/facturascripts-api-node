/**
 * SOB-13: inventario de codigo muerto. Los ficheros «ELIMINAR SEGURO» de la
 * auditoria ya se borraron (bloques 4 y 5) y la funcion de FacturaScripts de
 * asientos.service.ts se fue con el cliente FS (0ff2a39). Este test evita que
 * vuelvan por un merge o una copia, y comprueba que lo que se queda a proposito
 * (vencimientos.service.ts y los modelos legado Vencimiento y Cobro, porque el
 * esquema solo cambia de forma aditiva) sigue en su sitio.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const raiz = join(__dirname, '..', '..');
const leer = (rel: string) => readFileSync(join(raiz, rel), 'utf8');

describe('SOB-13: el codigo muerto borrado no vuelve', () => {
  it('no existen los ficheros ELIMINAR SEGURO', () => {
    const borrados = [
      'src/docs/swagger-config.ts',
      'src/middleware/swagger.middleware.ts',
      'src/middleware/deprecation.middleware.ts',
      'src/middleware/periodo.middleware.ts',
      'src/middleware/rbac.middleware.ts',
      'src/domain/company.model.ts',
      'src/domain/facturaIngreso.model.ts',
      'src/sdk/sdk.ts',
      'src/services/contabilidad.service.ts',
      'src/hooks/useCompanyId.ts',
      'src/FRONTEND_README.md',
      'scripts/seed-demo.ts',
      'docker-compose.yml',
      'START_DEV.sh',
      'dashboard.html',
      'integrate.js',
      'prototype-carmen.js',
      '_archive',
    ];
    expect(borrados.filter((f) => existsSync(join(raiz, f)))).toEqual([]);
  });

  it('asientos.service.ts ya no tiene la funcion de FacturaScripts', () => {
    expect(leer('src/services/asientos.service.ts')).not.toMatch(/crearAsientoEnFacturascriptsDesdeFactura/);
  });

  it('package.json no declara csv-parse, uuid ni @types/uuid', () => {
    const pkg = JSON.parse(leer('package.json'));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    expect(['csv-parse', 'uuid', '@types/uuid'].filter((d) => d in deps)).toEqual([]);
  });
});

describe('SOB-13: lo que se queda a proposito sigue ahi', () => {
  it('vencimientos.service.ts existe', () => {
    expect(existsSync(join(raiz, 'src/services/vencimientos.service.ts'))).toBe(true);
  });

  it('el esquema conserva los modelos legado Vencimiento y Cobro (esquema solo aditivo)', () => {
    const esquema = leer('prisma/schema.prisma');
    expect(esquema).toMatch(/^model Vencimiento \{/m);
    expect(esquema).toMatch(/^model Cobro \{/m);
  });
});
