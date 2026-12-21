import { Request } from 'express';
import { badRequest } from './http-errors';

export interface ArchivoSubido {
  buffer: Buffer;
  originalname: string;
  mimetype: string;
}

/** Tipos que leen los extractores de facturas (Claude vision): PDF e imagenes. */
const TIPOS_FACTURA = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/gif']);

export const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const MIME_XLS = 'application/vnd.ms-excel';

/** Extension que corresponde a cada tipo detectado (para la clave al guardar). */
export const EXTENSION_DE_TIPO: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/tiff': 'tif',
  [MIME_XLS]: 'xls',
  [MIME_XLSX]: 'xlsx',
  'application/zip': 'zip',
  'text/plain': 'txt',
};

/**
 * Tipo real de un fichero por la firma de sus primeros bytes (null si no se
 * reconoce): el tipo que declara el cliente no cuenta. Primero las firmas
 * fijas del inicio. Un PDF puede llevar algo de basura antes de %PDF (los
 * visores lo admiten en el primer KB), pero solo si esa basura no tiene '<':
 * asi un HTML con %PDF dentro no pasa por PDF. Un ZIP con la carpeta xl/ es
 * un XLSX; la firma OLE se toma como XLS.
 */
export function detectarTipo(buffer: Buffer): string | null {
  const b = buffer.subarray(0, 12);
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (b.subarray(0, 3).toString('latin1') === 'GIF') return 'image/gif';
  if (b.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 0x2a, 0x00])) || b.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0x00, 0x2a]))) return 'image/tiff';
  if (b.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) return buffer.includes('xl/', 0, 'latin1') ? MIME_XLSX : 'application/zip';
  if (b.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) return MIME_XLS;
  const pdf = buffer.subarray(0, 1024).indexOf('%PDF', 0, 'latin1');
  if (pdf === 0 || (pdf > 0 && !buffer.subarray(0, pdf).includes(0x3c))) return 'application/pdf';
  return null;
}

/**
 * Texto plano (CSV, TXT), que no tiene firma: sin bytes de control (salvo
 * tabulador y saltos de linea) y sin '<' al principio, para no guardar HTML
 * como texto. Admite UTF-8 y Latin-1/Windows-1252 (los CSV de bancos y Excel).
 */
export function esTextoPlano(buffer: Buffer): boolean {
  if (buffer.length === 0) return false;
  for (const c of buffer) {
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d && c !== 0x0c) || c === 0x7f) return false;
  }
  return !buffer.toString('latin1').replace(/^(\xef\xbb\xbf|\ufeff)/, '').trimStart().startsWith('<');
}

/**
 * Tipo real del fichero si esta entre los permitidos; null si no. Lo que se
 * guarda (contentType y extension) debe salir de aqui, no de lo declarado.
 */
export function tipoPermitido(buffer: Buffer, permitidos: readonly string[]): string | null {
  const tipo = detectarTipo(buffer);
  if (tipo) return permitidos.includes(tipo) ? tipo : null;
  return permitidos.includes('text/plain') && esTextoPlano(buffer) ? 'text/plain' : null;
}

/**
 * Normaliza la subida de una factura: multipart (campo 'archivo') o JSON
 * { archivoBase64, nombre, mimeType }. Solo acepta PDF e imagenes, y comprueba
 * el contenido real, no solo el tipo que declara el cliente.
 */
export function leerFacturaSubida(req: Request): ArchivoSubido {
  let archivo: ArchivoSubido | null = null;

  const file = (req as Request & { file?: ArchivoSubido }).file;
  if (file?.buffer?.length) {
    archivo = { buffer: file.buffer, originalname: file.originalname, mimetype: file.mimetype };
  } else {
    const { archivoBase64, nombre, mimeType } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof archivoBase64 === 'string' && archivoBase64.length > 0) {
      const buffer = Buffer.from(archivoBase64.replace(/^data:[^;]+;base64,/, ''), 'base64');
      if (buffer.length === 0) throw badRequest('archivoBase64 no contiene datos validos.');
      archivo = {
        buffer,
        originalname: typeof nombre === 'string' && nombre ? nombre : 'factura.pdf',
        mimetype: typeof mimeType === 'string' && mimeType ? mimeType : 'application/pdf',
      };
    }
  }
  if (!archivo) {
    throw badRequest("No se recibio archivo: usa multipart (campo 'archivo') o JSON { archivoBase64, nombre, mimeType }.");
  }

  const real = detectarTipo(archivo.buffer);
  if (!real || !TIPOS_FACTURA.has(real)) throw badRequest('Solo se admiten facturas en PDF o imagen (JPG, PNG, WEBP).');
  // Se usa el tipo detectado: el declarado por el cliente puede no coincidir.
  return { ...archivo, mimetype: real };
}
