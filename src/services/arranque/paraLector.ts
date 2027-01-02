/**
 * D22: lo que enseña «Traer la contabilidad de 2026» a quien tiene Contabilidad y NO Nóminas. El
 * sumas y saldos de la gestoría trae una 465 por trabajador, casi siempre con su nombre: van en
 * una sola fila. El análisis y lo guardado no cambian; se aplica al responder (el controlador).
 */
import { cuentaAgregada, fundirFilas, nombreOficial, type LectorContable } from '../nominas/lecturaAgrupada';
import type { VistaCarga } from './analisis.service';
import type { PuntoComprobacion } from './comprobaciones';
import type { HojaAnalizada } from './datos';
import type { ColumnaHoja } from './extractores';

/** Es la subcuenta de un trabajador (la 465 y la 460 generales, de tres cifras, no lo son). */
const esDeTrabajador = (cuenta: string): boolean => cuentaAgregada(cuenta) !== cuenta;

/**
 * El detalle de un punto son textos que empiezan por la subcuenta («4650001 Nombre (-1.500,00 €)...»)
 * o, en la cartera, que acaban en ella («Fila 4: NOM-12 · Nombre · 4650001»): los de los trabajadores
 * se cambian por una sola línea por cuenta, sin nombre ni importe. El de los asientos descuadrados
 * empieza por el número del asiento («46512 del 31/01/2026...»), que no es una cuenta: se queda igual.
 */
function sinTrabajadores(clave: string, detalle: string[]): string[] {
  if (clave === 'diario:descuadre') return detalle;
  const puestas = new Set<string>();
  return detalle.flatMap((texto) => {
    const cuenta = /^\d+|(?<=^Fila \d+: .* · )\d+$/.exec(texto)?.[0] ?? '';
    const grupo = cuentaAgregada(cuenta);
    if (grupo === cuenta) return [texto];
    if (puestas.has(grupo)) return [];
    puestas.add(grupo);
    return [`${grupo} ${nombreOficial(grupo)}: el detalle por trabajador está en Nóminas.`];
  });
}

/** Solo la forma del dato: «1.873,45» es «0.000,00» y un nombre, «xxxxxx xxx». */
const soloForma = (celda: string): string => celda.replace(/\p{L}/gu, 'x').replace(/\d/g, '0');

/** Los errores de lectura citan la celda mal escrita («fila 7: importe ambiguo: «1200.40»...»): solo su forma. */
const sinLaCelda = (mensaje: string): string => mensaje.replace(/(fila \d+: (?:el importe |importe ambiguo: )?)«([^»]*)»/g, (_t, antes: string, celda: string) => `${antes}«${soloForma(celda)}»`);

/**
 * Las primeras filas de un fichero pueden ser de una nómina, y los ejemplos se guardan sin su fila:
 * no se sabe cuáles son de un trabajador. Se enseña la forma de todos y los títulos tal cual, que
 * bastan para elegir a mano el tipo de hoja y sus columnas.
 */
function hojaSinDatos(h: HojaAnalizada): HojaAnalizada {
  const taparColumnas = (columnas: ColumnaHoja[]): ColumnaHoja[] => {
    // Sin fila de títulos, el lector toma la primera fila de datos: con una cifra suelta, no son títulos.
    const sonDatos = columnas.some((c) => /^-?[\d.,/ ]*\d[\d.,/ ]*$/.test(c.titulo));
    return columnas.map((c) => ({
      ...c,
      titulo: sonDatos && c.titulo !== `Columna ${c.letra}` ? soloForma(c.titulo) : c.titulo,
      ejemplo: soloForma(c.ejemplo),
      ...(c.ejemplos ? { ejemplos: c.ejemplos.map(soloForma) } : {}),
    }));
  };
  const columnasError = h.error?.columnas && taparColumnas(h.error.columnas);
  // De la muestra solo se lee la fila de títulos (sus celdas vienen recortadas).
  const esTitulos = (fila: string[]) => fila.every((celda, i) => !celda || !!columnasError?.[i]?.titulo.startsWith(celda));
  return {
    ...h,
    ...(h.columnas ? { columnas: taparColumnas(h.columnas) } : {}),
    error: h.error && {
      ...h.error,
      mensaje: sinLaCelda(h.error.mensaje),
      ...(columnasError ? { columnas: columnasError } : {}),
      ...(h.error.muestra ? { muestra: h.error.muestra.map((f) => (esTitulos(f) ? f : f.map(soloForma))) } : {}),
    },
  };
}

