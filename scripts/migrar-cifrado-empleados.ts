/**
 * SEG-06: cifra el NAF y la discapacidad de los trabajadores que siguen en claro
 * (altas anteriores al cambio) y pone a NULL las columnas en claro. Lo aplica
 * Ignacio a mano, DESPUES de aplicar el esquema (columnas nafEnc y
 * discapacidadEnc, prisma/arreglos/2026-12-21-SEG-06.sql) y de desplegar el
 * codigo que las lee. Procedimiento en docs/SEGURIDAD_Y_SECRETOS.md,
 * «Cifrado de datos personales en reposo».
 *
 *   DATABASE_URL=... ENCRYPTION_KEY=<la de la app> \
 *     npx ts-node scripts/migrar-cifrado-empleados.ts --simular --base=<nombre>   (no escribe: dice cuantos cambiaria)
 *   DATABASE_URL=... ENCRYPTION_KEY=<la de la app> \
 *     npx ts-node scripts/migrar-cifrado-empleados.ts --base=<nombre>             (cifra)
 *
 * D25: si la base no es local, --base=<nombre de la base> es obligatorio y tiene
 * que ser igual al nombre que el script escribe en su primera linea; sin el, o
 * mal escrito, sale con 2 sin abrir la base. En una base local no hace falta.
 *
 * Idempotente: una segunda pasada no cambia nada. No imprime valores. Cada 500
 * filas escribe por donde va («… N de M») y al final un resumen, en total y por
 * empresa. Lo primero
 * que escribe es el nombre y el host de la base (sin usuario ni contraseña):
 * compruebalo con --simular antes de la pasada real. La
 * ENCRYPTION_KEY tiene que ser la MISMA que usa la app: con otra, la app no
 * podria leer lo cifrado. Si ya hay datos cifrados de trabajadores y la clave no
 * abre ninguno, el script se niega a empezar (salida 2) sin tocar nada; si aun
 * no hay ninguno, prueba la clave contra la clave de FacturaScripts de la
 * empresa y el certificado, y si en la base no hay ningun dato cifrado la pasada
 * real se niega (salida 2) y --simular lo avisa (D25). La pasada real deja en la
 * auditoria una fila por empresa con fichas cambiadas, solo con recuentos (D43).
 * La logica esta en
 * src/services/nominas/migrarCifradoEmpleados.ts.
 */
import { PrismaClient } from '@prisma/client';
import { main } from '../src/services/nominas/migrarCifradoEmpleados';

main(process.argv.slice(2), process.env, () => new PrismaClient())
  .then((codigo) => process.exit(codigo))
  .catch((e) => {
    // Sin el detalle: podria llevar la URL de la base.
    process.stdout.write(`ERROR inesperado: ${e instanceof Error ? e.name : 'error'}\n`);
    process.exit(1);
  });
