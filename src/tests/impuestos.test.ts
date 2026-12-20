import { agregar303, agregar347, agregar349, agregar390, avisoFueraUeSinCuota, clasificarCompra, recuperadaIso2 } from '../services/impuestosCalculo.service';
import { FacturaFiscal, PeriodoFiscal } from '../domain/impuestos.model';

const segundoTrimestre: PeriodoFiscal = {
  ejercicio: 2026,
  periodo: '2T',
  tipo: 'trimestral',
  fechaInicio: '2026-04-01',
  fechaFin: '2026-06-30',
};

const facturas: FacturaFiscal[] = [
  { idFactura: 'V1', tipo: 'venta', cifnif: 'A11111111', nombreTercero: 'Cliente Uno', fecha: '2026-06-10', operacion: 'interior', lineas: [{ tipoIva: 21, base: 1000, cuota: 210 }] },
  { idFactura: 'C1', tipo: 'compra', cifnif: 'B22222222', nombreTercero: 'Prov Uno', fecha: '2026-05-01', operacion: 'interior', lineas: [{ tipoIva: 21, base: 400, cuota: 84 }] },
  { idFactura: 'V2', tipo: 'venta', cifnif: 'A11111111', nombreTercero: 'Cliente Uno', fecha: '2026-01-10', operacion: 'interior', lineas: [{ tipoIva: 21, base: 5000, cuota: 1050 }] },
  { idFactura: 'V3', tipo: 'venta', cifnif: 'FR33333333', nombreTercero: 'Client FR', fecha: '2026-05-20', operacion: 'intracomunitaria', lineas: [{ tipoIva: 0, base: 2000, cuota: 0 }] },
];

describe('Modelo 303 (IVA trimestral)', () => {
  it('devengado (ventas interiores 2T) - deducible (compras 2T) = resultado', () => {
    const m = agregar303(facturas, segundoTrimestre);
    expect(m.totalCuotaDevengada).toBe(210); // V1 (V2 es de enero -> fuera; V3 intracom -> no interior)
    expect(m.totalCuotaDeducible).toBe(84); // C1
    expect(m.resultado).toBe(126);
    expect(m.casillas['71_resultado']).toBe(126);
  });
});

describe('compra con una parte exenta (al 0 %, sin cuota)', () => {
  // 100 al 21 % y 400 exentos (seguro, tasas...): solo los 100 son base de cuotas deducibles.
  const mixta: FacturaFiscal[] = [
    { idFactura: 'C2', tipo: 'compra', cifnif: 'B44444444', nombreTercero: 'Gestoria', fecha: '2026-05-15', operacion: 'interior', lineas: [{ tipoIva: 21, base: 100, cuota: 21 }, { tipoIva: 0, base: 400, cuota: 0 }] },
  ];

  it('303: [28] es la base de la parte con IVA, no la de la exenta', () => {
    const m = agregar303(mixta, segundoTrimestre);
    expect(m.casillas['28_base_deducible']).toBe(100);
    expect(m.casillas['29_cuota_deducible']).toBe(21);
    expect(m.ivaDeducible).toEqual([{ tipo: 21, base: 100, cuota: 21 }]);
    expect(m.totalBaseDeducible).toBe(100);
    // Las casillas del diseño 2026 (las que van al fichero) siguen el mismo criterio.
    expect(m.casillasOficiales?.['28']).toBe(100);
    expect(m.casillasOficiales?.['29']).toBe(21);
  });

  it('390: el deducible no lleva una fila al 0 %', () => {
    const m = agregar390(mixta, 2026);
    expect(m.resumenDeducible).toEqual([{ tipo: 21, base: 100, cuota: 21 }]);
    expect(m.totalCuotaDeducible).toBe(21);
  });
});

