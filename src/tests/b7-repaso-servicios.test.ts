// Bloque 7, tanda A: las lineas de servicio que la revision encontro sin prueba propia.
const mockPrisma = {
  bankMovement: { findMany: jest.fn() },
  product: { findMany: jest.fn(async () => []), upsert: jest.fn(), create: jest.fn(), update: jest.fn() },
  productFamily: { findMany: jest.fn(async () => []), create: jest.fn() },
  $transaction: jest.fn(),
};
jest.mock('../config/database', () => ({ prisma: mockPrisma }));

import { cargosParaPago } from '../services/nominas/informes';
import { importarProductos } from '../services/productos.service';
import { vistaTapada } from '../services/arranque/cargas.service';
import { respuestaFicha, FICHAS } from '../services/carmen/faq/faq';
import { permisosDePantalla, pantallaPermitida } from '../services/carmen/pantallas';
import { permisosDeRoles, cubrePermisos } from '../services/rbac.service';
import type { VistaCarga } from '../services/arranque/analisis.service';

const puede = (rol: string) => (necesarios: string[]) => cubrePermisos(permisosDeRoles([rol]), necesarios);

describe('pago de nominas: movimientos del banco candidatos', () => {
  it('la cuenta se nombra con las cuatro ultimas cifras del IBAN, no con ocho', async () => {
    mockPrisma.bankMovement.findMany.mockResolvedValue([
      { id: 'm1', fecha: '2026-06-30', importe: -1500, concepto: 'NOMINAS', cuentaBancariaId: 'c1', cuentaBancaria: { bancoNombre: 'Banco', iban: 'ES91 2100 0418 4502 0005 1332', subcuentaCodigo: '5720001' } },
    ]);
    const [cargo] = await cargosParaPago('E', 1500, '2026-06-30');
    expect(cargo.cuenta).toBe('Banco · ••••1332 (5720001)');
    expect(cargo.cuenta).not.toContain('0005');
  });
});

describe('importar productos sin ver el coste', () => {
  const CSV = Buffer.from('Referencia;Descripcion;Precio;Precio de compra\nP1;Producto uno;10;6,5\n', 'utf8');
  it('con la opcion, la fila llega sin precio de compra; sin ella, con el', async () => {
    const sin = (await importarProductos('E', CSV, 'productos.csv', true, { sinPrecioCompra: true })) as { muestra: Array<{ referencia: string; precioCompra: number | null }> };
    expect(sin.muestra).toEqual([expect.objectContaining({ referencia: 'P1', precioCompra: null })]);
    const con = (await importarProductos('E', CSV, 'productos.csv', true)) as { muestra: Array<{ precioCompra: number | null }> };
    expect(con.muestra[0].precioCompra).toBe(6.5);
  });
});

describe('borrador de arranque guardado antes del bloque 7', () => {
  it('la vista sale con el IBAN de los bancos tapado, y sin vista sigue siendo null', () => {
    const vista = { bancos: [{ subcuenta: '5720000001', cuenta: 'ES9121000418450200051332' }, { subcuenta: '5720000002', cuenta: null }] } as unknown as VistaCarga;
    expect(vistaTapada(vista)!.bancos).toEqual([{ subcuenta: '5720000001', cuenta: 'ES** **** **** 1332' }, { subcuenta: '5720000002', cuenta: null }]);
    expect(vistaTapada({ bancos: null } as unknown as VistaCarga)).toEqual({ bancos: null });
    expect(vistaTapada(null)).toBeNull();
  });
});

describe('Carmen: fichas de ayuda y pantallas por permiso', () => {
  const cierre = FICHAS.find((f) => f.enlaceApp?.href === '/dashboard/contabilidad/cierre-ejercicio')!;
  const facturas = FICHAS.find((f) => f.enlaceApp?.href === '/dashboard/facturas')!;

  it('Ventas recibe la explicacion del cierre sin el enlace a la pantalla; el administrador, con el', () => {
    expect(cierre).toBeDefined();
    const ventas = respuestaFicha(cierre, puede('ventas'));
    expect(ventas.texto).toBe(cierre.respuesta);
    expect(ventas.enlaces).toBeUndefined();
    expect(respuestaFicha(cierre, puede('admin')).enlaces).toEqual([cierre.enlaceApp]);
    expect(respuestaFicha(cierre).enlaces).toEqual([cierre.enlaceApp]);
  });

  it('Ventas conserva el enlace a sus pantallas', () => {
    expect(respuestaFicha(facturas, puede('ventas')).enlaces).toEqual([facturas.enlaceApp]);
  });

  it('ninguna ficha enlaza a Ventas ni a Solo lectura una pantalla que su menu no tiene', () => {
    for (const rol of ['ventas', 'solo_lectura']) {
      for (const f of FICHAS) {
        const r = respuestaFicha(f, puede(rol));
        for (const href of [...(r.enlaces ?? []).map((e) => e.href), r.fuente?.url ?? '']) {
          if (href.startsWith('/dashboard')) expect([rol, href, pantallaPermitida(href, puede(rol))]).toEqual([rol, href, true]);
        }
      }
    }
  });

  it('una fuente interna prohibida se queda sin direccion', () => {
    const f = { ...cierre, fuente: { titulo: 'Cierre', url: '/dashboard/contabilidad/cierre-ejercicio' } };
    expect(respuestaFicha(f, puede('ventas')).fuente).toMatchObject({ titulo: 'Cierre', url: '' });
    expect(respuestaFicha({ ...cierre, fuente: { titulo: 'AEAT', url: 'https://sede.agenciatributaria.gob.es' } }, puede('ventas')).fuente!.url).toMatch(/^https/);
  });

  it('permisos de pantalla: gana el prefijo mas largo y la consulta no cuenta', () => {
    expect(permisosDePantalla('/dashboard/tesoreria/extractos')).toEqual(['tesoreria:write']);
    expect(permisosDePantalla('/dashboard/tesoreria/conciliacion')).toEqual(['tesoreria:read']);
    expect(permisosDePantalla('/dashboard/compras/nueva?tipo=rectificativa')).toEqual(['compras:write']);
    expect(permisosDePantalla('/dashboard/fiscal/modelo-303')).toEqual(['impuestos:read']);
    expect(permisosDePantalla('/dashboard/empresa')).toEqual([]);
    expect(permisosDePantalla('/dashboard/comprasX')).toEqual([]);
  });
});
