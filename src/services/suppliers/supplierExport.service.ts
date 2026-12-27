/**
 * Servicio de exportación de datos de proveedores (SupplierExport).
 * Exporta datos del proveedor + facturas asociadas en CSV o JSON.
 */

import { cuentasParaLector } from './ibanProveedor';
import { prisma } from '../../config/database';
import { notFound } from '../../utils/http-errors';
import { formatearHusoMadrid, hoyEspana } from '../../utils/fechas';
import { celdaCsv } from '../../utils/csv';

/** SEG-08: celda con separador ',', comillas duplicadas y fórmulas neutralizadas. */
const celda = (v: unknown): string => celdaCsv(v ?? '', ',');

export interface ExportOptions {
  formato: 'csv' | 'json'; // Formato de exportación
  fechaDesde?: string; // YYYY-MM-DD (opcional, para facturas)
  fechaHasta?: string; // YYYY-MM-DD (opcional, para facturas)
  incluirFacturas?: boolean; // Incluir lista de facturas asociadas
  incluirContactos?: boolean; // Incluir contactos
  incluirCuentasBancarias?: boolean; // Incluir cuentas bancarias
  /** IBAN entero (quien tiene compras:write). Sin el, las cuentas salen con el IBAN tapado. */
  ibanCompleto?: boolean;
}

export interface SupplierExportData {
  supplier: any;
  facturas?: any[];
  contactos?: any[];
  cuentasBancarias?: any[];
  totales?: {
    totalFacturas: number;
    sumaBase: number;
    sumaIva: number;
    sumaTotal: number;
  };
}

/**
 * Exportar datos del proveedor y facturas asociadas.
 * Retorna string (CSV) o JSON.
 */
export async function exportSupplierData(
  companyId: string,
  supplierId: string,
  options: ExportOptions,
): Promise<string> {
  // Verificar que el proveedor existe
  const supplier = await prisma.supplier.findFirst({
    where: { id: String(supplierId), companyId: String(companyId) },
    include: {
      contacts: options.incluirContactos || false,
      bankAccounts: options.incluirCuentasBancarias || false,
    },
  });
  if (!supplier) throw notFound('Proveedor no encontrado.');

  // Obtener facturas asociadas (filtradas por rango de fechas si se proporciona)
  let facturas: any[] = [];
  if (options.incluirFacturas !== false) {
    const where: any = {
      companyId: String(companyId),
      supplierId: String(supplierId),
    };

    if (options.fechaDesde || options.fechaHasta) {
      where.fechaEmision = {};
      if (options.fechaDesde) where.fechaEmision.gte = options.fechaDesde;
      if (options.fechaHasta) where.fechaEmision.lte = options.fechaHasta;
    }

    facturas = await prisma.expenseInvoice.findMany({
      where,
      include: { lineas: true },
      orderBy: { fechaEmision: 'desc' },
    });
  }

  // Calcular totales
  const totales = {
    totalFacturas: facturas.length,
    sumaBase: facturas.reduce((sum: number, f: any) => sum + (f.baseTotal || 0), 0),
    sumaIva: facturas.reduce((sum: number, f: any) => sum + (f.ivaTotal || 0), 0),
    sumaTotal: facturas.reduce((sum: number, f: any) => sum + (f.totalFactura || 0), 0),
  };

  // La ficha va sin sus listas (antes el JSON repetia contactos y cuentas dentro de `supplier`,
  // con el IBAN entero dos veces): cada lista sale una vez, en su apartado.
  const { contacts: contactosFicha, bankAccounts: cuentasFicha, ...ficha } = supplier as typeof supplier & { contacts?: unknown[]; bankAccounts?: Array<{ iban?: string | null }> };
  const data: SupplierExportData = {
    supplier: ficha,
    ...(options.incluirFacturas !== false ? { facturas } : {}),
    ...(options.incluirContactos ? { contactos: contactosFicha } : {}),
    ...(options.incluirCuentasBancarias ? { cuentasBancarias: cuentasParaLector(cuentasFicha ?? [], options.ibanCompleto === true) } : {}),
    totales,
  };

  // Exportar según formato
  if (options.formato === 'json') {
    return JSON.stringify(data, null, 2);
  } else {
    return exportToCSV(data, supplier);
  }
}

