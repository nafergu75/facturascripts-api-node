/**
 * Lo que las validaciones necesitan de la BD, cargado antes de validar: NIF,
 * nombres y perfil de la empresa, periodos abiertos, duplicados (factura y
 * archivo) y el pais del tercero si ya esta dado de alta. Tambien lleva lo
 * que ha dicho la persona de donde es el tercero (origenTercero).
 */
import { prisma } from '../../config/database';
import { normalizarNumeroProveedor } from '../../domain/factura-gasto.model';
import { limpiarNif } from '../../domain/tipo-operacion.model';
import { hoyEspana } from '../../utils/fechas';
import { redondear2 } from '../../utils/money';
import { normalizarNif } from '../../utils/nif';
import { numeroCompletoLeido } from '../income-invoices.service';
import { restantePorOriginal } from '../rectificativasVenta.service';
import { separarNumero } from '../ingresos-extractor.service';
import { perfilEmpresa } from '../perfilEmpresa.service';
import { fechaAbierta } from '../periodos.service';
import { datosEmpresaValidacion } from './datosEmpresa';
import type { EleccionOrigenTercero } from './origen-tercero';
import { clientePorNif, variantesNif } from './terceros-lector';
import type { Lector, LecturaNormalizada } from './tipos';
import { mensajeDuplicada, mensajePosibleRepetida, type ContextoValidacion, type DuplicadoFactura, type PosibleRepetida } from './validaciones';

/** La duplicada que devuelve el lector de gastos: la factura grabada, que coincide y el aviso ya escrito. */
export interface GastoDuplicado {
  facturaId: string;
  numeroCompleto: string;
  numeroFacturaProveedor: string | null;
  proveedor: string;
  total: number;
  /** importe: null si no se leyo el total (no se puede comparar). */
  coincide: { numero: true; proveedor: true; importe: boolean | null };
  mensaje: string;
}
/** D3: la duplicada con su estado, para el aviso de las validaciones (no sale en la respuesta del lector). */
type GastoDuplicadoConEstado = GastoDuplicado & { estado: 'borrador' | null };
/** La posible repetida que devuelve el lector de gastos (no bloquea). */
export type GastoPosibleRepetida = PosibleRepetida & { mensaje: string };

/** Proveedor de la empresa con ese NIF (con o sin prefijo y separadores), o null. Con su pais (ISO-2): dice de donde es. */
export async function proveedorPorNif(companyId: string, nif: string | null): Promise<{ id: string; nombreFiscal: string; nifCif: string; pais: string | null } | null> {
  if (!nif) return null;
  const nifs = [...new Set([normalizarNif(nif), limpiarNif(nif)].filter(Boolean))];
  return prisma.supplier.findFirst({ where: { companyId, nifCif: { in: nifs } }, select: { id: true, nombreFiscal: true, nifCif: true, pais: true } });
}

/**
 * Pais de la ficha del tercero de la factura ya dado de alta con el NIF leido
 * (el proveedor en gastos, el cliente en ventas), o null si no lo hay.
 */
export async function paisTerceroDadoDeAlta(companyId: string, lector: Lector, l: LecturaNormalizada): Promise<string | null> {
  const t = lector === 'GASTO' ? await proveedorPorNif(companyId, l.emisor.nif.valor) : await clientePorNif(companyId, l.receptor.nif.valor);
  return t?.pais ?? null;
}

const aNumero = (d: unknown): number => redondear2(Number(d));
/** Importe leido con el que se compara (el total a pagar): null si no se leyo. */
const importeLeido = (total: number | null | undefined): number | null => (typeof total === 'number' && Number.isFinite(total) ? redondear2(total) : null);

/**
 * La factura de gasto ya grabada de ese proveedor con ese numero, o null, con
 * lo que coincide: el numero y el proveedor siempre (asi se busca) y el
 * importe si es el mismo al centimo (null si no se leyo el total).
 */
export async function gastoDuplicado(companyId: string, supplierId: string, numero: string | null, total?: number | null): Promise<GastoDuplicado | null> {
  const d = await gastoDuplicadoConEstado(companyId, supplierId, numero, total);
  if (!d) return null;
  const { estado: _estado, ...resto } = d;
  return resto;
}

async function gastoDuplicadoConEstado(companyId: string, supplierId: string, numero: string | null, total?: number | null): Promise<GastoDuplicadoConEstado | null> {
  if (!numero) return null;
  const f = await prisma.expenseInvoice.findFirst({
    where: { companyId, supplierId, numeroProveedorActivo: normalizarNumeroProveedor(numero) },
    select: { id: true, numeroCompleto: true, numeroFacturaProveedor: true, totalFactura: true, estado: true, supplier: { select: { nombreFiscal: true } } },
  });
  if (!f) return null;
  const aqui = importeLeido(total);
  const grabada = aNumero(f.totalFactura);
  // D3: la que dejo el lector sin contabilizar se avisa como «en borrador». Una anulada no llega aqui (no conserva el numero activo).
  const estado = f.estado === 'DRAFT' ? ('borrador' as const) : null;
  const d: DuplicadoFactura = {
    numeroCompleto: f.numeroCompleto,
    facturaId: f.id,
    numero: f.numeroFacturaProveedor ?? numero,
    tercero: { tipo: 'proveedor', nombre: f.supplier.nombreFiscal, coincide: true },
    importe: { grabada, aqui },
    estado,
  };
  return {
    estado,
    facturaId: f.id,
    numeroCompleto: f.numeroCompleto,
    numeroFacturaProveedor: f.numeroFacturaProveedor,
    proveedor: f.supplier.nombreFiscal,
    total: grabada,
    coincide: { numero: true, proveedor: true, importe: aqui === null ? null : aqui === grabada },
    mensaje: mensajeDuplicada(d),
  };
}

