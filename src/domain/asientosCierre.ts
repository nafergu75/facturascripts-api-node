/**
 * Como se reconocen los asientos del cierre de un ejercicio. Un unico criterio
 * para todo (estado del ejercicio, bloqueo de meses, cierre y su deshacer,
 * puesta en marcha, informes y el arreglo SQL de reapertura), el mismo que
 * tipoAsiento() en contabilidadDatos.service:
 *
 *  - Por el origen: REGULARIZACION y CIERRE (Cierre y traspaso de saldos) y
 *    CIERRE_AUTOMATICO (el antiguo POST /accounting/closures/generar-asiento).
 *  - Por el concepto, en los anteriores al 06-10-2026: el cierre los grababa
 *    con origen AJUSTE_MANUAL y conceptos «Regularizacion ejercicio X»,
 *    «Cierre ejercicio X» y «Apertura ejercicio X+1».
 *
 * El filtro por concepto no da por hecho como compara la base. Con un cotejo
 * que no distingue mayusculas ni tildes (utf8mb4_unicode_ci, el de MariaDB en
 * local) «Regularización» y «regularizacion» coinciden solas; con uno binario
 * (utf8mb4_bin, el que TiDB pone por defecto) solo coincide el texto exacto.
 * Por eso cada concepto va en sus variantes: tal cual, en minusculas y en
 * MAYUSCULAS, con y sin tilde. Con el primero sobran y no cambian nada; con el
 * segundo cubren esas formas, no las mezclas raras («CIERRE Ejercicio»): un
 * asiento antiguo asi habria que arreglarlo corrigiendo su origen.
 *
 * El diario de un año que llevo la gestoria (Traer la contabilidad de 2026) se
 * guarda con origen HISTORICO*: su regularizacion y su cierre cuentan por el
 * origen (asi ese año sale cerrado) y su concepto no confunde a los filtros
 * por concepto, que solo miran los asientos que no son historicos.
 */
import type { Prisma } from '@prisma/client';

export const ORIGENES_CIERRE = ['REGULARIZACION', 'CIERRE', 'CIERRE_AUTOMATICO', 'HISTORICO_REGULARIZACION', 'HISTORICO_CIERRE'] as const;
/** Origenes de la apertura de un ejercicio: la del cierre o la importada, y su ajuste con el cierre definitivo. */
export const ORIGENES_APERTURA = ['APERTURA', 'APERTURA_AJUSTE'] as const;
/** Los asientos del diario historico (origen HISTORICO...) no se reconocen por su concepto. */
const NO_HISTORICO: Prisma.JournalEntryWhereInput = { NOT: { origen: { startsWith: 'HISTORICO' } } };
export const CONCEPTOS_CIERRE = ['Regularizacion ejercicio', 'Regularización ejercicio', 'Cierre ejercicio', 'Cierre contable'] as const;
export const CONCEPTO_APERTURA = 'Apertura ejercicio';

const sinTilde = (s: string): string => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
/** Un concepto tal cual, en minusculas y en mayusculas, con y sin tilde (sin repetidos). */
const variantes = (conceptos: readonly string[]): string[] => [
  ...new Set(conceptos.flatMap((c) => [c, sinTilde(c)]).flatMap((x) => [x, x.toLowerCase(), x.toUpperCase()])),
];
const porConcepto = (conceptos: readonly string[]): Prisma.JournalEntryWhereInput[] =>
  variantes(conceptos).map((c) => ({ descripcion: { startsWith: c }, ...NO_HISTORICO }));

/** Filtro (sobre JournalEntry) de los asientos de regularizacion o cierre. */
export const FILTRO_ASIENTOS_CIERRE: Prisma.JournalEntryWhereInput = {
  OR: [{ origen: { in: [...ORIGENES_CIERRE] } }, ...porConcepto(CONCEPTOS_CIERRE)],
};

/** Filtro (sobre JournalEntry) de los asientos de apertura. */
export const FILTRO_ASIENTOS_APERTURA: Prisma.JournalEntryWhereInput = {
  OR: [{ origen: { in: [...ORIGENES_APERTURA] } }, ...porConcepto([CONCEPTO_APERTURA])],
};


/** Estado de un asiento de 2026 hecho en la app y retirado al traer la contabilidad de la gestoria. */
export const ESTADO_SUSTITUIDO = 'Retirado (2026 lo lleva la gestoría)';
export const TEXTO_SUSTITUIDO =
  'Este asiento de 2026 está retirado: al traer la contabilidad de la gestoría, 2026 es de solo lectura y no cuenta. No se puede aprobar ni cambiar.';
