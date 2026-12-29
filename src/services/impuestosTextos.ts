import { FichaModeloImpuesto } from '../domain/impuestosModulo.model';

/**
 * Fichas explicativas por modelo (texto + advertencias + recomendaciones), como
 * la cabecera informativa de cada modelo en el video de Quipu. Hoy viven en
 * codigo; TODO: moverlas a BD/tabla editable si se quieren personalizar por
 * asesoria.
 */
const FICHAS: Record<string, FichaModeloImpuesto> = {
  '303': {
    modeloCodigo: '303',
    titulo: 'Modelo 303 — Autoliquidacion de IVA',
    textoExplicativo:
      'Declara el IVA repercutido en tus ventas (devengado) y el IVA soportado deducible de tus compras del periodo. El resultado es la diferencia: si es positivo se ingresa; si es negativo puedes compensarlo en periodos siguientes (casilla 78) o pedir devolucion en el 4T.',
    advertencias: [
      'Si editas a mano una casilla que forma parte de una suma (ej. una base del bloque devengado), recalcula TU los totales dependientes: el sistema no lo hace automaticamente.',
      'Pulsar "Recalcular importes" sobrescribe cualquier cambio manual.',
      'Las operaciones intracomunitarias y exportaciones NO devengan IVA aqui: van en las casillas informativas 59/60 (pagina 3).',
    ],
    notasConfiguracion: [
      'NIF e IBAN se toman de la configuracion de la empresa (FacturaScripts + cuentas bancarias).',
      'Recargo de equivalencia: configura las subcuentas 4775xx en reglas contables.',
      'OSS/ventanilla unica: pendiente en la app, el autorrelleno actual no lo incluye.',
    ],
    recomendaciones: [
      'Antes de presentar, exporta el Excel de ingresos y gastos del trimestre y revisa que no falte ni sobre ninguna factura.',
      'Corrige los errores en la factura/ticket origen y vuelve a pulsar "Recalcular importes".',
    ],
  },
  '390': {
    modeloCodigo: '390',
    titulo: 'Modelo 390 — Resumen anual de IVA',
    textoExplicativo:
      'Resumen informativo anual de todas las autoliquidaciones de IVA (303) del ejercicio. No se ingresa nada: debe cuadrar con la suma de los cuatro trimestres.',
    advertencias: ['Si rectificaste algun 303, el 390 debe reflejar los importes definitivos.'],
    notasConfiguracion: ['Exonerados de 390 (SII, arrendadores...) deben marcar la casilla correspondiente en el 4T del 303 (pendiente en la app).'],
    recomendaciones: ['Genera primero los cuatro 303 y comprueba que la suma coincide con el resumen anual.'],
  },
  '347': {
    modeloCodigo: '347',
    titulo: 'Modelo 347 — Operaciones con terceros',
    textoExplicativo:
      'Declaracion informativa anual de clientes y proveedores con los que superaste 3.005,06 EUR (IVA incluido) durante el ejercicio. Se presenta en febrero.',
    advertencias: ['Los importes se declaran desglosados por trimestre ante discrepancias con la otra parte (el desglose trimestral esta pendiente en la app).'],
    notasConfiguracion: ['Los terceros se identifican por NIF: revisa que las fichas de cliente/proveedor tengan cifnif correcto.'],
    recomendaciones: ['Cruza los importes con tus clientes/proveedores antes de presentar para evitar requerimientos.'],
  },
  '349': {
    modeloCodigo: '349',
    titulo: 'Modelo 349 — Operaciones intracomunitarias',
    textoExplicativo:
      'Declaración informativa de las operaciones con empresas de otros países de la UE: E entregas de bienes, S servicios prestados, A compras de bienes e I servicios recibidos. Una línea por operador y clave; los abonos de un periodo anterior van como rectificación de ese periodo. El borrador con las casillas del fichero está en Fiscalidad > Modelo 349.',
    advertencias: [
      'El operador tiene que estar dado de alta en el ROI/VIES: comprueba su NIF-IVA antes de facturar sin IVA.',
      'En las compras, la clave sale del tipo de gasto (compras = A; servicios, alquileres y suministros = I). Se puede cambiar en cada factura.',
    ],
    notasConfiguracion: ['El país (ISO-2) y el NIF-IVA con su prefijo (DE, FR, EL...) de la ficha del cliente o proveedor deciden si la operación va al 349.'],
    recomendaciones: ['Si el 349 sale vacío pero tienes operaciones con la UE, revisa el país y el NIF de las fichas.'],
  },
  '111': {
    modeloCodigo: '111',
    titulo: 'Modelo 111 — Retenciones IRPF',
    textoExplicativo:
      'Ingresa las retenciones de IRPF practicadas en el periodo: nominas de trabajadores (rendimientos del trabajo) y facturas de profesionales con retencion (actividades economicas).',
    advertencias: [
      'Las facturas de profesionales con IRPF alimentan este modelo automaticamente: no las dupliques a mano.',
      'Las nominas cuentan por su fecha de pago: una nomina de diciembre pagada en enero va al 1T del ano siguiente.',
    ],
    notasConfiguracion: ['Las retenciones de compras se leen del campo IRPF de cada factura de proveedor.'],
    recomendaciones: [
      'Antes de presentarlo, cuadra el total con la parte de nóminas y de profesionales de la 4751: las retenciones de alquileres también van a la 4751, pero se ingresan con el 115.',
    ],
  },
  '190': {
    modeloCodigo: '190',
    titulo: 'Modelo 190 — Resumen anual de retenciones',
    textoExplicativo:
      'Resumen anual de las retenciones e ingresos a cuenta del 111: un registro por perceptor (trabajadores, con sus dietas e indemnizaciones exentas, y profesionales). Se presenta del 1 al 31 de enero.',
    advertencias: [
      'Sale de las mismas nominas y facturas que el 111, por fecha de pago: si no cuadra con la suma de los cuatro 111, revisa las nominas en borrador.',
      'El detalle por perceptor y el fichero están en Fiscalidad > Modelo 190 (llevan datos de los trabajadores).',
    ],
    notasConfiguracion: ['Cada trabajador necesita provincia y ano de nacimiento en su ficha; los profesionales, codigo postal.'],
    recomendaciones: ['Antes de presentarlo, entrega a cada trabajador su certificado de retenciones.'],
  },
  '115': {
    modeloCodigo: '115',
    titulo: 'Modelo 115 — Retenciones por alquileres',
    textoExplicativo:
      'Ingresa las retenciones practicadas en los alquileres de inmuebles urbanos (locales, oficinas) que pagas como inquilino.',
    advertencias: [
      'Sale de las facturas de gasto de tipo Alquileres con retención. El resumen anual por arrendador e inmueble es el modelo 180 (Fiscalidad > Modelo 180).',
    ],
    notasConfiguracion: ['El arrendador debe facilitarte su NIF y el porcentaje de retencion vigente (19%).'],
    recomendaciones: ['Cuadra con el resumen anual 180 a fin de ejercicio.'],
  },
  '180': {
    modeloCodigo: '180',
    titulo: 'Modelo 180 — Resumen anual de retenciones por alquileres',
    textoExplicativo:
      'Resumen anual del 115: un registro por arrendador e inmueble con la base, el porcentaje y la retención del año. Se presenta del 1 al 31 de enero y tiene que cuadrar con los cuatro 115.',
    advertencias: [
      'Cada local alquilado necesita su referencia catastral y su dirección completa: se dan de alta en la pantalla del 180.',
      'Un arrendador sin NIF español no va en el 180 (va en el 216/296).',
    ],
    notasConfiguracion: ['El arrendador necesita el código postal o la provincia en su ficha.'],
    recomendaciones: ['Revisa el cuadre con los 115 antes de descargar el fichero.'],
  },
  '202': {
    modeloCodigo: '202',
    titulo: 'Modelo 202 — Pago fraccionado del Impuesto sobre Sociedades',
    textoExplicativo:
      'Pago a cuenta del Impuesto sobre Sociedades en abril (1P), octubre (2P) y diciembre (3P). Con la modalidad de cuota, el 18 % de la cuota del último 200 presentado (en abril, el de dos años antes; en octubre y diciembre, el del año anterior).',
    advertencias: [
      'Si la cifra de negocios pasa de 6 millones, va por la modalidad de base (art. 40.3), que la app todavía no calcula.',
      'Si el 200 se presentó fuera de la app, indica su cuota a mano en la pantalla del 202.',
    ],
    notasConfiguracion: ['El CNAE de la actividad principal (CNAE-2025) se pone en Registro Mercantil > Datos para la memoria.'],
    recomendaciones: ['Si sale a cero no hace falta presentarlo.'],
  },
  '130': {
    modeloCodigo: '130',
    titulo: 'Modelo 130 — Pago fraccionado del IRPF (estimación directa)',
    textoExplicativo:
      'Lo presentan cada trimestre los autónomos en estimación directa: el 20 % del rendimiento neto acumulado desde enero, menos las retenciones soportadas y los pagos de los trimestres anteriores.',
    advertencias: [
      'La app todavía no calcula el 130: rellena sus casillas a mano y guárdalo.',
      'Si más del 70 % de tus ingresos llevan retención, puede que no estés obligado a presentarlo: consúltalo con tu asesor.',
    ],
    notasConfiguracion: [
      'Sale en el calendario cuando la forma jurídica de la empresa es Autónomo. Se cambia en Más > Datos de la empresa (en el menú lateral), que es donde se guarda la forma jurídica.',
    ],
    recomendaciones: ['Revisa los ingresos y gastos del año hasta el final del trimestre antes de rellenarlo.'],
  },
  '200': {
    modeloCodigo: '200',
    titulo: 'Modelo 200 — Impuesto sobre Sociedades',
    textoExplicativo:
      'Liquidacion anual del IS sobre el resultado contable ajustado. Se presenta en los 25 dias siguientes a los 6 meses del cierre (25 de julio para cierre 31/12).',
    advertencias: ['El TXT actual solo cubre la pagina de identificacion: la app aun no genera las paginas de liquidacion, que quedan pendientes de completar en Sociedades WEB.'],
    notasConfiguracion: ['Tipo aplicado: 25%. La app aun no calcula el tipo reducido de microempresas y startups, los ajustes extracontables ni la compensacion de bases imponibles negativas: quedan pendientes de revisar a mano.'],
    recomendaciones: ['Cierra el ejercicio (regularizacion) antes de autorrellenar para que el resultado sea definitivo.'],
  },
};

export function fichaModelo(codigo: string): FichaModeloImpuesto {
  return (
    FICHAS[codigo] ?? {
      modeloCodigo: codigo,
      titulo: `Modelo ${codigo}`,
      textoExplicativo: 'Sin ficha explicativa para este modelo.',
      advertencias: [],
      notasConfiguracion: [],
      recomendaciones: [],
    }
  );
}
