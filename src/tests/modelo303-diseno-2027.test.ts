/**
 * Test "dorado" del modelo 303 contra el diseño de registro OFICIAL de la AEAT
 * para el ejercicio 2027 y siguientes (versión 1.00, DR303e27.xlsx, transcrito
 * en src/domain/aeat/dr303-2027.json con scripts/aeat/dr303-a-json.js) y de la
 * elección del diseño por el ejercicio del periodo (FIS-01).
 *
 * El validador es independiente del generador (el mismo que el del test de
 * 2026, leyendo la tabla de 2027), con un cambio: un reservado A o An va en
 * blanco y un reservado Num va todo a ceros (Nota 1.3 del diseño). En 2027 la
 * página 3 mete un reservado numérico de 17 en la 357 y desplaza [70], [109],
 * [112], [71], «sin actividad» y la rectificativa.
 */
import diseno from '../domain/aeat/dr303-2027.json';
import { agregar303 } from '../services/impuestosCalculo.service';
import { casillasPantalla303, ContextoEmpresa303, ficheroBorrador303, montarBorrador303 } from '../services/modelo303.service';
import type { FacturaFiscal, PeriodoFiscal } from '../domain/impuestos.model';

interface Campo {
  n: number;
  pos: number | null;
  lon: number | null;
  tipo: string;
  descripcion: string;
  contenido: string;
  casilla?: string;
  constante?: string;
  reservado?: boolean;
}
type Pagina = { longitud: number | null; campos: Campo[] };
const DISENO = diseno as unknown as { version: string; paginas: Record<string, Pagina> };
const PAGINAS = DISENO.paginas;

// ---------------------------------------------------------------------------
// Validador independiente del diseño
// ---------------------------------------------------------------------------

/** Valores admitidos de los campos de 1 posición que remiten a una nota (página 1). */
const NOTAS_PAGINA_1: Record<number, string[]> = {
  6: ['C', 'D', 'G', 'I', 'N', 'V', 'U', 'X'], // Nota 1: tipo de declaración
  17: ['1', '2', ' '], // Nota 6: blanco fuera del último periodo
  18: ['1', '2', ' '],
  23: ['0', '1', '2'], // Nota 4
  24: ['0', '1', '2'], // Nota 3
  25: ['0', '1', '2'], // Nota 8: "0" en los trimestres
};

