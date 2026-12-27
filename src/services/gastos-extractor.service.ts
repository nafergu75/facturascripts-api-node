/**
 * ============================================================================
 * EXTRACTOR DE GASTOS CON IA (gastos-extractor)
 * ============================================================================
 *
 * Servicio complementario del lector de gastos en el dashboard de Conta API.
 * Recibe imagen/PDF de comprobante de gasto (factura de proveedor, ticket,
 * recibo, etc.) y extrae datos contables usando Claude Opus con vision:
 *
 *  - numeroFactura, proveedor, nifProveedor
 *  - fecha (YYYY-MM-DD)
 *  - conceptoGasto (descripción)
 *  - base, iva, total
 *  - Sugerencia de cuentaContable (grupo 6: 600, 602, 621, 622, 626, 627, 628, 629)
 *  - confianza (0.0-1.0)
 *  - errores (array de validaciones)
 *  - tipoDocumento: 'factura' o, si es una nomina o un recibo de la Seguridad
 *    Social, 'nomina' / 'seguros_sociales'. Esos NO son facturas de gasto: no
 *    llevan cuenta sugerida (antes se convertian en facturas de la 640/642) y
 *    hay que llevarlos a Nominas.
 *
 * La sugerencia de cuenta se basa en el concepto del gasto y SIEMPRE se valida
 * contra `listarCuentasBase()` para NO inventar cuentas.
 * ============================================================================
 */

import Anthropic from '@anthropic-ai/sdk';
import { registrarFalloAnthropic } from '../utils/falloAnthropic';
import { randomUUID as uuid } from 'crypto';
import { badRequest, HttpError } from '../utils/http-errors';
import { validarNifEspanol } from '../utils/nif';
import { prefijoNifIvaUe } from '../domain/tipo-operacion.model';
import { TIPO_GASTO_INFO, tipoGastoDeCuenta, type TipoGasto } from '../domain/factura-gasto.model';
import { listarCuentasBase } from './planContable.service';
import type { DireccionFicha } from './lectura/direccion';
import type { GastoDuplicado, GastoPosibleRepetida } from './lectura/contexto';
import { direccionDeIa, PROPIEDADES_DIRECCION } from './lectura/direccion-ia';
import type { DireccionLeida } from './lectura/tipos';

// ---------------------------------------------------------------------------
// Esquema de salida (contrato con los consumidores)
// ---------------------------------------------------------------------------

export interface GastoExtraido {
  numeroFactura: string | null;
  proveedor: string | null;
  nifProveedor: string | null;
  fecha: string | null; // YYYY-MM-DD
  conceptoGasto: string | null; // "servicios", "arrendamiento", "suministros", etc.
  base: number; // sin IVA
  iva: number;
  total: number; // base + iva - retencion
  /** Porcentaje de IVA leido (21, 10...), o null si no se ve. */
  tipoIva: number | null;
  /** Porcentaje de retencion de IRPF (15, 19...), o null si no lleva. */
  tipoRetencion: number | null;
  /** Importe de la retencion (0 si no lleva). */
  retencion: number;
  /** Moneda de la factura (ISO 4217), o null si no se ve. */
  moneda: string | null;
  cuentaContableBase: string | null; // código de 3 dígitos, ej. "629"
  cuentaContableNombre: string | null; // nombre descriptivo
  /** Tipo de gasto que corresponde a la cuenta sugerida (621 alquiler, 623 profesional, 600 compra; el resto, suministros). */
  tipoGastoSugerido: TipoGasto;
  confianza: number; // 0.0-1.0
  errores: string[];
  /** 'nomina' o 'seguros_sociales': no es una factura; se registra en Nominas. */
  tipoDocumento: TipoDocumentoGasto;
  /**
   * Dirección del proveedor leída en la factura (para la ficha de un proveedor
   * nuevo), con el país en ISO-2 si se sabe con seguridad y `revisar` si el
   * lector la leyó con poca seguridad. Sin ella, null.
   */
  direccionProveedor?: DireccionFicha | null;
}