/** Las cuentas nuevas, en una fila; los cambios de nombre de las subcuentas de los trabajadores no salen. */
function planSinTrabajadores(plan: VistaCarga['plan']): VistaCarga['plan'] {
  return {
    ...plan,
    nuevasMuestra: fundirFilas(plan.nuevasMuestra, { cuenta: 'codigo', nombre: 'nombre', importes: [] }),
    fueraDelPlan: [...new Set(plan.fueraDelPlan.map(cuentaAgregada))],
    nombresCambian: plan.nombresCambian.filter((c) => !esDeTrabajador(c.codigo)),
    nombresSeQuedan: plan.nombresSeQuedan.filter((c) => !esDeTrabajador(c.codigo)),
  };
}

/** Las comprobaciones de la carga para ese lector, sin el saldo de cada trabajador. El mensaje copia los textos de los puntos. */
export function comprobacionesParaLector<C extends { puntos: PuntoComprobacion[]; mensaje?: string } | null>(c: C, lector: LectorContable): C {
  if (!c || lector.verNominas) return c;
  const puntos = c.puntos.map((p) => ({ ...p, texto: sinLaCelda(p.texto), ...(p.detalle ? { detalle: sinTrabajadores(p.clave, p.detalle) } : {}) }));
  return { ...c, ...(c.mensaje ? { mensaje: sinLaCelda(c.mensaje) } : {}), puntos };
}

type Repeticion = NonNullable<VistaCarga['repeticion']>;
type Diferencias = Repeticion['diferencias'];

const fundirDiferencias = (filas: Diferencias): Diferencias =>
  fundirFilas(filas, { cuenta: 'subcuenta', nombre: 'nombre', importes: ['anterior', 'nuevo', 'diferencia', 'movimientos2027'] });

/**
 * Las 465 y 460 de TODAS las diferencias, ya fundidas, y cuántas eran. Se guardan con el resumen
 * porque este solo lleva las 500 primeras: fundir esas daría una suma a medias. Si hay subcuentas
 * de trabajadores, la general de tres cifras va en su misma fila y cuenta con ellas.
 */
export function trabajadoresDe(comparacion: Diferencias): NonNullable<Repeticion['trabajadores']> {
  const grupos = new Set(comparacion.filter((d) => esDeTrabajador(d.subcuenta)).map((d) => cuentaAgregada(d.subcuenta)));
  const suyas = comparacion.filter((d) => grupos.has(cuentaAgregada(d.subcuenta)));
  return { filas: fundirDiferencias(suyas), cuantas: suyas.length };
}

function repeticionParaLector({ trabajadores, ...r }: Repeticion, lector: LectorContable): Repeticion {
  if (lector.verNominas) return r;
  // Un borrador guardado antes de tener ese dato: se funde lo que cabía en las 500.
  const suyas = trabajadores ?? trabajadoresDe(r.diferencias);
  const fundidas = new Set(suyas.filas.map((f) => f.subcuenta));
  const diferencias = fundirDiferencias([...r.diferencias.filter((d) => !fundidas.has(cuentaAgregada(d.subcuenta))), ...suyas.filas]).sort((a, b) => a.subcuenta.localeCompare(b.subcuenta));
  return { ...r, diferencias, totalDiferencias: r.totalDiferencias - suyas.cuantas + suyas.filas.length };
}

/** El resumen de la carga para ese lector: sin nombres ni importes de los trabajadores (sus 465 y 460, en una fila). */
export function vistaParaLector<V extends VistaCarga | null>(vista0: V, lector: LectorContable): V {
  if (!vista0) return vista0;
  const vista = { ...vista0, repeticion: vista0.repeticion && repeticionParaLector(vista0.repeticion, lector) };
  if (lector.verNominas) return vista;
  return { ...vista, hojas: vista.hojas.map(hojaSinDatos), plan: planSinTrabajadores(vista.plan), comprobaciones: comprobacionesParaLector(vista.comprobaciones, lector) };
}
