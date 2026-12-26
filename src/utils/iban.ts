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
