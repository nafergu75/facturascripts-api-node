/**
 * Datos para las comprobaciones «vivas» de A4 (las que se arreglan fuera de
 * los ficheros de la gestoria): bancos con el saldo del extracto, el 303 del
 * 4T y las cuotas a compensar, los datos de la empresa, las series de 2027,
 * el ejercicio de 2027 y, con la carga ya importada, los clientes y
 * proveedores con saldo que siguen sin ficha.
 *
 * Solo lee. El calculo de los puntos esta en comprobaciones.ts.
 */
import { enmascararIban } from '../../utils/iban';
import { prisma } from '../../config/database';
import { aCentimos, importeTexto } from '../../utils/money';
import { esNifEspanolValido, normalizarNif } from '../../utils/nif';
import { esSubcuentaDeTercero } from '../terceros/numeracion';
import { comprobarVivas, type BancoComprobar, type EntradaVivas, type PuntoComprobacion } from './comprobaciones';
import type { AjusteBanco, DatosFiscales } from './datos';

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export interface LineaSaldo {
  cuenta: string;
  nombre?: string;
  debe: number;
  haber: number;
}

/** Saldo deudor por subcuenta de unas lineas de apertura. */
function saldos(lineas: LineaSaldo[]): Map<string, { saldo: number; nombre: string }> {
  const m = new Map<string, { saldo: number; nombre: string }>();
  for (const l of lineas) {
    const x = m.get(l.cuenta) ?? { saldo: 0, nombre: l.nombre ?? '' };
    x.saldo = r2(x.saldo + l.debe - l.haber);
    if (!x.nombre && l.nombre) x.nombre = l.nombre;
    m.set(l.cuenta, x);
  }
  return m;
}

/** Datos de la empresa que piden los modelos y que faltan. */
export async function datosEmpresaQueFaltan(companyId: string): Promise<string[]> {
  const l = await prisma.legalConfig.findUnique({ where: { companyId } });
  const campos: Array<[string, unknown]> = [
    ['razón social', l?.denominacion],
    ['NIF', l?.nif],
    ['domicilio', l?.domicilioSocial],
    ['código postal', l?.codigoPostal],
    ['municipio', l?.municipio],
    ['provincia', l?.provincia],
    ['teléfono', l?.telefono],
    ['persona de contacto', l?.personaContacto],
    ['clave de actividad', l?.claveActividad],
    ['epígrafe del IAE', l?.epigrafeIae],
  ];
  return campos.filter(([, v]) => !String(v ?? '').trim()).map(([n]) => n);
}

/** Series de factura y rectificativa: tipos sin activa y predeterminada, y las predeterminadas ya usadas antes. */
export async function estadoSeries(companyId: string, anioAnterior: number): Promise<EntradaVivas['series']> {
  const series = await prisma.invoiceSeries.findMany({ where: { companyId, tipoDocumento: { in: ['FACTURA', 'RECTIFICATIVA'] } } });
  const faltan: string[] = [];
  const usadasAntes: string[] = [];
  for (const [tipo, nombre] of [
    ['FACTURA', 'facturas'],
    ['RECTIFICATIVA', 'rectificativas'],
  ] as const) {
    const suyas = series.filter((s) => s.tipoDocumento === tipo);
    // Sin ninguna, la app crea las suyas al abrir la facturacion (A y R).
    if (!suyas.length) continue;
    const buena = suyas.find((s) => s.activa && s.porDefecto);
    if (!buena) faltan.push(nombre);
    else if (buena.ultimaFecha && buena.ultimaFecha <= `${anioAnterior}-12-31`) usadasAntes.push(buena.codigo);
  }
  return { faltan, usadasAntes };
}

/** Las vistas guardadas antes del bloque 7 llevan el IBAN entero: se tapa tambien al devolverlas. */
export function bancosTapados<T extends { cuenta: string | null }>(bancos: T[] | null | undefined): T[] | null {
  return bancos ? bancos.map((b) => (b.cuenta ? { ...b, cuenta: enmascararIban(b.cuenta) } : b)) : null;
}

/** Bancos (572) de la apertura con su extracto y su cuenta de Tesoreria. */
async function bancosDe(companyId: string, apertura: Map<string, { saldo: number; nombre: string }>, ajustes: Record<string, AjusteBanco>): Promise<BancoComprobar[]> {
  const codigos = [...apertura.keys()].filter((c) => c.startsWith('572')).sort();
  if (!codigos.length) return [];
  const cuentas = await prisma.bankAccount.findMany({ where: { companyId }, select: { id: true, iban: true, subcuentaCodigo: true, activa: true } });
  return codigos.map((codigo) => {
    const a = ajustes[codigo];
    const elegida = a?.bankAccountId ? cuentas.find((c) => c.id === a.bankAccountId) : cuentas.find((c) => c.subcuentaCodigo === codigo && c.activa);
    return {
      subcuenta: codigo,
      nombre: apertura.get(codigo)!.nombre,
      saldoApertura: apertura.get(codigo)!.saldo,
      saldoExtracto: a?.saldoExtracto ?? null,
      // Solo dice que cuenta de Tesoreria hay enlazada: tapada (bloque 7, A2).
      cuenta: enmascararIban(a?.nueva?.iban ?? elegida?.iban) || null,
      aceptada: !!a?.aceptarDiferencia,
    };
  });
}

