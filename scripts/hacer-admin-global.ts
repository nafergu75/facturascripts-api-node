/**
 * Da o quita el modo administrador global (D30). Lo lanza
 * scripts/hacer-admin-global.sh, que lee la DATABASE_URL del fichero local de
 * produccion y se la pasa en el entorno. Al nombrar pone una contrasena
 * provisional nueva, cierra las sesiones y lo deja en la auditoria; la
 * contrasena se ensena UNA sola vez.
 *
 * La logica esta en src/services/adminGlobalScript.service.ts.
 */
import { mainAdminGlobal } from '../src/services/adminGlobalScript.service';

mainAdminGlobal(process.argv.slice(2))
  .then((codigo) => process.exit(codigo))
  .catch((e) => {
    // Sin el detalle: podria llevar la URL de la base. mainAdminGlobal ya tapa sus errores.
    process.stdout.write(`ERROR inesperado: ${e instanceof Error ? e.name : 'error'}\n`);
    process.exit(1);
  });