/**
 * Convertir datos a CSV.
 */
function exportToCSV(data: SupplierExportData, supplier: any): string {
  const lines: string[] = [];

  // Header con info del proveedor
  lines.push('EXPORTACIÓN DE PROVEEDOR');
  lines.push(`Fecha de exportación: ${formatearHusoMadrid(new Date())}`);
  lines.push('');

  // Datos del proveedor
  lines.push('=== DATOS DEL PROVEEDOR ===');
  // SEG-08: cada línea es una celda; una coma o unas comillas en el dato no abren columnas nuevas.
  lines.push(celda(`Nombre: ${supplier.nombreFiscal}`));
  lines.push(celda(`NIF/CIF: ${supplier.nifCif}`));
  lines.push(celda(`Email: ${supplier.email || '-'}`));
  lines.push(celda(`Teléfono: ${supplier.telefono || '-'}`));
  lines.push(celda(`Web: ${supplier.web || '-'}`));
  lines.push(celda(`Dirección: ${supplier.direccion || '-'}`));
  lines.push(celda(`Provincia: ${supplier.provincia || '-'}`));
  lines.push(celda(`País: ${supplier.pais}`));
  lines.push(`Activo: ${supplier.activo ? 'Sí' : 'No'}`);
  lines.push('');

  // Contactos
  if (data.contactos && data.contactos.length > 0) {
    lines.push('=== CONTACTOS ===');
    lines.push('Nombre,Apellido,Email,Teléfono,Rol,Principal');
    data.contactos.forEach((c: any) => {
      lines.push([c.nombre, c.apellido || '', c.email || '', c.telefono || '', c.rol, c.esPrincipal ? 'Sí' : 'No'].map(celda).join(','));
    });
    lines.push('');
  }

  // Cuentas bancarias
  if (data.cuentasBancarias && data.cuentasBancarias.length > 0) {
    lines.push('=== CUENTAS BANCARIAS ===');
    lines.push('IBAN,BIC,Banco,Alias,Forma de Pago,Principal');
    data.cuentasBancarias.forEach((c: any) => {
      lines.push([c.iban, c.bic || '', c.banco || '', c.alias, c.formaPagoPorDefecto, c.esPrincipal ? 'Sí' : 'No'].map(celda).join(','));
    });
    lines.push('');
  }

  // Facturas
  if (data.facturas && data.facturas.length > 0) {
    lines.push('=== FACTURAS ASOCIADAS ===');
    lines.push(`Total: ${data.totales?.totalFacturas || 0} facturas`);
    lines.push(`Suma Base: €${(data.totales?.sumaBase || 0).toFixed(2)}`);
    lines.push(`Suma IVA: €${(data.totales?.sumaIva || 0).toFixed(2)}`);
    lines.push(`Suma Total: €${(data.totales?.sumaTotal || 0).toFixed(2)}`);
    lines.push('');

    lines.push('Nº Factura,Fecha,Base,IVA,Total,Tipo,Estado');
    data.facturas.forEach((f: any) => {
      // Los importes llevan el € delante y no pasan por celda().
      lines.push(
        [
          celda(f.numeroCompleto),
          celda(f.fechaEmision),
          `"€${(f.baseTotal || 0).toFixed(2)}"`,
          `"€${(f.ivaTotal || 0).toFixed(2)}"`,
          `"€${(f.totalFactura || 0).toFixed(2)}"`,
          celda(f.tipoGasto),
          celda(f.estado),
        ].join(','),
      );
    });
  }

  return lines.join('\n');
}

/**
 * Obtener nombre seguro para archivo (sin caracteres especiales).
 */
export function getSafeFileName(nombreFiscal: string, nifCif: string, formato: 'csv' | 'json'): string {
  const clean = `${nombreFiscal}_${nifCif}`.replace(/[^a-zA-Z0-9_-]/g, '_');
  const timestamp = hoyEspana();
  return `proveedor_${clean}_${timestamp}.${formato}`;
}