/** Subcuentas de clientes y proveedores con saldo en la apertura que no son de una ficha con NIF valido. */
async function tercerosSinFicha(companyId: string, apertura: Map<string, { saldo: number; nombre: string }>) {
  const codigos = [...apertura.entries()].filter(([c, x]) => esSubcuentaDeTercero(c) && Math.round(x.saldo * 100) !== 0).map(([c]) => c);
  if (!codigos.length) return [];
  const [clientes, proveedores] = await Promise.all([
    prisma.customer.findMany({ where: { companyId, subcuenta430: { in: codigos } }, select: { subcuenta430: true, nifCif: true, pais: true } }),
    prisma.supplier.findMany({
      where: { companyId, OR: [{ subcuenta400: { in: codigos } }, { subcuenta410: { in: codigos } }] },
      select: { subcuenta400: true, subcuenta410: true, nifCif: true, pais: true },
    }),
  ]);
  const valido = (nif: string | null, pais: string | null) => !!normalizarNif(nif) && (String(pais ?? 'ES').toUpperCase() !== 'ES' || esNifEspanolValido(nif));
  const conFicha = new Set<string>();
  for (const c of clientes) if (c.subcuenta430 && valido(c.nifCif, c.pais)) conFicha.add(c.subcuenta430);
  for (const p of proveedores) {
    if (!valido(p.nifCif, p.pais)) continue;
    if (p.subcuenta400) conFicha.add(p.subcuenta400);
    if (p.subcuenta410) conFicha.add(p.subcuenta410);
  }
  return codigos.filter((c) => !conFicha.has(c)).map((codigo) => ({ codigo, nombre: apertura.get(codigo)!.nombre }));
}

export const PUNTO_BIENES_REPETIDOS = 'inmovilizado:a-mano';
interface BienDeLaGestoria {
  descripcion: string;
  cuentaBien: string;
  fechaAlta?: string;
  coste: number;
}
/** Parecen el mismo bien: mismo coste y mismas tres cifras de la cuenta (el nombre no suele coincidir). */
export const parecenElMismo = (a: { cuenta: string; coste: unknown }, b: { cuenta: string; coste: unknown }) =>
  a.cuenta.slice(0, 3) === b.cuenta.slice(0, 3) && aCentimos(Number(a.coste)) === aCentimos(Number(b.coste));

/**
 * Bienes dados de alta a mano que parecen estar tambien entre los de la gestoria. `delFichero`: los que
 * va a crear la carga; null con la carga ya importada (los suyos). No cuentan los comprados despues
 * del año de la gestoria ni, de unos y otros, los que ya estaban de baja al acabarlo. Uno a uno: un bien de
 * la gestoria, un aviso. Solo avisa: puede haber dos compras iguales.
 */