describe('Modelo 347 (operaciones con terceros > 3.005,06 anual)', () => {
  it('incluye al cliente que supera el umbral y excluye al que no', () => {
    const m = agregar347(facturas, 2026);
    // Cliente A1: 6.000 de base + 21 % de IVA = 7.260 (el 347 va con IVA
    // incluido; antes se declaraba solo la base). Proveedor B2: 400 (excluido).
    const cliente = m.operaciones.find((o) => o.cifnif === 'A11111111');
    expect(cliente?.baseAnual).toBe(7260);
    expect(m.operaciones.find((o) => o.cifnif === 'B22222222')).toBeUndefined();
  });

  it('suma todas las facturas del año del mismo tercero y solo declara lo que SUPERA 3.005,06', () => {
    const f = (id: string, cifnif: string, base: number, operacion: 'interior' | 'intracomunitaria' = 'interior') => ({
      idFactura: id, tipo: 'venta' as const, cifnif, nombreTercero: cifnif, fecha: '2026-03-01', operacion,
      lineas: [{ tipoIva: 21, base, cuota: Math.round(base * 21) / 100 }],
    });
    const m = agregar347(
      [
        // Tres facturas de 2.000 € con IVA: ninguna supera el umbral, la suma si.
        f('1', 'B1', 1652.89), f('2', 'B1', 1652.89), f('3', 'B1', 1652.89),
        // Justo 3.005,06 con IVA: no se declara.
        f('4', 'B2', 2483.52),
        // Cliente de otro pais de la UE: va en el 349, no en el 347.
        f('5', 'FR1', 10000, 'intracomunitaria'),
      ],
      2026,
    );
    expect(m.operaciones.map((o) => [o.cifnif, o.baseAnual])).toEqual([['B1', 6000]]);
  });
});

describe('Modelo 349 (operaciones intracomunitarias)', () => {
  it('recoge la entrega intracomunitaria del periodo', () => {
    const m = agregar349(facturas, segundoTrimestre);
    expect(m.operaciones).toHaveLength(1);
    expect(m.operaciones[0]).toMatchObject({ cifnif: 'FR33333333', clave: 'E', base: 2000 });
    expect(m.totalBase).toBe(2000);
  });
});

describe('clasificación de las compras por el país del proveedor', () => {
  it('desde 2027, como en el 349: país ISO-2 de la ficha o prefijo del NIF-IVA', () => {
    expect(clasificarCompra('2027-03-01', 'IT', 'IT12345678901')).toBe('intracomunitaria');
    expect(clasificarCompra('2027-03-01', 'ITA', '12345678901')).toBe('intracomunitaria');
    expect(clasificarCompra('2027-03-01', null, 'PT123456789')).toBe('intracomunitaria');
    expect(clasificarCompra('2027-03-01', 'ES', 'B12345678')).toBe('interior');
    expect(clasificarCompra('2027-03-01', 'US', '12-3456789')).toBe('exportacion');
  });

  it('antes de 2027, la de siempre salvo el país UE en dos letras (FIS-05)', () => {
    expect(clasificarCompra('2026-12-31', 'IT', 'IT12345678901')).toBe('intracomunitaria');
    expect(clasificarCompra('2026-11-15', 'DE', 'DE123456789')).toBe('intracomunitaria');
    expect(clasificarCompra('2026-11-15', 'EL', 'EL123456789')).toBe('intracomunitaria');
    expect(clasificarCompra('2026-11-15', 'de', null)).toBe('intracomunitaria');
    // El resto de la tabla antigua no cambia.
    expect(clasificarCompra('2026-12-31', 'ITA', '12345678901')).toBe('intracomunitaria');
    expect(clasificarCompra('2026-11-15', 'ES', 'DE123456789')).toBe('interior');
    expect(clasificarCompra('2026-11-15', null, 'XI123456789')).toBe('intracomunitaria');
    expect(clasificarCompra('2026-11-15', 'XI', 'XI123456789')).toBe('exportacion');
    expect(clasificarCompra('2026-11-15', 'GB', 'GB123456789')).toBe('exportacion');
    expect(clasificarCompra('2026-11-15', 'US', '12-3456789')).toBe('exportacion');
  });

  it('recuperadaIso2: solo la compra que la tabla antigua dejaba fuera (FIS-05)', () => {
    expect(recuperadaIso2('2026-11-15', 'DE', 'DE123456789')).toBe(true);
    expect(recuperadaIso2('2026-11-15', 'DEU', 'DE123456789')).toBe(false);
    expect(recuperadaIso2('2026-11-15', null, 'DE123456789')).toBe(false);
    expect(recuperadaIso2('2026-11-15', 'US', '1')).toBe(false);
    expect(recuperadaIso2('2027-02-10', 'DE', 'DE123456789')).toBe(false);
  });
});

describe('aviso de compras de fuera de la UE sin IVA', () => {
  it('el aviso de compras de fuera de la UE remite al alta de DUA (VFIS-N1)', () => {
    const t = avisoFueraUeSinCuota(100000);
    expect(t).toMatch(/Importación \(DUA\)/);
    expect(t).toMatch(/\[32\]\/\[33\]/);
    expect(t).not.toMatch(/regístralo como gasto con su cuota/);
  });
});
