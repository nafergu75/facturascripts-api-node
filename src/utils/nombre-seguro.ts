import { randomBytes } from 'crypto';

/**
 * Nombre de fichero apto para una ruta de almacenamiento. Los nombres llegan del
 * cliente: sin limpiar, "../../x" escribiria fuera de la carpeta prevista.
 * Se queda con el ultimo segmento y con caracteres seguros.
 */
export function nombreSeguro(nombre: string): string {
  const base = nombre.split(/[\\/]/).pop() ?? '';
  const limpio = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  return limpio.slice(0, 120) || 'archivo';
}

/**
 * Marca irrepetible de una subida (12 hexadecimales), para que cada una tenga su propio fichero:
 * deshacer una no puede borrar el de otra. Corta a propósito: en Vercel Blob se guarda la URL entera
 * (57 caracteres solo de servidor) y casi todas las columnas de destino son VARCHAR(191); con un UUID
 * no cabía. Con esta marca y el nombre recortado queda además sitio para la carpeta de las vistas previas
 * («preview/», «development/»): sin ella, la ruta no pasa de 179.
 */
export function marcaSubida(): string {
  return randomBytes(6).toString('hex');
}

/** Recorta un nombre de fichero a `max` caracteres sin perder la extensión. Solo para la ruta: el nombre que ve la persona no cambia. */
export function recortarNombre(nombre: string, max: number): string {
  if (nombre.length <= max) return nombre;
  const ext = /\.[A-Za-z0-9]{1,5}$/.exec(nombre)?.[0] ?? '';
  return nombre.slice(0, max - ext.length) + ext;
}