/** Lo que el controlador anade con los datos de la empresa. */
export interface GastoExtraidoEmpresa extends GastoExtraido {
  /** El proveedor dado de alta con ese NIF, o null. */
  proveedorExistente: { id: string; nombreFiscal: string; nifCif: string } | null;
  /** La factura ya registrada de ese proveedor con ese numero (con lo que coincide y el aviso), o null. */
  duplicada: GastoDuplicado | null;
  /** Sin duplicada: la del mismo proveedor, total a pagar y fecha con otro numero (solo avisa), o null. */
  posibleRepetida: GastoPosibleRepetida | null;
  /**
   * Cuenta de gasto que suele llevar ese proveedor en sus facturas (la mas
   * repetida en sus lineas), para proponerla en cada linea; null si no hay.
   */
  cuentaHabitual: { codigo: string; nombre: string } | null;
}

export type TipoDocumentoGasto = 'factura' | 'nomina' | 'seguros_sociales';

/** Aviso para documentos que no son facturas de gasto. */
export const AVISO_NO_FACTURA: Record<Exclude<TipoDocumentoGasto, 'factura'>, string> = {
  nomina: 'Es una nómina, no una factura de gasto: no se registra aquí. Llévala a Nóminas (importa el Excel de la gestoría o da de alta la nómina).',
  seguros_sociales: 'Es un recibo de la Seguridad Social (seguros sociales), no una factura de gasto: no se registra aquí. Va con las nóminas del mes.',
};

// ---------------------------------------------------------------------------
// Configuración
// ---------------------------------------------------------------------------

const OCR_MODEL = 'claude-opus-4-8';
const anthropicClient = process.env.ANTHROPIC_API_KEY
  ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  : null;

const MIME_IMAGEN = /^image\/(jpeg|png|gif|webp)$/i;

export const MENSAJE_LECTOR_SIN_IA =
  'La lectura con IA no está activada en esta instalación. Registra la factura con Compras → Nueva factura de gasto.';

const PROMPT_EXTRACCION = `Eres un experto en contabilidad española de gastos e impuestos.
Analiza esta imagen de comprobante de gasto (factura, ticket, recibo, etc.)
y extrae los datos con la herramienta "registrar_extraccion_gasto".

REGLAS CLAVE:
1. NÚMERO DE FACTURA: Busca "Factura:", "Invoice:", "Nº", "FV", o números destacados.
2. FECHA: Formatos españoles DD/MM/YYYY, convierte a YYYY-MM-DD.
3. PROVEEDOR: Nombre de quien emite el comprobante.
4. NIF/CIF PROVEEDOR: Patrón español (8 dígitos + letra, o letra + 7 dígitos + letra).
CLIENTE: nombre de a quien va dirigida la factura (el destinatario), si aparece.
DIRECCIÓN DEL PROVEEDOR: cópiala tal como aparece, separada en calle (con número, piso y puerta), código postal, municipio, provincia y país (direccion_proveedor). Si una parte no aparece, omítela: no la deduzcas.
5. CONCEPTO: Tipo de gasto ("arrendamiento", "reparación", "servicios", "suministros", "nómina", "compra", etc.).
6. BASE IMPONIBLE: Cantidad sin impuestos.
7. IVA: Porcentaje y/o cantidad.
8. TOTAL: Total a pagar.
RETENCIÓN: si la factura descuenta IRPF, indica porcentaje y cantidad (retencion_porcentaje y retencion_cantidad); el total a pagar ya la descuenta.
MONEDA: indica la moneda de los importes con su código ISO (EUR, USD, GBP...).
9. TIPO DE DOCUMENTO: si es una NÓMINA (recibo individual de salarios de un trabajador) indica "nomina"; si es un recibo de liquidación de cotizaciones de la Seguridad Social de los trabajadores de la empresa (RLC, TC1, seguros sociales del Régimen General) indica "seguros_sociales". Una factura de una gestoría o asesoría por llevar las nóminas ES una factura ("factura"). La cuota de autónomos (RETA, Régimen Especial de Trabajadores Autónomos) NO es "seguros_sociales": es un "recibo".

Si algo falta o es ilegible, deja null. NO inventes datos.
Formatos: fechas YYYY-MM-DD; importes sin símbolo; NIF sin "ES" ni separadores.`;

