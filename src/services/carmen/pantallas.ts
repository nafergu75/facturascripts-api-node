/**
 * Permisos que abren cada pantalla de la app (basta uno): los mismos que pide su
 * entrada del menu (web/components/dashboard/nav.ts). Carmen los usa para no
 * enlazar a nadie una pantalla que no puede abrir (bloque 7, A1).
 *
 * Gana el prefijo mas largo. Una ruta que no esta aqui (Datos de la empresa,
 * Configuracion, Carmen) no pide permiso.
 */
const VENTAS = ['ventas:read', 'contabilidad:read'];
const COMPRAS = ['compras:read', 'contabilidad:read'];
const CONTABILIDAD = ['contabilidad:read'];
const TESORERIA = ['tesoreria:read'];

const PANTALLAS: Array<[string, string[]]> = [
  ['/dashboard/clientes', VENTAS],
  ['/dashboard/productos', VENTAS],
  ['/dashboard/facturas', VENTAS],
  ['/dashboard/proformas', VENTAS],
  ['/dashboard/ventas/lector-ingresos', ['ventas:write']],
  ['/dashboard/ventas/pendientes-2026', ['ventas:read']],
  ['/dashboard/proveedores', COMPRAS],
  ['/dashboard/compras/lector-gastos', ['compras:write']],
  ['/dashboard/compras/nueva', ['compras:write']],
  ['/dashboard/compras', COMPRAS],
  ['/dashboard/movimientos', CONTABILIDAD],
  ['/dashboard/plan-contable', CONTABILIDAD],
  ['/dashboard/motor-contable', CONTABILIDAD],
  ['/dashboard/informes', CONTABILIDAD],
  ['/dashboard/mayor-terceros', CONTABILIDAD],
  ['/dashboard/contabilidad/puesta-en-marcha', ['contabilidad:write']],
  ['/dashboard/contabilidad', CONTABILIDAD],
  ['/dashboard/cierre-contable', ['contabilidad:write']],
  ['/dashboard/registro-mercantil', CONTABILIDAD],
  ['/dashboard/archivo', CONTABILIDAD],
  // Extractos solo sirve para subir un extracto.
  ['/dashboard/tesoreria/extractos', ['tesoreria:write']],
  ['/dashboard/tesoreria', TESORERIA],
  ['/dashboard/fiscal', ['impuestos:read']],
  ['/dashboard/nominas/importar', ['nominas:write']],
  ['/dashboard/nominas', ['nominas:read']],
];

/** Permisos de la pantalla de `href` (sin consulta ni ancla). Lista vacia: no pide ninguno. */
export function permisosDePantalla(href: string): string[] {
  const ruta = href.split(/[?#]/)[0].replace(/\/+$/, '');
  let mejor: [string, string[]] | null = null;
  for (const p of PANTALLAS) {
    if ((ruta === p[0] || ruta.startsWith(`${p[0]}/`)) && (!mejor || p[0].length > mejor[0].length)) mejor = p;
  }
  return mejor ? mejor[1] : [];
}

/** Si quien pregunta puede abrir `href`. Lo de fuera de la app (https://...) no se filtra aqui. */
export function pantallaPermitida(href: string, puede: (permisos: string[]) => boolean): boolean {
  if (!href.startsWith('/dashboard')) return true;
  const permisos = permisosDePantalla(href);
  return !permisos.length || puede(permisos);
}
