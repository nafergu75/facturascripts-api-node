/**
 * Avisos por asientos fiscales que faltan (MC-01): Impuesto sobre Sociedades sin apuntar e IVA
 * sin liquidar. No bloquean: el usuario puede llevarlos fuera de la app o con asientos manuales.
 *
 * Los usan la vista del cierre y, desde B8-CIE-18, la generación de las cuentas anuales (antes
 * solo salían con el ejercicio abierto y unas cuentas «listas» no decían nada). Módulo propio
 * para que cierreEjercicio.service y annualAccountsService no se importen entre sí por esto.
 *
 * `saldos` son los de saldosDelEjercicio sobre los asientos contabilizados hasta el fin del
 * ejercicio: descarta la regularización y el cierre, así que son los de ANTES del asiento de
 * cierre (con él la 472 y la 477 quedan a cero y el aviso no saldría nunca). Se reciben ya
 * calculados (B8-CIE-18-R2): quien llama ya ha leído el diario y no se lee otra vez para esto.
 */
import type { SaldosEjercicio } from '../contabilidadDatos.service';
import { opcionesCalendarioEmpresa } from '../impuestosModulo.service';
import { aCentimos } from '../../utils/money';
import { periodos303SinLiquidar } from './liquidacionIva';
import { hayAsientoImpuestoSociedades } from './impuestoSociedades';

export async function avisosLiquidaciones(
  companyId: string,
  ejercicio: number,
  saldos: Pick<SaldosEjercicio, 'balance' | 'pyg'>,
  resultado: number,
  /** 'cuentas': al generar las cuentas anuales (otro texto para el impuesto y sin el aviso de la 129, que es del cierre). */
  para: 'cierre' | 'cuentas' = 'cierre',
): Promise<string[]> {
  const avisos: string[] = [];
  const { autonomo } = await opcionesCalendarioEmpresa(companyId);
  const { balance, pyg } = saldos;
  const conSaldo = (p: string) => [...balance].some(([c, v]) => c.startsWith(p) && aCentimos(v) !== 0);
  // B8-CIE-18-R1: en las cuentas el texto afirma que el resultado va antes de impuestos. Con
  // movimiento en la 630 (asiento manual o diario importado) eso es falso: no se avisa.
  const impuestoEnLa630 = para === 'cuentas' && [...pyg].some(([c, v]) => c.startsWith('630') && aCentimos(v) !== 0);
  if (!autonomo && aCentimos(resultado) > 0 && !impuestoEnLa630 && !(await hayAsientoImpuestoSociedades(companyId, ejercicio))) {
    avisos.push(
      para === 'cuentas'
        ? `No está apuntado el Impuesto sobre Sociedades de ${ejercicio}: estas cuentas llevan el resultado antes de impuestos. Se apunta en Fiscalidad > Modelo 200 (con el ejercicio cerrado, deshaciendo antes el cierre).`
        : `No está apuntado el Impuesto sobre Sociedades de ${ejercicio}: el resultado se cerraría antes de impuestos. Apúntalo en Fiscalidad > Modelo 200.`,
    );
  }
  const sinLiquidar = await periodos303SinLiquidar(companyId, ejercicio);
  if (sinLiquidar.length) avisos.push(`IVA sin liquidar: ${sinLiquidar.join(', ')}. Apunta la liquidación desde la pantalla del modelo 303.`);
  else if (conSaldo('472') || conSaldo('477')) avisos.push('La 472 o la 477 tienen saldo: hay IVA sin liquidar. Apunta la liquidación desde la pantalla del modelo 303.');
  if (para === 'cierre' && !autonomo && conSaldo('129')) {
    avisos.push(`La 129 tiene el resultado de ${ejercicio - 1} sin aplicar: se mezclaría con el resultado de ${ejercicio}. Aplícalo antes en Cierre y traspaso de saldos.`);
  }
  return avisos;
}
