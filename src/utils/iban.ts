/**
 * Mascara de IBAN para los listados y para quien no necesita la cuenta entera
 * (bloque 7, A2). Una sola forma en toda la API: el pais y las cuatro ultimas
 * cifras («ES** **** **** 1332»). Nunca salen mas de cuatro cifras del original.
 *
 * Solo para lo que se DEVUELVE: los ficheros de la AEAT, las remesas y el PDF de
 * la factura leen el IBAN de la base de datos, nunca de una respuesta tapada.
 */
export function enmascararIban(iban: string | null | undefined): string {
  const limpio = String(iban ?? '').replace(/[\s-]+/g, '').toUpperCase();
  if (!limpio) return '';
  if (limpio.length <= 4) return '****';
  const ultimas = limpio.slice(-4);
  // Lo ya tapado (ES**…) se queda igual.
  return /^[A-Z]{2}/.test(limpio) ? `${limpio.slice(0, 2)}** **** **** ${ultimas}` : `**** ${ultimas}`;
}

/** Un IBAN escrito dentro de una frase (historial de cambios): pais, dos cifras de control y de 10 a 30 caracteres. */
const IBAN_EN_TEXTO = /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?\b/g;

/** Tapa los IBAN que haya dentro de un texto; null y undefined se devuelven tal cual. */
export function enmascararIbanEnTexto<T extends string | null | undefined>(texto: T): T {
  if (!texto) return texto;
  return texto.replace(IBAN_EN_TEXTO, (m) => enmascararIban(m)) as T;
}

/**
 * B9-5-10-R1: un IBAN dentro del nombre de un fichero («ES91…1332_movimientos.xls»). Ahi no
 * vale IBAN_EN_TEXTO: el guion bajo y las letras pegadas no hacen frontera de palabra, y el
 * nombre puede venir en minusculas. Dos formas: en grupos de cuatro separados por espacio o
 * guion, o todo seguido (pais, dos cifras de control y de 10 a 30 caracteres).
 */
const IBAN_EN_NOMBRE =
  /[A-Za-z]{2}\d{2}(?:[\s-][A-Za-z0-9]{4}(?![A-Za-z0-9])){2,7}(?:[\s-][A-Za-z0-9]{1,4}(?![A-Za-z0-9]))?|[A-Za-z]{2}\d{2}[\s-]?[A-Za-z0-9]{10,30}/g;

/** Tapa los IBAN que haya en el nombre de un fichero antes de guardarlo (rastro de auditoria). */
export function enmascararIbanEnNombre(nombre: string | null | undefined): string {
  return String(nombre ?? '').replace(IBAN_EN_NOMBRE, (m) => enmascararIban(m));
}

/** D20: un IBAN ya tapado (lleva asteriscos): es lo que enseñan las pantallas, nunca lo que se guarda. */
export function esIbanTapado(valor: unknown): boolean {
  return typeof valor === 'string' && valor.includes('*');
}

/** IBAN sin blancos ni guiones y en mayúsculas; '' si no hay nada que tapar (vacío, corto o ya tapado). */
function ibanCompacto(valor: unknown): string {
  const limpio = String(valor ?? '').replace(/[\s-]+/g, '').toUpperCase();
  return limpio.length >= 15 && !limpio.includes('*') ? limpio : '';
}

/**
 * D20: copia de `valor` (objeto, lista o texto de una respuesta de pantalla) con los IBAN
 * dados tapados allí donde aparezcan. Un texto que es el IBAN queda con la máscara de
 * siempre («ES** **** **** 1332»); dentro de un texto más largo (la línea de ancho fijo de
 * un fichero) se tapa sin cambiar la longitud («ES******************1332»). No toca el
 * original: de él siguen saliendo el fichero oficial y lo que se guarda.
 */
export function taparIbanes<T>(valor: T, ibanes: ReadonlyArray<unknown>): T {
  const lista = [...new Set(ibanes.map(ibanCompacto).filter(Boolean))];
  if (!lista.length) return valor;
  const enGrupos = (iban: string) => iban.replace(/(.{4})(?=.)/g, '$1 ');
  const texto = (s: string): string => {
    // Solo el IBAN, sin relleno: la mascara de siempre. Con relleno (campo de ancho fijo), se conserva la longitud.
    if (s === s.trim() && lista.includes(ibanCompacto(s))) return enmascararIban(s);
    let out = s;
    for (const iban of lista) {
      out = out.split(enGrupos(iban)).join(enmascararIban(iban));
      out = out.split(iban).join(`${iban.slice(0, 2)}${'*'.repeat(iban.length - 6)}${iban.slice(-4)}`);
    }
    return out;
  };
  const recorrer = (v: unknown): unknown => {
    if (typeof v === 'string') return texto(v);
    if (Array.isArray(v)) return v.map(recorrer);
    if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, recorrer(x)]));
    }
    return v;
  };
  return recorrer(valor) as T;
}

/** D20: las casillas guardadas de un modelo, para la pantalla: el IBAN de la empresa (config_iban), tapado. */
export function casillasParaPantalla<T extends Record<string, unknown>>(casillas: T): T {
  return taparIbanes(casillas, [casillas.config_iban]);
}
