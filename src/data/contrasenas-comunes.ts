/**
 * Contrasenas faciles de adivinar (AUT-11). La usa validarContrasena
 * (admin.service) en altas, restablecimientos y cambios de contrasena; no
 * afecta a las que ya estan guardadas.
 *
 * No es una lista de filtraciones (eso seria un fichero de 10.000 o mas
 * entradas que hay que traer de fuera): son las bases mas tipicas, en
 * castellano y en ingles, y la regla de abajo las amplia con lo que la gente
 * les pega delante o detras (numeros, anos, simbolos). Ir en un modulo .ts y
 * no en un .txt hace que viaje siempre con el codigo compilado (Vercel).
 *
 * Todo en minusculas, sin tildes y solo letras y cifras.
 */
const BASES = [
  // Genericas
  'password', 'passw0rd', 'p4ssw0rd', 'contrasena', 'contrasenya', 'micontrasena', 'nuevacontrasena',
  'clave', 'miclave', 'clavesecreta', 'secreto', 'secret', 'changeme', 'cambiame', 'cambiar',
  'temporal', 'provisional', 'letmein', 'welcome', 'bienvenido', 'bienvenida', 'hola', 'holamundo',
  'helloworld', 'acceso', 'login', 'entrar', 'admin', 'administrador', 'administradora',
  'administracion', 'administrator', 'usuario', 'usuaria', 'user', 'root', 'superusuario',
  'invitado', 'guest', 'prueba', 'pruebas', 'test', 'testing', 'demo', 'default',
  // Teclado y secuencias
  'qwerty', 'qwertyuiop', 'qwertyuiopasdfghjkl', 'asdf', 'asdfgh', 'asdfghjkl', 'zxcvbnm',
  'qazwsx', 'qazwsxedc', '1qaz2wsx', 'abc', 'abcd', 'abcdef', 'abcdefg', 'abcdefgh',
  'abcdefghijkl', 'aaa', 'xxx',
  // Afecto, nombres y aficiones tipicas
  'iloveyou', 'teamo', 'tequiero', 'amor', 'miamor', 'princesa', 'principe', 'superman',
  'batman', 'spiderman', 'pokemon', 'starwars', 'dragon', 'monkey', 'master', 'shadow',
  'sunshine', 'trustno1', 'football', 'futbol', 'baseball', 'soccer', 'barcelona', 'barca',
  'realmadrid', 'madrid', 'atletico', 'valencia', 'sevilla', 'betis', 'bilbao', 'athletic',
  'espana', 'spain', 'mexico', 'argentina',
  // Del oficio (app de contabilidad)
  'empresa', 'miempresa', 'contabilidad', 'contable', 'conta', 'factura', 'facturas',
  'facturacion', 'gestoria', 'asesoria', 'nomina', 'nominas', 'oficina', 'trabajo',
  'hacienda', 'aeat', 'verifactu', 'pyme', 'autonomo', 'sociedad',
  // Meses y estaciones
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre',
  'setiembre', 'octubre', 'noviembre', 'diciembre', 'primavera', 'verano', 'otono', 'invierno',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september',
  'october', 'november', 'december', 'spring', 'summer', 'autumn', 'winter',
];

export const CONTRASENAS_COMUNES: ReadonlySet<string> = new Set(BASES);

/** Sin tildes, en minusculas y solo letras y cifras: «Contraseña-2026!» -> «contrasena2026». */
export function nucleoContrasena(valor: string): string {
  return valor
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

const SECUENCIAS = ['01234567890123456789', '98765432109876543210', 'abcdefghijklmnopqrstuvwxyz', 'zyxwvutsrqponmlkjihgfedcba', 'qwertyuiopasdfghjklzxcvbnm'];

/**
 * ¿Es facil de adivinar? Lo es si, quitando simbolos, tildes y los numeros de
 * delante y de detras, queda una base de la lista o nada (solo cifras); si es
 * un trozo de una secuencia (123456..., abcdef..., qwerty...) o un bloque
 * corto repetido (abcabcabcabc, 121212121212).
 */
export function esContrasenaComun(valor: string): boolean {
  const nucleo = nucleoContrasena(valor);
  const base = nucleo.replace(/^\d+|\d+$/g, '');
  if (base === '' || CONTRASENAS_COMUNES.has(base)) return true;
  if (nucleo.length >= 4 && SECUENCIAS.some((s) => s.includes(nucleo))) return true;
  return /^(.{1,4})\1+$/.test(nucleo);
}
