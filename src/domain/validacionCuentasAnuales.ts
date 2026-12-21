// Comprobaciones antes de dar unas cuentas anuales por «Lista para presentar» (ARI-05).
//
// Funcion pura. Los BLOQUEOS dejan la version en borrador (DRAFT), que no se puede
// anotar como presentada (la maquina de estados no permite DRAFT -> FILED). Los
// AVISOS solo informan. El XBRL no se genera si D2 lo iba a rechazar: balance
// descuadrado (N o N-1) o NIF no valido.
import type { ModeloCuentas } from './registroMercantil.model';
import { validarNifEspanol } from '../utils/nif';
import { formato } from '../services/memoria.service';

/**
 * Limites para usar los modelos reducidos: activo, cifra de negocios y plantilla
 * media (hay que no superar dos de los tres durante dos ejercicios seguidos).
 * - Balance y ECPN abreviados: art. 257.1 de la Ley de Sociedades de Capital
 *   (texto consolidado del BOE de 02-04-2025, segun la auditoria).
 * - PGC de PYMES: RD 1515/2007, art. 2 (tras el RD 602/2016, los mismos importes,
 *   segun la revision).
 * DECISION PENDIENTE: verificar las dos citas y si los umbrales han subido al
 * transponer la Directiva Delegada (UE) 2023/2775. Por eso estan solo aqui.
 * La PyG abreviada (art. 258 LSC) tiene limites mas altos; en la app el modelo
 * ABREVIADO es balance y PyG juntos, asi que se usan estos, los mas estrictos.
 */
export const LIMITES_ART_257 = { activo: 4_000_000, cifraNegocios: 8_000_000, plantillaMedia: 50 } as const;

/** Estado del ejercicio como lo ve la app (fiscalYears.service estadoEfectivoEjercicio). */
export type EstadoEjercicioCuentas = 'ABIERTO' | 'CERRADO' | 'CERRADO_SIN_ASIENTOS';

export interface DatosValidacionCuentas {
  modelo: ModeloCuentas;
  ejercicio: number;
  estadoEjercicio: EstadoEjercicioCuentas;
  /** estados.balance.descuadre (ya redondeado a centimos). */
  descuadre: number;
  /** estados.anterior.balance.descuadre. */
  descuadreAnterior: number;
  nif: string;
  pendientesMemoria: string[];
  totalActivo: number;
  cifraNegocios: number;
  plantillaMedia: number | null;
}

export interface ResultadoValidacionCuentas {
  /** Si hay alguno, la version se queda en DRAFT. */
  bloqueos: string[];
  /**
   * Los bloqueos que el administrador NO puede saltarse al marcarla como lista
   * (todos menos la memoria incompleta: ejercicio abierto, descuadre, NIF).
   */
  bloqueosNoForzables: string[];
  /** Informan, no bloquean. */
  avisos: string[];
  /** false si descuadra (N o N-1) o el NIF no es valido. */
  xbrlPermitido: boolean;
  motivoSinXbrl: string | null;
}

const fmtEuros = (v: number) => `${formato(v)} €`;

export function validarCuentasAnuales(d: DatosValidacionCuentas): ResultadoValidacionCuentas {
  const bloqueos: string[] = [];
  const avisos: string[] = [];
  const sinXbrl: string[] = [];

  // B1. Un ejercicio abierto puede cambiar todavia.
  if (d.estadoEjercicio === 'ABIERTO') {
    bloqueos.push(`El ejercicio ${d.ejercicio} está abierto: cierra el ejercicio y genera una versión nueva para presentarla.`);
  } else if (d.estadoEjercicio === 'CERRADO_SIN_ASIENTOS') {
    avisos.push('El ejercicio está marcado como cerrado sin asientos de cierre: se puede reabrir y sus cifras cambiar.');
  }
  // B2. Balance del ejercicio.
  if (d.descuadre !== 0) {
    const t = `El balance de ${d.ejercicio} no cuadra (diferencia ${fmtEuros(d.descuadre)}). Revisa los asientos: D2 lo rechazaría.`;
    bloqueos.push(t);
    sinXbrl.push(t);
  }
  // B3. Balance comparativo (N-1).
  if (d.descuadreAnterior !== 0) {
    const t = `El balance comparativo de ${d.ejercicio - 1} no cuadra (diferencia ${fmtEuros(d.descuadreAnterior)}).`;
    bloqueos.push(t);
    sinXbrl.push(t);
  }
  // B4. NIF de la sociedad.
  if (!validarNifEspanol(d.nif).valido) {
    const t = 'Falta el NIF de la sociedad o no es válido: complétalo en los datos de la memoria.';
    bloqueos.push(t);
    sinXbrl.push(t);
  }
  // Hasta aqui, ninguno se puede forzar.
  const bloqueosNoForzables = [...bloqueos];
  // B5. Memoria incompleta: el administrador puede marcarla como lista bajo su
  // responsabilidad (la app no sabe si la memoria esta completa de verdad).
  if (d.pendientesMemoria.length > 0) {
    bloqueos.push(`La memoria tiene ${d.pendientesMemoria.length} dato(s) pendiente(s): ${d.pendientesMemoria.join('; ')}.`);
  }

  // A1. Limites de los modelos reducidos (solo aviso: la app no sabe con seguridad
  // si tambien se superaron en N-1).
  if (d.modelo === 'PYME' || d.modelo === 'ABREVIADO') {
    const superados =
      Number(d.totalActivo > LIMITES_ART_257.activo) +
      Number(d.cifraNegocios > LIMITES_ART_257.cifraNegocios) +
      Number(d.plantillaMedia != null && d.plantillaMedia > LIMITES_ART_257.plantillaMedia);
    const nombre = d.modelo === 'PYME' ? 'PYMES' : 'abreviado';
    const limites = 'activo 4 M€, cifra de negocios 8 M€, 50 trabajadores';
    if (superados >= 2) {
      const de = d.modelo === 'PYME' ? `los tres límites del modelo PYMES (${limites})` : `los tres límites del artículo 257.1 de la Ley de Sociedades de Capital (${limites})`;
      avisos.push(
        `Las cifras de ${d.ejercicio} superan dos de ${de}. Si también los superaron en ${d.ejercicio - 1}, no se puede usar el modelo ${nombre}: usa el normal.`,
      );
    } else if (superados === 1 && d.plantillaMedia == null) {
      // Con uno superado, la plantilla decide; con dos, ya se avisa arriba.
      avisos.push(`Falta la plantilla media: no se puede comprobar si la sociedad puede usar el modelo ${nombre}.`);
    }
  }

  return { bloqueos, bloqueosNoForzables, avisos, xbrlPermitido: sinXbrl.length === 0, motivoSinXbrl: sinXbrl[0] ?? null };
}
