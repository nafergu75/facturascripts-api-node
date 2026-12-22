/**
 * Modulo "Impuestos" estilo Quipu: calendario de modelos tributarios con estados
 * (vigente=verde / expirado=naranja / omitido / presentado), autorrelleno desde
 * la contabilidad y edicion manual de casillas.
 *
 * NOTA: companyId es STRING en toda la API (req.companyId), aunque el prompt lo
 * describiera como number; se mantiene string por coherencia.
 */
export type EstadoModeloImpuesto = 'vigente' | 'expirado' | 'omitido' | 'presentado';

export interface ModeloImpuestoResumen {
  id: string;
  companyId: string;
  codigo: string; // '303', '390', '347', '349', '111', '115', '130', '190', '200'
  descripcion: string;
  ejercicio: number;
  periodo: string; // '1T'..'4T' | '01'..'12' | '0A'
  /** Periodo legible estilo Quipu, ej. '2026Q1' o '2026'. */
  periodoEtiqueta: string;
  estado: EstadoModeloImpuesto;
  /** Fecha limite de presentacion (yyyy-mm-dd). */
  fechaVencimiento: string;
  /**
   * Ultimo dia para domiciliar el pago (yyyy-mm-dd), solo en los modelos con
   * pago y si la fecha es segura (FIS-18, plazoDomiciliacion).
   */
  fechaDomiciliacion?: string;
  /** Si aun no ha vencido: dias que quedan (modelo "verde"). */
  diasHastaVencimiento?: number;
  /** Si ya ha vencido: dias transcurridos (modelo "naranja"). */
  diasDesdeVencimiento?: number;
  /** Si hay casillas guardadas (borrador autorrelleno o manual). */
  tieneBorrador: boolean;
  /** Si al marcarlo como presentado fuera de la app se adjuntó el justificante en PDF (ARI-11). */
  tieneJustificante?: boolean;
  /** fuera-app: marcado como presentado fuera de la app (gestoría, sede...), sin historial. */
  origen?: 'autorrelleno' | 'manual-mixto' | 'fuera-app';
  /** true: la app no lo calcula (hoy, el 130): se rellena a mano. */
  rellenoManual?: boolean;
}

/** Texto explicativo del modelo (como la cabecera informativa del video). */
export interface FichaModeloImpuesto {
  modeloCodigo: string;
  titulo: string;
  textoExplicativo: string;
  advertencias: string[];
  notasConfiguracion: string[];
  recomendaciones: string[];
}

export interface ModeloImpuestoDetalle {
  resumen: ModeloImpuestoResumen;
  ficha: FichaModeloImpuesto;
  /** Casillas del modelo: '01', '03', 'config_nif', 'config_iban'... */
  casillas: Record<string, number | string | null>;
  /**
   * 'autorrelleno'  -> tal cual lo calculo el sistema (se guarda automaticamente).
   * 'manual-mixto'  -> el usuario edito casillas; NO se recalculan los totales
   *                    dependientes (debe hacerlo a mano, como en el video).
   */
  origen: 'autorrelleno' | 'manual-mixto';
}