export async function puntoBienesRepetidos(companyId: string, ejercicio: number, delFichero: BienDeLaGestoria[] | null): Promise<PuntoComprobacion | null> {
  const fin = `${ejercicio - 1}-12-31`;
  const aMano = await prisma.activoFijo.findMany({
    // Con algo ya amortizado no es una compra de este año, aunque se escribiera la fecha de hoy.
    where: { companyId, cargaId: null, AND: [{ OR: [{ fechaAlta: { lte: fin } }, { amortAcumuladaInicial: { gt: 0 } }] }, { OR: [{ activo: true }, { fechaBaja: { gt: fin } }] }] },
    select: { id: true, descripcion: true, subcuentaBien: true, fechaAlta: true, coste: true, fechaBaja: true },
    orderBy: [{ subcuentaBien: 'asc' }, { descripcion: 'asc' }],
  });
  if (!aMano.length) return null;
  const libres: BienDeLaGestoria[] = delFichero
    ? [...delFichero]
    : (await prisma.activoFijo.findMany({ where: { companyId, cargaId: { not: null }, OR: [{ activo: true }, { fechaBaja: { gt: fin } }] }, select: { descripcion: true, subcuentaBien: true, fechaAlta: true, coste: true }, orderBy: { id: 'asc' } })).map((x) => ({
        descripcion: x.descripcion,
        cuentaBien: x.subcuentaBien,
        fechaAlta: x.fechaAlta,
        coste: Number(x.coste),
      }));
  const nombre = (t: string) => t.trim().toLowerCase();
  const pareja = new Map<string, BienDeLaGestoria>();
  // Primero los que se llaman igual, luego los de la misma fecha y al final el resto: asi se nombra el que es.
  for (const ademas of [(m: (typeof aMano)[number], g: BienDeLaGestoria) => nombre(m.descripcion) === nombre(g.descripcion), (m: (typeof aMano)[number], g: BienDeLaGestoria) => m.fechaAlta === g.fechaAlta, () => true]) {
    for (const m of aMano.filter((x) => !pareja.has(x.id))) {
      const i = libres.findIndex((g) => parecenElMismo({ cuenta: m.subcuentaBien, coste: m.coste }, { cuenta: g.cuentaBien, coste: g.coste }) && ademas(m, g));
      if (i >= 0) pareja.set(m.id, libres.splice(i, 1)[0]);
    }
  }
  const repetidos = aMano.filter((m) => pareja.has(m.id));
  if (!repetidos.length) return null;
  const uno = repetidos.length === 1;
  const fecha = (f: string) => f.split('-').reverse().join('/');
  // Siempre sobra el apuntado a mano: el de la gestoria cuadra con la apertura, y lleva la baja de verdad.
  const si = `${uno ? 'Si es el mismo' : 'Si son los mismos'}, ${delFichero ? 'cuando termine la importación ' : ''}`;
  const enUso = repetidos.filter((m) => !m.fechaBaja);
  const deBaja = repetidos.filter((m) => m.fechaBaja);
  const antes = (xs: typeof repetidos) =>
    xs.some((m) => m.fechaAlta > fin)
      ? `antes, anula su amortización de ${ejercicio}, si la tiene, y corrige su fecha de alta, que es de ${ejercicio}`
      : `anula antes su amortización de ${ejercicio}, si la tiene`;
  return {
    clave: PUNTO_BIENES_REPETIDOS,
    nivel: 'AVISO',
    texto:
      `${uno ? '1 bien dado de alta a mano parece' : `${repetidos.length} bienes dados de alta a mano parecen`} estar también ${delFichero ? 'en el fichero' : 'entre los de la gestoría'}: ` +
      `${delFichero ? (uno ? 'quedaría' : 'quedarían') : uno ? 'está' : 'están'} dos veces, con doble amortización.` +
      (enUso.length ? ` ${si}da de baja el que apuntaste tú con fecha ${fecha(fin)}, en Contabilidad > Inmovilizado (${antes(enUso)}).` : '') +
      // Primero el de la gestoria: al cambiar la fecha del otro, este aviso se va.
      (deBaja.length
        ? ` ${enUso.length ? `Si el tuyo ya está de baja, ${delFichero ? 'cuando termine la importación ' : ''}` : si}haz dos cosas en Contabilidad > Inmovilizado, con «Ver también los dados de baja» marcado: ` +
          `primero, si ya no lo tienes, pon en el de la gestoría la fecha de baja del tuyo; después, cambia a ${fecha(fin)} la del que apuntaste tú (${antes(deBaja)}).`
        : ''),
    detalle: repetidos.slice(0, 50).map((m) => `${m.descripcion} (${m.subcuentaBien}, ${importeTexto(Number(m.coste))}${m.fechaBaja ? `, de baja el ${fecha(m.fechaBaja)}` : ''}): en el fichero, ${pareja.get(m.id)!.descripcion}`),
  };
}

export interface FuenteVivas {
  /** Lineas de la apertura (del analisis o del asiento ya grabado); null sin apertura. */
  apertura: LineaSaldo[] | null;
  bancos: Record<string, AjusteBanco>;
  datosFiscales: DatosFiscales;
  /** true con la carga ya importada: se mira el ejercicio y los terceros sin ficha. */
  importada: boolean;
}

/** Puntos vivos de A4 para un ejercicio de destino, con los bancos de la apertura. */
export async function puntosVivos(companyId: string, ejercicio: number, f: FuenteVivas): Promise<{ puntos: PuntoComprobacion[]; bancos: BancoComprobar[] | null }> {
  const anio = ejercicio - 1;
  const apertura = f.apertura ? saldos(f.apertura) : null;
  const suma = (re: RegExp) => (apertura ? r2([...apertura.entries()].filter(([c]) => re.test(c)).reduce((s, [, x]) => s + x.saldo, 0)) : 0);
  const [empresaFaltan, series, fy, bancos, sinFicha] = await Promise.all([
    datosEmpresaQueFaltan(companyId),
    estadoSeries(companyId, anio),
    f.importada ? prisma.fiscalYear.findFirst({ where: { companyId, label: String(ejercicio) }, select: { id: true } }) : Promise.resolve(null),
    apertura ? bancosDe(companyId, apertura, f.bancos) : Promise.resolve(null),
    f.importada && apertura ? tercerosSinFicha(companyId, apertura) : Promise.resolve(undefined),
  ]);
  const puntos = comprobarVivas({
    ejercicioOrigen: anio,
    bancos,
    iva: apertura
      ? {
          saldo4750: -suma(/^4750/),
          saldo4700: suma(/^4700/),
          resultado303: f.datosFiscales.resultado303T4 ?? null,
          cuotasACompensar: f.datosFiscales.cuotasIvaACompensar ?? null,
        }
      : null,
    empresaFaltan,
    series,
    ejercicioCreado: f.importada ? !!fy : null,
    ...(sinFicha ? { tercerosSinFicha: sinFicha } : {}),
  });
  return { puntos, bancos };
}