const HERRAMIENTA_EXTRACCION: Anthropic.Tool = {
  name: 'registrar_extraccion_gasto',
  description: 'Registra los datos del comprobante de gasto (campos ausentes se omiten).',
  input_schema: {
    type: 'object',
    properties: {
      numero: { type: 'string', description: 'Número de factura/comprobante' },
      fecha: { type: 'string', description: 'Fecha de emisión, YYYY-MM-DD' },
      proveedor: { type: 'string', description: 'Razón social del proveedor' },
      nif_proveedor: { type: 'string', description: 'NIF/CIF del proveedor, sin prefijo ES' },
      cliente: { type: 'string', description: 'Razón social del cliente: a quien va dirigida la factura' },
      direccion_proveedor: {
        type: 'object',
        description: 'Dirección del proveedor separada en sus partes (opcional)',
        properties: PROPIEDADES_DIRECCION,
      },
      concepto: {
        type: 'string',
        description: 'Tipo de gasto: arrendamiento, reparación, servicios, suministros, nómina, compra, publicidad, etc.',
      },
      base: { type: 'number', description: 'Base imponible (sin IVA)' },
      iva_porcentaje: { type: 'number', description: 'Porcentaje de IVA (21, 10, 4, 0, etc.)' },
      iva_cantidad: { type: 'number', description: 'Cantidad de IVA' },
      total: { type: 'number', description: 'Total a pagar (base + IVA - retención)' },
      retencion_porcentaje: { type: 'number', description: 'Porcentaje de retención de IRPF que descuenta la factura (15, 19, 7...)' },
      retencion_cantidad: { type: 'number', description: 'Importe de la retención de IRPF' },
      moneda: { type: 'string', description: 'Moneda de los importes, código ISO 4217 (EUR, USD...)' },
      tipo_documento: {
        type: 'string',
        enum: ['factura', 'ticket', 'recibo', 'nomina', 'seguros_sociales', 'otro'],
        description: 'nomina = recibo de salarios de un trabajador; seguros_sociales = RLC/TC1 de la Seguridad Social; factura/ticket/recibo = gasto de un proveedor.',
      },
    },
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const cadena = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
const numero = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const limpiarNif = (v: unknown): string | null => {
  const s = cadena(v);
  return s ? s.toUpperCase().replace(/^ES/, '').replace(/[.\s-]/g, '') : null;
};
const redondear = (n: number): number => Math.round(n * 100) / 100;

/**
 * NIF del proveedor que no vale: un NIF-IVA de otro pais de la UE no se mira
 * (no es español); el resto, con el validador de toda la app (utils/nif.ts).
 */
function nifInvalido(nif: string | null): boolean {
  if (!nif) return false;
  const prefijo = prefijoNifIvaUe(nif);
  if (prefijo && prefijo.pais !== 'ES') return false;
  return !validarNifEspanol(nif).valido;
}

/**
 * Mapea el concepto de gasto a una cuenta contable del grupo 6.
 * Siempre valida que la cuenta exista en el plan contable.
 * Si no existe o no se puede determinar, retorna 629 (Otros servicios).
 */
export function sugerirCuentaParaGasto(concepto: string | null): { codigo: string; nombre: string } {
  const cuentasDisponibles = listarCuentasBase();
  const cuentasGastos = cuentasDisponibles.filter((c) => c.tipo === 'gasto');

  if (!concepto) {
    const default629 = cuentasGastos.find((c) => c.codigo === '629');
    return {
      codigo: default629?.codigo ?? '629',
      nombre: default629?.nombre ?? 'Otros servicios',
    };
  }

  const conceptoLower = concepto.toLowerCase();

  // Mapeo de conceptos → códigos de cuenta
  const mapeos: Array<{ patrones: string[]; codigo: string }> = [
    { patrones: ['arrendamiento', 'alquiler', 'renta', 'canon'], codigo: '621' },
    { patrones: ['reparación', 'reparaciones', 'mantenimiento', 'conservación', 'arreglo'], codigo: '622' },
    { patrones: ['banco', 'servicio bancario', 'comisión', 'interés'], codigo: '626' },
    { patrones: ['publicidad', 'publicidad y propaganda', 'marketing', 'propaganda', 'relaciones públicas'], codigo: '627' },
    { patrones: ['suministro', 'suministros', 'material', 'materiales', 'electricidad', 'agua', 'gas', 'combustible'], codigo: '628' },
    // Sin 640/642: los sueldos y la Seguridad Social no llegan por factura (ver clasificarDocumentoGasto).
    { patrones: ['compra', 'compras', 'mercancía', 'mercaderías', 'aprovisionamiento'], codigo: '600' },
  ];

  for (const mapeo of mapeos) {
    if (mapeo.patrones.some((p) => conceptoLower.includes(p))) {
      const cuenta = cuentasGastos.find((c) => c.codigo === mapeo.codigo);
      if (cuenta) {
        return { codigo: cuenta.codigo, nombre: cuenta.nombre };
      }
    }
  }

  // Fallback: 629 (Otros servicios)
  const default629 = cuentasGastos.find((c) => c.codigo === '629');
  return {
    codigo: default629?.codigo ?? '629',
    nombre: default629?.nombre ?? 'Otros servicios',
  };
}

/**
 * Tipo de gasto que admite una retencion leida, cuando el sugerido no la
 * admite: el 19 % es la de los alquileres (modelo 115) y el 7 y el 15 %, la de
 * los profesionales (modelo 111). null si ninguno la admite (1 o 2 %, de otras
 * actividades): entonces el formulario la conserva y avisa.
 */
export function tipoGastoParaRetencion(tipoRetencion: number | null | undefined): TipoGasto | null {
  const r = Number(tipoRetencion);
  if (!Number.isFinite(r) || r <= 0) return null;
  if (r === 19) return 'ALQUILER';
  return TIPO_GASTO_INFO.SERVICIO_PROFESIONAL.retenciones.includes(r) ? 'SERVICIO_PROFESIONAL' : null;
}

/**
 * La cuenta sugerida por el concepto, corregida por la retencion: si la
 * factura trae retencion, el tipo de gasto sugerido tiene que admitirla. Una
 * «Asesoramiento fiscal» con IRPF del 15 % no va a la 629 (Suministros, sin
 * retencion, que la perderia) sino a la 623 (Profesionales independientes).
 */
export function sugerirCuentaConRetencion(concepto: string | null, tipoRetencion: number | null | undefined): { codigo: string; nombre: string } {
  const cuenta = sugerirCuentaParaGasto(concepto);
  const r = Number(tipoRetencion);
  if (!Number.isFinite(r) || r <= 0 || TIPO_GASTO_INFO[tipoGastoDeCuenta(cuenta.codigo)].retenciones.includes(r)) return cuenta;
  const tipo = tipoGastoParaRetencion(r);
  if (!tipo) return cuenta;
  const codigo = TIPO_GASTO_INFO[tipo].cuenta;
  const base = listarCuentasBase().find((c) => c.codigo === codigo);
  return { codigo, nombre: base?.nombre ?? TIPO_GASTO_INFO[tipo].texto };
}

/**
 * ¿Factura, nómina o recibo de la Seguridad Social? Manda lo que diga la
 * lectura (tipo_documento). Si no lo dice, solo se toma por nómina un concepto
 * que sea exactamente "nómina"/"salario"/"sueldo" sin IVA: una factura de la
 * gestoría "por gestión de nóminas" lleva IVA y otro concepto.
 */
export function clasificarDocumentoGasto(lectura: { tipo_documento?: string | null; concepto: string | null; iva_cantidad: number | null; iva_porcentaje: number | null }): TipoDocumentoGasto {
  const tipo = (lectura.tipo_documento ?? '').toLowerCase();
  if (tipo === 'nomina') return 'nomina';
  if (tipo === 'seguros_sociales') return 'seguros_sociales';
  if (tipo) return 'factura';
  const concepto = (lectura.concepto ?? '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const sinIva = !lectura.iva_cantidad && !lectura.iva_porcentaje;
  if (sinIva && /^(nomina|nominas|salario|salarios|sueldo|sueldos|recibo de salarios|finiquito)$/.test(concepto)) return 'nomina';
  // La cuota de autonomos (RETA) no son los seguros sociales de los trabajadores.
  if (/\b(autonomos?|reta|regimen especial)\b/.test(concepto)) return 'factura';
  if (sinIva && /^(seguridad social|seguros sociales|cotizaciones|cotizacion|rlc|tc1|recibo de liquidacion de cotizaciones)$/.test(concepto)) return 'seguros_sociales';
  return 'factura';
}

/**
 * Heurísticas fallback para completar datos faltantes cuando Claude no los devuelve.
 */
function aplicarFallbacksHeuristicos(lectura: LecturaClaude, textoExtraido: string): LecturaClaude {
  // Fallback 1: Número de factura
  if (!lectura.numero) {
    const m = textoExtraido.match(/(?:factura|invoice|f|nº)\s*[#:\s]*(\d{6,12})/i);
    if (m) lectura.numero = m[1];
    else {
      const m2 = textoExtraido.match(/\b(\d{6,12})\b/);
      if (m2) lectura.numero = m2[1];
    }
  }

  // Fallback 2: Fecha (formatos españoles DD/MM/YYYY)
  if (!lectura.fecha || !lectura.fecha.match(/^\d{4}-\d{2}-\d{2}$/)) {
    const fechas = textoExtraido.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g);
    if (fechas && fechas.length > 0) {
      const parts = fechas[0]!.split('/');
      if (parts.length === 3) {
        const [d, m, y] = parts;
        const year = parseInt(y!, 10);
        const month = parseInt(m!, 10);
        const day = parseInt(d!, 10);
        if (month >= 1 && month <= 12 && day >= 1 && day <= 31 && year >= 2000 && year <= 2100) {
          lectura.fecha = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        }
      }
    }
  }

  // Fallback 3: NIF/CIF
  if (!lectura.nif_proveedor) {
    const nifs = textoExtraido.match(/\b([A-Z]\d{7}[A-Z0-9]|[0-9]{8}[A-Z])\b/gi);
    if (nifs && nifs.length > 0) {
      lectura.nif_proveedor = nifs[0]!.toUpperCase();
    }
  }

  // Fallback 4: Nombre proveedor (líneas largas que no sean boilerplate)
  if (!lectura.proveedor) {
    const lineas = textoExtraido.split('\n').filter((l) => l.length > 10 && l.length < 100 && l.trim() !== '');
    for (const l of lineas) {
      const cleaned = l.trim();
      if (
        !/^[\d\s,./()-]*$/.test(cleaned) &&
        !/precios|legisl|registro|inscrit|rogamos|condici|pago|banco|iban|factura/i.test(cleaned) &&
        cleaned.length >= 8 &&
        !/^\d{1,2}\/\d{1,2}\/\d{4}/.test(cleaned)
      ) {
        lectura.proveedor = cleaned;
        break;
      }
    }
  }

  // Fallback 5: Base, IVA, Total (si faltan)
  if (lectura.base === null || lectura.base === 0) {
    const baseMatch = textoExtraido.match(/(?:base|subtotal|base\s+imponible|sin\s+iva)\s*[:\s]*([0-9]+(?:[.,][0-9]{2})?)/i);
    if (baseMatch) {
      lectura.base = parseFloat(baseMatch[1].replace(',', '.'));
    }
  }

  if (!lectura.iva_cantidad && lectura.base && lectura.total) {
    lectura.iva_cantidad = lectura.total - lectura.base;
  }

  return lectura;
}

interface LecturaClaude {
  numero: string | null;
  fecha: string | null;
  proveedor: string | null;
  nif_proveedor: string | null;
  /** A quien va la factura (opcional: las lecturas guardadas antes no lo traen). */
  cliente?: string | null;
  /** Direccion del proveedor separada (opcional, como cliente). */
  direccion_proveedor?: DireccionLeida | null;
  concepto: string | null;
  base: number | null;
  iva_porcentaje: number | null;
  iva_cantidad: number | null;
  total: number | null;
  raw_text: string | null;
  tipo_documento?: string | null;
  retencion_porcentaje?: number | null;
  retencion_cantidad?: number | null;
  moneda?: string | null;
}

/**
 * Lee un documento (PDF/imagen) con Claude Opus y vision.
 */
export async function leerDocumentoConClaude(buffer: Buffer, mimeType: string, peticion?: { timeout?: number; maxRetries?: number }): Promise<LecturaClaude> {
  if (!anthropicClient) {
    // Sin la clave de la IA en el servidor. El usuario no puede arreglarlo: se le
    // dice que hacer (503, no 400) y la pantalla enlaza al alta manual.
    throw new HttpError(503, MENSAJE_LECTOR_SIN_IA, { codigo: 'LECTOR_SIN_IA', alternativa: '/dashboard/compras/nueva' });
  }

  const esPdf = /pdf/i.test(mimeType);
  const esImagen = MIME_IMAGEN.test(mimeType);
  if (!esPdf && !esImagen) {
    throw badRequest(`Formato no soportado: ${mimeType}. Usa PDF o imagen (JPG/PNG/WEBP/GIF).`);
  }

  const data = buffer.toString('base64');
  let response: Anthropic.Message;
  try {
    response = await anthropicClient.messages.create({
      model: OCR_MODEL,
      max_tokens: 1024,
      thinking: { type: 'adaptive' },
      messages: [
        {
          role: 'user',
          content: [
            esPdf
              ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }
              : {
                  type: 'image',
                  source: { type: 'base64', media_type: (mimeType.toLowerCase()) as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp', data },
                },
            { type: 'text', text: PROMPT_EXTRACCION },
          ],
        },
      ],
      tools: [HERRAMIENTA_EXTRACCION],
      tool_choice: { type: 'tool', name: 'registrar_extraccion_gasto' },
    }, peticion);
  } catch (err) {
    registrarFalloAnthropic('gasto', err);
    const e = err as { status?: number; error?: { error?: { message?: string } } };
    const detalle = e.error?.error?.message ?? (err instanceof Error ? err.message : String(err));
    if (/credit balance/i.test(detalle)) {
      throw badRequest('El extractor IA no tiene crédito: recarga en console.anthropic.com');
    }
    if (e.status === 401) {
      throw badRequest('La ANTHROPIC_API_KEY no es válida.');
    }
    throw badRequest(`Error del extractor IA: ${detalle}`);
  }

  const toolUse = response.content.find((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
  if (!toolUse) throw badRequest('El extractor IA no pudo leer el documento.');

  const input = toolUse.input as Record<string, unknown>;

  return {
    numero: cadena(input.numero),
    fecha: cadena(input.fecha),
    proveedor: cadena(input.proveedor),
    nif_proveedor: limpiarNif(input.nif_proveedor),
    cliente: cadena(input.cliente),
    direccion_proveedor: direccionDeIa(input.direccion_proveedor),
    concepto: cadena(input.concepto),
    base: numero(input.base) ?? null,
    iva_porcentaje: numero(input.iva_porcentaje) ?? null,
    iva_cantidad: numero(input.iva_cantidad) ?? null,
    total: numero(input.total) ?? null,
    raw_text: null,
    tipo_documento: cadena(input.tipo_documento),
    retencion_porcentaje: numero(input.retencion_porcentaje) ?? null,
    retencion_cantidad: numero(input.retencion_cantidad) ?? null,
    moneda: cadena(input.moneda)?.toUpperCase() ?? null,
  };
}

/**
 * Construye el esquema final de salida GastoExtraido a partir de la lectura de Claude.
 */
function construirGastoExtraido(lectura: LecturaClaude): GastoExtraido {
  const errores: string[] = [];
  let confianza = 0.85; // inicio optimista

  // Base, IVA y retencion
  const base = redondear(lectura.base ?? 0);
  const ivaImporte = redondear(lectura.iva_cantidad ?? 0);
  const total = redondear(lectura.total ?? 0);
  const pctRet = lectura.retencion_porcentaje ?? null;
  const retencion = redondear(lectura.retencion_cantidad ?? (pctRet && base ? (base * pctRet) / 100 : 0));
  const tipoRetencion = pctRet ?? (retencion > 0 && base > 0 ? Math.round((retencion / base) * 100) : null);

  // Validaciones
  if (!lectura.numero) {
    errores.push('Número de factura no detectado');
    confianza -= 0.1;
  }
  if (!lectura.fecha) {
    errores.push('Fecha no detectada');
    confianza -= 0.15;
  }
  if (!lectura.proveedor) {
    errores.push('Nombre del proveedor no detectado');
    confianza -= 0.1;
  }

  if (lectura.nif_proveedor && nifInvalido(lectura.nif_proveedor)) {
    errores.push(`NIF/CIF inválido: ${lectura.nif_proveedor}`);
    confianza -= 0.05;
  }

  if (base === 0 && total === 0) {
    errores.push('Base e importe total no se pudieron detectar');
    confianza -= 0.2;
  }

  // Validar que total cuadre con base + iva - retencion
  if (base > 0 && total > 0) {
    const calculado = redondear(base + ivaImporte - retencion);
    if (Math.abs(calculado - total) > 0.01) {
      const conRet = retencion > 0 ? ` - retención (${retencion})` : '';
      errores.push(`Total no cuadra: base (${base}) + IVA (${ivaImporte})${conRet} = ${calculado}, pero documento dice ${total}`);
      confianza -= 0.1;
    }
  }

  // Facturas en otra moneda: aun no se registran.
  const moneda = lectura.moneda ? lectura.moneda.trim().toUpperCase() : null;
  if (moneda && moneda !== 'EUR') {
    errores.push(`La factura está en ${moneda}: las facturas de gasto en otra moneda aún no se pueden registrar. Pasa los importes a euros antes de confirmar.`);
    confianza -= 0.1;
  }

  // Una nomina o un recibo de la Seguridad Social no es una factura: sin cuenta y con aviso.
  const tipoDocumento = clasificarDocumentoGasto(lectura);
  if (tipoDocumento !== 'factura') errores.unshift(AVISO_NO_FACTURA[tipoDocumento]);

  // Sugerir cuenta
  const cuenta = tipoDocumento === 'factura' ? sugerirCuentaConRetencion(lectura.concepto, tipoRetencion) : null;

  confianza = Math.max(Math.min(confianza, 1.0), 0.0);

  return {
    numeroFactura: lectura.numero,
    proveedor: lectura.proveedor,
    nifProveedor: lectura.nif_proveedor,
    fecha: lectura.fecha,
    conceptoGasto: lectura.concepto,
    base,
    iva: ivaImporte,
    total,
    tipoIva: lectura.iva_porcentaje ?? null,
    tipoRetencion,
    retencion,
    moneda,
    cuentaContableBase: cuenta?.codigo ?? null,
    cuentaContableNombre: cuenta?.nombre ?? null,
    tipoGastoSugerido: tipoGastoDeCuenta(cuenta?.codigo),
    confianza,
    errores,
    tipoDocumento,
    // El extractor clásico no separa la dirección del proveedor.
    direccionProveedor: null,
  };
}

/** Solo para los tests: construye la salida a partir de una lectura ya hecha. */
export const _construirGastoExtraido = construirGastoExtraido;
export type { LecturaClaude };

// ---------------------------------------------------------------------------
// Servicio público
// ---------------------------------------------------------------------------

export const gastosExtractorService = {
  /**
   * Extrae datos de un comprobante de gasto (PDF/imagen) usando Claude Opus.
   * Retorna GastoExtraido con todos los datos y sugerencia de cuenta contable.
   */
  async extraer(
    archivo: { buffer: Buffer; originalname: string; mimetype: string },
  ): Promise<GastoExtraido> {
    const lectura = await leerDocumentoConClaude(archivo.buffer, archivo.mimetype);
    const lectraConFallbacks = aplicarFallbacksHeuristicos(lectura, ''); // raw_text vacío por ahora
    const gasto = construirGastoExtraido(lectraConFallbacks);
    return gasto;
  },
};
