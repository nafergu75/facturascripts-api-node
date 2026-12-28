/**
 * Alta de una factura de gasto SIN asiento, SIN validar y SIN rastro, solo
 * para preparar datos en las pruebas (cobros, archivo, facturas «anteriores»
 * sin contabilizar). Era el camino antiguo de crearGasto: se sacó del servicio
 * (D8) porque ninguna pantalla ni ruta lo usaba. Nada de la aplicación debe
 * importar este fichero (lo vigila d8-alta-antigua-fuera.test.ts).
 */
import { prisma } from '../config/database';
import { badRequest } from '../utils/http-errors';
import { cabeceraTipos, normalizarNumeroProveedor } from '../domain/factura-gasto.model';
import { PORCENTAJE_DEDUCIBLE_DEFECTO } from '../domain/iva-deducible.model';
import {
  calcularTotales,
  determinarEstado,
  resolverFechasGasto,
  type CrearLineaGastoDTO,
  type ExpenseInvoiceResp,
} from '../services/expense-invoices.service';
import { crearProveedorConSubcuenta } from '../services/terceros/subcuentas';

export interface CrearProveedorNuevoDTO {
  nombreFiscal: string;
  nifCif: string;
  direccion?: string;
  pais?: string;
  provincia?: string;
  municipio?: string;
  cp?: string;
  email?: string;
  telefono?: string;
}

export interface CrearFacturaGastoDTO {
  companyId: string;
  provider: { id?: string; nuevo?: CrearProveedorNuevoDTO };
  serie: string;
  numero?: number;
  fechaEmision?: string; // YYYY-MM-DD
  fechaVencimiento?: string;
  tipoGasto?: string; // COMPRA, SERVICIO_PROFESIONAL, ALQUILER, SUMINISTROS
  lineas?: CrearLineaGastoDTO[];
  observaciones?: string;
  /** Numero que puso el proveedor (opcional en este camino interno). */
  numeroFacturaProveedor?: string;
  fechaRegistro?: string;
  // Legacy fields (para compatibilidad con OCR/extractores)
  baseAmount?: number;
  base?: number;
  ivaPercentage?: number;
  iva?: number;
  description?: string;
  concepto?: string;
}

/**
 * Resuelve el proveedor:
 * - Si hay provider.id, verifica que existe y pertenece a esta empresa.
 * - Si hay provider.nuevo, crea un proveedor nuevo.
 */
async function resolverProveedor(
  companyId: string,
  providerData: CrearFacturaGastoDTO['provider'],
): Promise<string> {
  if (providerData.id) {
    // Verificar que existe y pertenece a esta empresa (MULTITENANCY)
    const exists = await prisma.supplier.findFirst({
      where: { id: providerData.id, companyId },
    });
    if (!exists) throw badRequest('Proveedor no encontrado.');
    return providerData.id;
  }

  // Crear proveedor nuevo
  if (!providerData.nuevo?.nombreFiscal || !providerData.nuevo?.nifCif) {
    throw badRequest('Indica provider.id o provider.nuevo con nombreFiscal y nifCif.');
  }

  const p = providerData.nuevo;
  // Con sus subcuentas 400N y 410N asignadas en la misma transaccion que el alta.
  const supplier = await crearProveedorConSubcuenta({
    companyId,
    nombreFiscal: p.nombreFiscal,
    nifCif: p.nifCif,
    direccion: p.direccion,
    pais: p.pais || 'ES',
    provincia: p.provincia,
    municipio: p.municipio,
    cp: p.cp,
    email: p.email,
    telefono: p.telefono,
  });

  return supplier.id;
}

/**
 * Resuelve el siguiente número de factura para una serie (gasto).
 */
async function resolverNumeroFactura(companyId: string, serie: string, numeroSugerido?: number): Promise<number> {
  if (numeroSugerido) {
    const exists = await prisma.expenseInvoice.findFirst({
      where: { companyId, serie, numero: numeroSugerido },
    });
    if (exists) throw badRequest(`Factura de gasto ${serie}-${numeroSugerido} ya existe.`);
    return numeroSugerido;
  }

  const ultima = await prisma.expenseInvoice.findFirst({
    where: { companyId, serie },
    orderBy: { numero: 'desc' },
  });

  return (ultima?.numero ?? 0) + 1;
}

/**
 * Alta interna de siempre (sin asiento): la usan los tests de cobros y de
 * archivo y otros llamadores internos. Guarda ademas la cabecera tipoIva y
 * tipoRetencion (la de la mayor base) y los campos nuevos si vienen.
 */