function admitidos(pagina: string, c: Campo): string[] | null {
  if (pagina === '01' && NOTAS_PAGINA_1[c.n]) return NOTAS_PAGINA_1[c.n];
  if (c.lon !== 1) return null;
  if (/X o blanco/.test(c.contenido)) return ['X', ' '];
  const literales = [...c.contenido.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  if (!literales.length) return null;
  return /blanco/i.test(c.contenido) ? [...literales, ' '] : literales;
}

function erroresPagina(pagina: string, texto: string): string[] {
  const p = PAGINAS[pagina];
  const errores: string[] = [];
  if (texto.length !== p.longitud) errores.push(`longitud ${texto.length} y el diseño pide ${p.longitud}`);
  for (const c of p.campos) {
    if (c.pos === null || c.lon === null) continue;
    const s = texto.substr(c.pos - 1, c.lon);
    const id = `pág. ${pagina} campo ${c.n}${c.casilla ? ` [${c.casilla}]` : ''} @${c.pos}: "${s}"`;
    if (c.constante !== undefined) {
      if (s !== c.constante) errores.push(`${id} debería ser la constante "${c.constante}"`);
      continue;
    }
    if (c.reservado) {
      if (c.tipo === 'Num' || c.tipo === 'N') {
        if (s !== '0'.repeat(c.lon)) errores.push(`${id} es reservado numérico y va a ceros`);
      } else if (s.trim()) errores.push(`${id} es reservado y va en blanco`);
      continue;
    }
    const ok = admitidos(pagina, c);
    if (ok && !ok.includes(s)) {
      errores.push(`${id} no es ninguno de ${ok.map((v) => `"${v}"`).join(', ')}`);
      continue;
    }
    const alineadoIzq = !s.trim() || !s.startsWith(' ');
    switch (c.tipo) {
      case 'A':
        if (!/^[A-ZÑÇ ]*$/.test(s) || !alineadoIzq) errores.push(`${id} no es A (letras, a la izquierda)`);
        break;
      case 'An':
        if (!/^[A-Z0-9ÑÇ ]*$/.test(s) || !alineadoIzq) errores.push(`${id} no es An (letras, números y blancos, a la izquierda)`);
        break;
      case 'Num':
        if (!/^\d+$/.test(s) && !(ok?.includes(' ') && s === ' ')) errores.push(`${id} no es Num (solo dígitos)`);
        break;
      case 'N':
        if (!/^(\d+|N\d+)$/.test(s)) errores.push(`${id} no es N (dígitos, con N delante si es negativo)`);
        break;
      default:
        errores.push(`${id}: tipo ${c.tipo} desconocido`);
    }
  }
  return errores;
}

/** Trocea un fichero completo: cabecera, páginas por su etiqueta y cierre. */
function trocear(fichero: string, ejercicio: number, periodo: string, paginasDiseno: Record<string, Pagina> = PAGINAS): Record<string, string> {
  const cab = fichero.slice(0, 328);
  expect(cab.slice(0, 17)).toBe(`<T3030${ejercicio}${periodo}0000>`);
  expect(cab.slice(17, 22)).toBe('<AUX>');
  expect(cab.slice(322, 328)).toBe('</AUX>');
  const cierre = `</T3030${ejercicio}${periodo}0000>`;
  expect(fichero.endsWith(cierre)).toBe(true);
  const paginas: Record<string, string> = {};
  let resto = fichero.slice(328, fichero.length - cierre.length);
  while (resto.length) {
    const m = /^<T303(01000|02000|03000|04000|05000|DID00)>/.exec(resto);
    if (!m) throw new Error(`Página desconocida: ${resto.slice(0, 12)}`);
    const clave = m[1] === 'DID00' ? 'DID' : m[1].slice(0, 2);
    const lon = paginasDiseno[clave].longitud as number;
    paginas[clave] = resto.slice(0, lon);
    resto = resto.slice(lon);
  }
  return paginas;
}

function leer(paginas: Record<string, string>, casilla: string): number {
  for (const [clave, texto] of Object.entries(paginas)) {
    const c = PAGINAS[clave].campos.find((x) => x.casilla === casilla);
    if (!c) continue;
    const s = texto.substr((c.pos as number) - 1, c.lon as number);
    return (s.startsWith('N') ? -Number(s.slice(1)) : Number(s)) / 100;
  }
  throw new Error(`Casilla [${casilla}] no encontrada`);
}

const campo = (texto: string, pos: number, lon: number) => texto.substr(pos - 1, lon);
const PROGRAMA = { versionPrograma: '0100', nifEmpresaDesarrollo: '' };

// ---------------------------------------------------------------------------
// Casos
// ---------------------------------------------------------------------------

const periodo = (ejercicio: number, p: string): PeriodoFiscal => {
  if (p.endsWith('T')) {
    const t = Number(p[0]);
    const mesIni = (t - 1) * 3 + 1;
    const fin = new Date(Date.UTC(ejercicio, mesIni + 2, 0)).getUTCDate();
    const mm = (m: number) => String(m).padStart(2, '0');
    return { ejercicio, periodo: p, tipo: 'trimestral', fechaInicio: `${ejercicio}-${mm(mesIni)}-01`, fechaFin: `${ejercicio}-${mm(mesIni + 2)}-${fin}` };
  }
  const m = Number(p);
  const fin = new Date(Date.UTC(ejercicio, m, 0)).getUTCDate();
  return { ejercicio, periodo: p, tipo: 'mensual', fechaInicio: `${ejercicio}-${p}-01`, fechaFin: `${ejercicio}-${p}-${fin}` };
};

const EMPRESA: ContextoEmpresa303 = { nif: 'B12345674', razonSocial: 'Ejemplo, S.L.', redeme: false, sii: false, criterioCaja: false, iban: 'ES9121000418450200051332' };

let id = 0;
const venta = (base: number, tipoIva: number, fecha: string): FacturaFiscal => ({
  idFactura: `V${++id}`,
  tipo: 'venta',
  cifnif: 'B11111119',
  nombreTercero: 'Cliente',
  fecha,
  operacion: 'interior',
  lineas: [{ tipoIva, base, cuota: Math.round(base * tipoIva) / 100 }],
});
const compra = (base: number, tipoIva: number, fecha: string): FacturaFiscal => ({
  idFactura: `C${++id}`,
  tipo: 'compra',
  cifnif: 'B22222228',
  nombreTercero: 'Proveedor',
  fecha,
  operacion: 'interior',
  lineas: [{ tipoIva, base, cuota: Math.round(base * tipoIva) / 100 }],
});

/** Genera el fichero de un periodo con el diseño de 2027, lo valida entero y devuelve sus páginas. */
function generar(facturas: FacturaFiscal[], p: PeriodoFiscal, opciones: { tipo?: string; rectificativa?: { justificanteAnterior: string; resultadoAnterior: number } } = {}) {
  const datos = agregar303(facturas, p, 0);
  const borrador = montarBorrador303(datos, EMPRESA, opciones.tipo, opciones.rectificativa ? { rectificativa: opciones.rectificativa } : {});
  expect(borrador.errores).toEqual([]);
  const fichero = ficheroBorrador303(borrador, PROGRAMA);
  const paginas = trocear(fichero, p.ejercicio, p.periodo);
  for (const [clave, texto] of Object.entries(paginas)) expect({ pagina: clave, errores: erroresPagina(clave, texto) }).toEqual({ pagina: clave, errores: [] });
  for (const c of casillasPantalla303(borrador)) {
    expect({ casilla: c.numero, valor: c.valor }).toEqual({ casilla: c.numero, valor: leer(paginas, c.numero) });
  }
  return { borrador, fichero, paginas, p1: paginas['01'], p3: paginas['03'] };
}

describe('Tabla del diseño oficial 303 (2027, v1.00)', () => {
  it('versión 1.00; cada hoja es continua y suma la longitud del diseño', () => {
    expect(DISENO.version).toBe('1.00');
    for (const [clave, p] of Object.entries(PAGINAS)) {
      let pos = 1;
      for (const c of p.campos) {
        if (c.pos === null) continue;
        expect({ clave, n: c.n, pos: c.pos }).toEqual({ clave, n: c.n, pos });
        pos += c.lon as number;
      }
      if (p.longitud !== null) expect({ clave, total: pos - 1 }).toEqual({ clave, total: p.longitud });
    }
    expect(['01', '02', '03', '04', '05', 'DID'].map((k) => PAGINAS[k].longitud)).toEqual([1581, 1900, 1017, 998, 1528, 823]);
    expect(['cabecera', '01', '02', '03', '04', '05', 'DID'].map((k) => PAGINAS[k].campos.length)).toEqual([15, 90, 166, 43, 44, 68, 13]);
  });

  it('página 3: el reservado de la 357 desplaza [70], [109], [112], [71] y la rectificativa', () => {
    const p3 = PAGINAS['03'].campos;
    const pos = (casilla: string) => p3.find((c) => c.casilla === casilla)?.pos;
    expect([pos('69'), pos('70'), pos('109'), pos('112'), pos('71'), pos('111')]).toEqual([340, 374, 391, 408, 425, 542]);
    const n = (num: number) => {
      const c = p3.find((x) => x.n === num) as Campo;
      return { pos: c.pos, lon: c.lon, tipo: c.tipo, reservado: !!c.reservado, casilla: c.casilla };
    };
    expect(n(26)).toEqual({ pos: 357, lon: 17, tipo: 'Num', reservado: true, casilla: undefined });
    expect(n(31)).toMatchObject({ pos: 442, lon: 1, tipo: 'An' }); // sin actividad
    expect(n(32)).toEqual({ pos: 443, lon: 84, tipo: 'Num', reservado: true, casilla: undefined });
    expect(n(33)).toMatchObject({ pos: 527, lon: 1 }); // rectificativa
    expect(n(34)).toMatchObject({ pos: 528, lon: 13 }); // justificante anterior
    expect(n(37)).toMatchObject({ pos: 559, lon: 1 }); // motivo: rectificaciones
    expect(n(39)).toEqual({ pos: 561, lon: 17, tipo: 'N', reservado: false, casilla: undefined }); // (A), sin casilla
    expect(n(40)).toEqual({ pos: 578, lon: 17, tipo: 'N', reservado: false, casilla: undefined }); // (B), sin casilla
    expect(n(43)).toMatchObject({ pos: 1006, lon: 12 });
  });

  it('página 1: el reservado de la 1036 se parte en Num de 1 y An de 520', () => {
    const p1 = PAGINAS['01'].campos;
    const n = (num: number) => p1.find((x) => x.n === num) as Campo;
    expect(n(87)).toMatchObject({ pos: 1036, lon: 1, tipo: 'Num', reservado: true });
    expect(n(88)).toMatchObject({ pos: 1037, lon: 520, tipo: 'An', reservado: true });
    expect(n(90)).toMatchObject({ pos: 1570, lon: 12 });
  });
});

describe('303: elección del diseño por el ejercicio del periodo', () => {
  const facturas = (p: PeriodoFiscal) => [venta(1000, 21, p.fechaInicio), compra(400, 21, p.fechaInicio)];

  it('1T de 2027: diseño de 2027, [71] en la 425 y reservados numéricos a ceros', () => {
    const p = periodo(2027, '1T');
    const { borrador, fichero, p1, p3 } = generar(facturas(p), p);
    expect(fichero.slice(0, 17)).toBe('<T303020271T0000>');
    expect([leer({ '01': p1, '03': p3 }, '27'), leer({ '01': p1 }, '45'), leer({ '03': p3 }, '69'), leer({ '03': p3 }, '71')]).toEqual([210, 84, 126, 126]);
    expect(campo(p1, 13, 1)).toBe('I');
    expect(campo(p3, 425, 17)).toBe('00000000000012600'); // [71]
    expect(campo(p3, 408, 17)).toBe('0'.repeat(17)); // [112]
    expect(campo(p3, 374, 17)).toBe('0'.repeat(17)); // [70]
    expect(campo(p3, 357, 17)).toBe('0'.repeat(17)); // reservado Num
    expect(campo(p3, 442, 1)).toBe(' '); // con actividad
    expect(campo(p3, 443, 84)).toBe('0'.repeat(84)); // reservado Num
    expect(campo(p1, 1036, 1)).toBe('0'); // reservado Num
    expect(campo(p1, 1037, 520)).toBe(' '.repeat(520));
    expect(borrador.advertencias.filter((a) => /diseño/i.test(a))).toEqual([]);
    expect(borrador.diseno).toEqual({ ejercicio: 2027, version: '1.00', exacto: true });
  });

  it('las mismas facturas en el 1T de 2026 siguen con el diseño de 2026', () => {
    const p = periodo(2026, '1T');
    const b = montarBorrador303(agregar303(facturas(p), p, 0), EMPRESA);
    expect(b.diseno).toEqual({ ejercicio: 2026, version: '1.01', exacto: true });
    const fichero = ficheroBorrador303(b, PROGRAMA);
    const p3 = fichero.slice(fichero.indexOf('<T30303000>'));
    expect(campo(p3, 408, 17)).toBe('00000000000012600'); // [71] de 2026
    expect(campo(p3, 425, 1)).toBe(' '); // sin actividad de 2026
  });

  it('2T de 2027 a compensar: [71] negativo con N en la 425', () => {
    const p = periodo(2027, '2T');
    const { p1, p3 } = generar([venta(400, 21, p.fechaInicio), compra(1000, 21, p.fechaInicio)], p);
    expect(campo(p1, 13, 1)).toBe('C');
    expect(campo(p3, 425, 17)).toBe('N0000000000012600');
  });

  it('sin actividad en 2027: «X» en la 442 y [71] a ceros', () => {
    const p = periodo(2027, '2T');
    const { p1, p3 } = generar([], p);
    expect(campo(p1, 13, 1)).toBe('N');
    expect(campo(p3, 442, 1)).toBe('X');
    expect(campo(p3, 425, 17)).toBe('0'.repeat(17));
  });

  it('rectificativa de 2027: marca, justificante, [111], motivo y [70]/[71] en sus nuevas posiciones', () => {
    const p = periodo(2027, '1T');
    const rect = { justificanteAnterior: '3032026000001', resultadoAnterior: 1690 };
    const { borrador, p3, paginas } = generar([venta(3047.62, 21, '2027-02-10')], p, { rectificativa: rect });
    expect([borrador.casillas['69'], borrador.casillas['70'], borrador.casillas['71'], borrador.casillas['111']]).toEqual([640, 1690, -1050, 1050]);
    expect(borrador.tipoDeclaracion).toBe('N');
    expect(campo(p3, 527, 1)).toBe('X');
    expect(campo(p3, 528, 13)).toBe('3032026000001');
    expect(campo(p3, 541, 1)).toBe(' '); // baja de la domiciliación sin marcar
    expect(campo(p3, 542, 17)).toBe('00000000000105000'); // [111]
    expect(campo(p3, 559, 1)).toBe('X'); // motivo: rectificaciones
    expect(campo(p3, 560, 1)).toBe(' ');
    expect(campo(p3, 374, 17)).toBe('00000000000169000'); // [70]
    expect(campo(p3, 425, 17)).toBe('N0000000000105000'); // [71]
    expect(campo(p3, 561, 34)).toBe('0'.repeat(34)); // (A) y (B)
    expect(Object.keys(paginas)).toEqual(['01', '03', 'DID']);
    expect(campo(paginas.DID, 23, 34).trimEnd()).toBe('ES9121000418450200051332');
  });

  it('indicador de carburantes (página 1, posición 130): el mes 01 lleva «2» desde 2027', () => {
    const ind = (ejercicio: number, p: string) => {
      const per = periodo(ejercicio, p);
      const b = montarBorrador303(agregar303([venta(100, 21, per.fechaInicio)], per, 0), EMPRESA);
      return campo(ficheroBorrador303(b, PROGRAMA).slice(328), 130, 1);
    };
    expect([ind(2027, '01'), ind(2026, '01'), ind(2027, '1T'), ind(2027, '05'), ind(2026, '05')]).toEqual(['2', '0', '0', '2', '2']);
  });

  it('ejercicio no comprobado (2028) y anterior al primer diseño (2025): fichero con aviso', () => {
    const p28 = periodo(2028, '1T');
    const b28 = montarBorrador303(agregar303(facturas(p28), p28, 0), EMPRESA);
    expect(b28.errores).toEqual([]);
    expect(b28.diseno).toEqual({ ejercicio: 2027, version: '1.00', exacto: false });
    expect(b28.advertencias.some((a) => /diseño de registro de 2027.*No está comprobado.*2028/.test(a))).toBe(true);
    const fichero = ficheroBorrador303(b28, PROGRAMA);
    const paginas = trocear(fichero, 2028, '1T');
    expect(erroresPagina('03', paginas['03'])).toEqual([]);
    expect(campo(paginas['03'], 425, 17)).toBe('00000000000012600');

    const p25 = periodo(2025, '1T');
    const b25 = montarBorrador303(agregar303(facturas(p25), p25, 0), EMPRESA);
    expect(b25.errores).toEqual([]);
    expect(b25.diseno).toEqual({ ejercicio: 2026, version: '1.01', exacto: false });
    expect(b25.advertencias.some((a) => /el más antiguo/.test(a))).toBe(true);
    for (const a of [...b28.advertencias, ...b25.advertencias]) expect(a).not.toMatch(/aún no ha publicado/);
  });

  it('pantalla: mismas casillas y orden que en 2026, [75] con columna «Cuota» y sin (A) ni (B)', () => {
    const p27 = periodo(2027, '1T');
    const p26 = periodo(2026, '1T');
    const b27 = montarBorrador303(agregar303(facturas(p27), p27, 0), EMPRESA);
    const b26 = montarBorrador303(agregar303(facturas(p26), p26, 0), EMPRESA);
    const c27 = casillasPantalla303(b27);
    const numeros = c27.map((c) => c.numero);
    expect(numeros).toEqual(casillasPantalla303(b26).map((c) => c.numero));
    expect(numeros.slice(-6)).toEqual(['69', '70', '109', '112', '71', '111']);
    expect(c27.find((c) => c.numero === '75')?.columna).toBe('Cuota');
    expect(numeros.filter((n) => n === 'A' || n === 'B')).toEqual([]);
  });
});