/**
 * Factura de gasto ya grabada que puede ser la misma aunque el numero no
 * coincida (se leyo distinto o falta): mismo proveedor, mismo total al centimo
 * y misma fecha de factura. No cuentan las anuladas, la que lleva ese mismo
 * numero (esa es la duplicada, que bloquea) ni la factura de la propia
 * lectura. Con varias, la mas reciente y cuantas mas hay. Solo avisa.
 */
export async function gastoPosibleRepetida(
  companyId: string,
  supplierId: string,
  datos: { numero: string | null; fecha: string | null; total: number | null | undefined; excluirFacturaId?: string | null },
): Promise<GastoPosibleRepetida | null> {
  const total = importeLeido(datos.total);
  if (!datos.fecha || total === null || total === 0) return null;
  const numero = datos.numero ? normalizarNumeroProveedor(datos.numero) : null;
  const where = {
    companyId,
    supplierId,
    estado: { not: 'ANULADA' },
    anuladaEn: null,
    fechaEmision: datos.fecha,
    totalFactura: total,
    ...(numero ? { OR: [{ numeroProveedorActivo: null }, { numeroProveedorActivo: { not: numero } }] } : {}),
    ...(datos.excluirFacturaId ? { id: { not: datos.excluirFacturaId } } : {}),
  };
  const [f, cuantas] = await Promise.all([
    prisma.expenseInvoice.findFirst({
      where,
      orderBy: [{ createdAt: 'desc' }, { numero: 'desc' }],
      select: { id: true, numeroCompleto: true, numeroFacturaProveedor: true, fechaEmision: true, totalFactura: true, supplier: { select: { nombreFiscal: true } } },
    }),
    prisma.expenseInvoice.count({ where }),
  ]);
  if (!f) return null;
  const p = {
    facturaId: f.id,
    numeroCompleto: f.numeroCompleto,
    numeroFacturaProveedor: f.numeroFacturaProveedor,
    fecha: f.fechaEmision,
    total: aNumero(f.totalFactura),
    otras: Math.max(cuantas - 1, 0),
    proveedor: f.supplier.nombreFiscal,
  };
  return { ...p, mensaje: mensajePosibleRepetida(p) };
}

/** Lo que el lector de gastos dice de la factura leida frente a las ya grabadas del proveedor: la duplicada (bloquea) o, si no la hay, la posible repetida (avisa). */
export async function repeticionGasto(
  companyId: string,
  supplierId: string,
  datos: { numero: string | null; fecha: string | null; total: number | null | undefined; excluirFacturaId?: string | null },
): Promise<{ duplicada: GastoDuplicado | null; posibleRepetida: GastoPosibleRepetida | null }> {
  const r = await repeticionGastoConEstado(companyId, supplierId, datos);
  if (!r.duplicada) return { duplicada: null, posibleRepetida: r.posibleRepetida };
  const { estado: _estado, ...duplicada } = r.duplicada;
  return { duplicada, posibleRepetida: r.posibleRepetida };
}

async function repeticionGastoConEstado(
  companyId: string,
  supplierId: string,
  datos: { numero: string | null; fecha: string | null; total: number | null | undefined; excluirFacturaId?: string | null },
): Promise<{ duplicada: GastoDuplicadoConEstado | null; posibleRepetida: GastoPosibleRepetida | null }> {
  const duplicada = await gastoDuplicadoConEstado(companyId, supplierId, datos.numero, datos.total);
  return { duplicada, posibleRepetida: duplicada ? null : await gastoPosibleRepetida(companyId, supplierId, datos) };
}

