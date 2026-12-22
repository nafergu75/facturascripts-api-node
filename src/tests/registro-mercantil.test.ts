import { addMonths, avisosFechasCuentas, calcularPlazos, puedeTransicionarCuentas, puedeTransicionarPaquete } from '../domain/registroMercantil.model';
import { crearZip, sha256 } from '../utils/zip';

describe('Registro Mercantil — plazos legales', () => {
  it('legalización = cierre + 4 meses; depósito = cierre + 7 meses (cierre 31/12)', () => {
    const p = calcularPlazos('2026-12-31');
    expect(p.legalizationDeadline).toBe('2027-04-30'); // abril no tiene 31 -> recorte
    expect(p.accountsDepositDeadline).toBe('2027-07-31');
  });

  // ARI-08: formulacion (cierre + 3 meses), aprobacion por la junta (cierre + 6)
  // y deposito = aprobacion + 1 mes; sin fecha de aprobacion, cierre + 7.
  it('ARI-08: cierre 31-12-2026 y aprobación 20-06-2027 da depósito 20-07-2027', () => {
    const p = calcularPlazos('2026-12-31', '2027-06-20');
    expect(p.formulationDeadline).toBe('2027-03-31');
    expect(p.approvalDeadline).toBe('2027-06-30');
    expect(p.legalizationDeadline).toBe('2027-04-30');
    expect(p.accountsDepositDeadline).toBe('2027-07-20');
  });

  it('ARI-08: sin fecha de aprobación el depósito sigue siendo cierre + 7 meses', () => {
    const p = calcularPlazos('2026-12-31', null);
    expect(p.formulationDeadline).toBe('2027-03-31');
    expect(p.approvalDeadline).toBe('2027-06-30');
    expect(p.accountsDepositDeadline).toBe('2027-07-31');
  });

  it('ARI-08: avisa (no bloquea) si la formulación pasa de 3 meses o la aprobación de 6', () => {
    expect(avisosFechasCuentas('2026-12-31', { fechaFormulacion: '2027-03-31', fechaAprobacionJunta: '2027-06-30' })).toEqual([]);
    const avisos = avisosFechasCuentas('2026-12-31', { fechaFormulacion: '2027-04-01', fechaAprobacionJunta: '2027-07-01' });
    expect(avisos).toHaveLength(2);
    expect(avisos[0]).toMatch(/formulación.*3 meses/);
    expect(avisos[1]).toMatch(/junta.*6 meses/);
    expect(avisosFechasCuentas('2026-12-31', { fechaFormulacion: null, fechaAprobacionJunta: null })).toEqual([]);
  });

  it('addMonths recorta a fin de mes y cruza año', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28'); // 2026 no bisiesto
    expect(addMonths('2026-11-30', 4)).toBe('2027-03-30');
    expect(addMonths('2026-06-15', 4)).toBe('2026-10-15');
  });
});

describe('Registro Mercantil — ZIP y hash', () => {
  it('crearZip produce un ZIP válido (firma PK) y sha256 estable', () => {
    const zip = crearZip([
      { name: 'libro-DIARIO.pdf', data: Buffer.from('contenido A') },
      { name: 'libro-ACTAS.pdf', data: Buffer.from('contenido B') },
    ]);
    // Firma local file header: 'PK\x03\x04'
    expect(zip.slice(0, 4).toString('hex')).toBe('504b0304');
    // EOCD al final: 'PK\x05\x06'
    expect(zip.includes(Buffer.from('504b0506', 'hex'))).toBe(true);
    // El hash es determinista para el mismo contenido.
    expect(sha256(zip)).toBe(sha256(crearZip([
      { name: 'libro-DIARIO.pdf', data: Buffer.from('contenido A') },
      { name: 'libro-ACTAS.pdf', data: Buffer.from('contenido B') },
    ])));
    // sha256 hex de 64 chars.
    expect(sha256(zip)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('Registro Mercantil — máquinas de estado', () => {
  it('expediente: CREATED->FILED->ACCEPTED válido; saltos no', () => {
    expect(puedeTransicionarPaquete('CREATED', 'FILED')).toBe(true);
    expect(puedeTransicionarPaquete('FILED', 'ACCEPTED')).toBe(true);
    expect(puedeTransicionarPaquete('CREATED', 'ACCEPTED')).toBe(false);
    expect(puedeTransicionarPaquete('ACCEPTED', 'FILED')).toBe(false);
  });

  it('cuentas: READY->FILED->APROBADO; DEFECTOS permite re-presentar', () => {
    expect(puedeTransicionarCuentas('READY', 'FILED')).toBe(true);
    expect(puedeTransicionarCuentas('FILED', 'APROBADO')).toBe(true);
    expect(puedeTransicionarCuentas('DEFECTOS', 'FILED')).toBe(true);
    expect(puedeTransicionarCuentas('DRAFT', 'FILED')).toBe(false);
  });
});
