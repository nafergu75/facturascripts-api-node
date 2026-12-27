// Ayuda de las pruebas b7-c1 con base de datos: borra todo lo que cuelga de las empresas
// que crea cada fichero, para no dejar nada en la base compartida de pruebas.
import { prisma } from '../config/database';

/**
 * Borra las filas de todas las tablas con columna `companyId` de esas empresas y, al
 * final, las empresas. Las tablas se repasan varias veces: una que no se deja borrar
 * por una clave ajena se vuelve a intentar cuando ya no quedan las que la apuntan.
 * Si al final queda algo, falla diciendo que tabla.
 */
export async function borrarEmpresas(ids: string[]): Promise<void> {
  if (!ids.length) return;
  const marcas = ids.map(() => '?').join(',');
  const filas = await prisma.$queryRaw<Array<{ t: string }>>`SELECT TABLE_NAME AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'companyId'`;
  let pendientes = filas.map((f) => f.t).filter((t) => /^[A-Za-z0-9_]+$/.test(t));
  for (let vuelta = 0; vuelta < 8 && pendientes.length; vuelta++) {
    const quedan: string[] = [];
    for (const t of pendientes) {
      try {
        await prisma.$executeRawUnsafe(`DELETE FROM \`${t}\` WHERE companyId IN (${marcas})`, ...ids);
      } catch {
        quedan.push(t);
      }
    }
    if (quedan.length === pendientes.length) {
      throw new Error(`Limpieza de las pruebas: no se han podido vaciar ${quedan.join(', ')} de ${ids.join(', ')}.`);
    }
    pendientes = quedan;
  }
  await prisma.company.deleteMany({ where: { id: { in: ids } } });
}