/** Lo mismo, para el contexto de las validaciones (DUPLICADA y POSIBLE_REPETIDA). */
async function facturaDuplicada(
  companyId: string,
  lector: Lector,
  l: LecturaNormalizada,
  excluirFacturaId: string | null,
): Promise<{ factura: DuplicadoFactura | null; posible: PosibleRepetida | null }> {
  const nada = { factura: null, posible: null };
  if (lector === 'GASTO') {
    const prov = await proveedorPorNif(companyId, l.emisor.nif.valor);
    if (!prov) return nada;
    const total = l.totales.totalAPagar.valor;
    const r = await repeticionGastoConEstado(companyId, prov.id, { numero: l.numero.valor, fecha: l.fechaEmision.valor, total, excluirFacturaId });
    const d = r.duplicada;
    return {
      factura: d
        ? {
            numeroCompleto: d.numeroCompleto,
            facturaId: d.facturaId,
            numero: d.numeroFacturaProveedor ?? l.numero.valor,
            tercero: { tipo: 'proveedor', nombre: d.proveedor, coincide: true },
            importe: { grabada: d.total, aqui: importeLeido(total) },
            estado: d.estado,
          }
        : null,
      posible: r.posibleRepetida,
    };
  }
  if (!l.numero.valor) return nada;
  // Repetida si coincide la serie y el numero (sin ceros ni separador) o el numero tal como se leyo.
  let clave: { serie: string; numero: number };
  try {
    clave = separarNumero(null, l.numero.valor, l.fechaEmision.valor);
  } catch {
    return nada;
  }
  const tal = numeroCompletoLeido(l.numero.valor, clave.serie);
  const f = await prisma.incomeInvoice.findFirst({
    where: { companyId, OR: [clave, ...(tal ? [{ numeroCompleto: tal }] : [])] },
    select: {
      id: true,
      numeroCompleto: true,
      totalFactura: true,
      totalFacturaDoc: true,
      baseTotal: true,
      ivaTotal: true,
      esRectificativa: true,
      customer: { select: { nombreFiscal: true, nifCif: true } },
    },
  });
  if (!f?.numeroCompleto) return nada;
  // D3: «anulada» solo si sus rectificativas la dejan a cero (el mismo criterio que la ficha de la factura).
  const importes = { id: f.id, baseTotal: Number(f.baseTotal), ivaTotal: Number(f.ivaTotal), totalFactura: Number(f.totalFactura) };
  const anulada =
    !f.esRectificativa &&
    Math.round(importes.totalFactura * 100) !== 0 &&
    Math.round(((await restantePorOriginal(prisma, companyId, [importes])).get(f.id)?.total ?? 1) * 100) === 0;
  // El cliente se compara por NIF (sin el, no se dice nada de el); el importe, con el total leido
  // (el total a pagar o, si la grabada lleva retencion y se guardo el bruto, el de la factura).
  const nifLeido = l.receptor.nif.valor;
  const mismoCliente = nifLeido ? variantesNif(nifLeido).some((n) => variantesNif(f.customer.nifCif).includes(n)) : null;
  const grabada = aNumero(f.totalFacturaDoc ?? f.totalFactura);
  const leidos = [importeLeido(l.totales.totalAPagar.valor), importeLeido(l.totales.totalFactura.valor)].filter((x): x is number => x !== null);
  const aqui = leidos.includes(grabada) ? grabada : (leidos[0] ?? null);
  return {
    factura: {
      numeroCompleto: f.numeroCompleto,
      facturaId: f.id,
      numero: f.numeroCompleto,
      tercero: { tipo: 'cliente', nombre: f.customer.nombreFiscal, coincide: mismoCliente, aqui: l.receptor.nombre.valor },
      importe: { grabada, aqui },
      estado: anulada ? 'anulada' : null,
    },
    posible: null,
  };
}

async function archivoRepetido(companyId: string, archivoHash: string | null, lecturaId: string | null): Promise<{ fecha: string } | null> {
  if (!archivoHash) return null;
  const otra = await prisma.lecturaDocumento.findFirst({
    where: { companyId, archivoHash, estado: 'CONFIRMADA', ...(lecturaId ? { NOT: { id: lecturaId } } : {}) },
    select: { confirmadaEn: true, updatedAt: true },
    orderBy: { confirmadaEn: 'desc' },
  });
  return otra ? { fecha: hoyEspana(otra.confirmadaEn ?? otra.updatedAt) } : null;
}

export async function contextoValidacion(
  companyId: string,
  lector: Lector,
  l: LecturaNormalizada,
  opciones: { archivoHash?: string | null; lecturaId?: string | null; origenTercero?: EleccionOrigenTercero | null; excluirFacturaId?: string | null } = {},
): Promise<ContextoValidacion> {
  const [empresa, perfil, repetida, archivo, paisTerceroFicha] = await Promise.all([
    datosEmpresaValidacion(companyId),
    perfilEmpresa(companyId),
    facturaDuplicada(companyId, lector, l, opciones.excluirFacturaId ?? null),
    archivoRepetido(companyId, opciones.archivoHash ?? null, opciones.lecturaId ?? null),
    paisTerceroDadoDeAlta(companyId, lector, l),
  ]);
  return {
    lector,
    nifEmpresa: empresa.nifEmpresa,
    nombresEmpresa: empresa.nombresEmpresa,
    empresaEspanola: perfil.espanola,
    monedaCuenta: perfil.monedaCuenta,
    hoy: hoyEspana(),
    // Un fallo de la base de datos no es «periodo cerrado» (no se pide cambiar la fecha sin motivo): se relanza.
    periodoAbierto: (fecha) => fechaAbierta(companyId, fecha),
    duplicado: { factura: repetida.factura, archivo, posible: repetida.posible },
    origenTercero: opciones.origenTercero ?? null,
    paisTerceroFicha,
  };
}