export async function crearGastoSinAsiento(dto: CrearFacturaGastoDTO): Promise<ExpenseInvoiceResp> {
    // En desarrollo, si no hay líneas, crear una automáticamente
    let lineas = dto.lineas;
    if (!lineas || lineas.length === 0) {
      const anyDto = dto as any;
      const descripcion = anyDto.description || anyDto.concepto || 'Gasto general';
      const baseAmount = anyDto.baseAmount || anyDto.base || 0;
      const ivaPercentage = anyDto.ivaPercentage || anyDto.iva || 21;

      if (baseAmount > 0) {
        lineas = [{
          descripcion,
          cantidad: 1,
          precioUnitario: baseAmount,
          tipoIva: ivaPercentage,
        }];
      } else {
        throw badRequest('La factura necesita al menos una línea o baseAmount.');
      }
    }

    // 1) Resolver proveedor (con validación multitenancy)
    const supplierId = await resolverProveedor(dto.companyId, dto.provider);

    // 2) Resolver numeración
    const numero = await resolverNumeroFactura(dto.companyId, dto.serie, dto.numero);
    const numeroCompleto = `${dto.serie}-${numero}`;

    // 3) Resolver fechas
    const { fechaEmision, fechaVencimiento } = resolverFechasGasto(dto);

    // 4) Calcular totales
    const { baseTotal, ivaTotal, retencionTotal, totalFactura, lineasConTotales } = calcularTotales(lineas);
    const cabecera = cabeceraTipos(lineasConTotales.map((l) => ({ tipoIva: l.tipoIva ?? 21, tipoRetencion: l.tipoRetencion ?? 0, baseLine: l.baseLine })));

    // 5) Crear factura en BD
    const factura = await prisma.expenseInvoice.create({
      data: {
        companyId: dto.companyId,
        supplierId,
        serie: dto.serie,
        numero,
        numeroCompleto,
        fechaEmision,
        fechaVencimiento,
        estado: determinarEstado(fechaVencimiento),
        tipoGasto: dto.tipoGasto || 'COMPRA',
        baseTotal,
        ivaTotal,
        tipoIva: cabecera.tipoIva,
        retencionTotal,
        tipoRetencion: cabecera.tipoRetencion,
        totalFactura,
        observaciones: dto.observaciones,
        ...(dto.numeroFacturaProveedor?.trim()
          ? { numeroFacturaProveedor: dto.numeroFacturaProveedor.trim(), numeroProveedorActivo: normalizarNumeroProveedor(dto.numeroFacturaProveedor) }
          : {}),
        ...(dto.fechaRegistro ? { fechaRegistro: dto.fechaRegistro } : {}),
        lineas: {
          create: lineasConTotales.map((l) => ({
            descripcion: l.descripcion,
            cantidad: l.cantidad,
            precioUnitario: l.precioUnitario,
            baseLine: l.baseLine,
            descuentoPorcentaje: l.descuentoPorcentaje ?? 0,
            descuentoImporte: l.descuentoImporte,
            tipoIva: l.tipoIva ?? 21,
            ivaImporte: l.ivaImporte,
            tipoRetencion: l.tipoRetencion ?? 0,
            retencionImporte: l.retencionImporte,
            porcentajeDeducible: l.porcentajeDeducible ?? PORCENTAJE_DEDUCIBLE_DEFECTO,
          })),
        },
      },
      include: { lineas: true },
    });

    // 6) Mapear respuesta
    return {
      id: factura.id,
      companyId: factura.companyId,
      supplierId: factura.supplierId,
      serie: factura.serie,
      numero: factura.numero,
      numeroCompleto: factura.numeroCompleto,
      fechaEmision: factura.fechaEmision,
      fechaVencimiento: factura.fechaVencimiento,
      estado: factura.estado,
      estadoPago: factura.estadoPago,
      tipoGasto: factura.tipoGasto,
      baseTotal: factura.baseTotal,
      ivaTotal: factura.ivaTotal,
      retencionTotal: factura.retencionTotal,
      totalFactura: factura.totalFactura,
      observaciones: factura.observaciones ?? undefined,
      createdAt: factura.createdAt,
      updatedAt: factura.updatedAt,
      lineas: factura.lineas.map((l) => ({
        id: l.id,
        descripcion: l.descripcion,
        cantidad: l.cantidad,
        precioUnitario: l.precioUnitario,
        baseLine: l.baseLine,
        descuentoPorcentaje: l.descuentoPorcentaje,
        descuentoImporte: l.descuentoImporte,
        tipoIva: l.tipoIva,
        ivaImporte: l.ivaImporte,
        tipoRetencion: l.tipoRetencion,
        retencionImporte: l.retencionImporte,
        porcentajeDeducible: l.porcentajeDeducible,
      })),
    };
}
