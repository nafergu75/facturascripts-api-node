// A1 (bloque 7): al pedirle a Carmen que haga algo («crea un asiento», «sube el extracto»)
// contestaba «Puedes hacerlo en…» con un enlace, sin mirar si quien pregunta puede abrir esa
// pantalla. A Ventas le enlazaba el Motor contable, Compras, Tesoreria o los modelos.
import { readFileSync } from 'fs';
import { join } from 'path';
import { peticionDeAccion } from '../services/carmen/charla';
import { permisosDeRoles, cubrePermisos } from '../services/rbac.service';

const puede = (rol: string) => (necesarios: string[]) => cubrePermisos(permisosDeRoles([rol]), necesarios);
const destino = (texto: string, rol: string) => peticionDeAccion(texto, puede(rol))?.destino ?? null;

describe('Carmen: «eso se hace en…» solo enlaza pantallas que el perfil puede abrir', () => {
  it.each([
    ['crea un asiento de regularizacion', '/dashboard/motor-contable'],
    ['registra un gasto de gasolina', '/dashboard/compras'],
    ['da de alta un proveedor nuevo', '/dashboard/proveedores'],
    ['sube el extracto del banco', '/dashboard/tesoreria/extractos'],
    ['crea una cuenta bancaria', '/dashboard/tesoreria/cuentas'],
    ['presenta el modelo 303', '/dashboard/fiscal'],
    ['registra el cierre del ejercicio', '/dashboard/contabilidad/cierre-ejercicio'],
  ])('Ventas pide «%s»: sin enlace a %s', (texto, href) => {
    const d = destino(texto, 'ventas');
    expect(d).not.toBeNull();
    expect(d).toMatchObject({ href, permitido: false });
    expect(destino(texto, 'admin')).toMatchObject({ href, permitido: true });
  });

  it.each([
    ['crea una factura para el cliente', '/dashboard/facturas'],
    ['crea una proforma', '/dashboard/proformas'],
    ['da de alta un cliente', '/dashboard/clientes'],
  ])('Ventas pide «%s»: si enlaza %s', (texto, href) => {
    expect(destino(texto, 'ventas')).toMatchObject({ href, permitido: true });
  });

  it('Solo lectura llega a las pantallas que puede leer; el contable, a las suyas', () => {
    expect(destino('crea un asiento', 'solo_lectura')).toMatchObject({ permitido: true });
    expect(destino('sube el extracto del banco', 'contable')).toMatchObject({ permitido: true });
    expect(destino('crea una factura para el cliente', 'contable')).toMatchObject({ permitido: true });
  });

  it('sin la funcion de permisos (uso antiguo) todo destino se da por permitido', () => {
    expect(peticionDeAccion('crea un asiento')?.destino).toMatchObject({ permitido: true });
    expect(peticionDeAccion('hola')).toBeNull();
  });

  it('el enrutador pasa los permisos de quien pregunta y no enlaza lo que no puede abrir', () => {
    const fuente = readFileSync(join(__dirname, '../services/carmen/enrutador.ts'), 'utf8');
    expect(fuente).toMatch(/peticionDeAccion\(n\.texto, \(p\) => tiene\(ctx, \.\.\.p\)\)/);
    expect(fuente).toMatch(/d\?\.permitido \? \{ enlaces:/);
  });
});
