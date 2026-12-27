/**
 * B8-IMP-10 (E5-H9): el resumen del script de migracion decia «MIGRACION
 * aplicada.» aunque hubiera errores. Con errores, la primera linea lo dice;
 * sin errores el texto no cambia (lo comparan las pruebas con base de datos).
 * Sin base de datos: solo el texto de resumenMigracionEmpleados.
 */
jest.mock('../services/rotacionClave.service', () => ({ contextoEmpleadoRotacion: (c: string, campo: string) => `${c}:${campo}` }));

import { describe, it, expect } from '@jest/globals';
import { resumenMigracionEmpleados, type ResultadoMigracionEmpleados } from '../services/nominas/migrarCifradoEmpleados';

const base: ResultadoMigracionEmpleados = { simulado: false, revisados: 8, registrosCambiados: 8, nafCifrados: 5, discapacidadesCifradas: 4, errores: [], porEmpresa: {} };
const ERROR = { id: 'emp-1', motivo: 'cambio mientras se migraba: volver a ejecutar' };

describe('B8-IMP-10: primera linea del resumen de la migracion de empleados', () => {
  it('sin errores: el texto de siempre', () => {
    expect(resumenMigracionEmpleados(base)).toBe(
      'MIGRACION aplicada.\n  Trabajadores con datos en claro: 8.\n  Trabajadores cambiados: 8 (NAF cifrados 5; discapacidades cifradas 4).\n',
    );
  });

  it('sin errores y sin nada que cambiar: tambien el de siempre', () => {
    expect(resumenMigracionEmpleados({ ...base, revisados: 0, registrosCambiados: 0, nafCifrados: 0, discapacidadesCifradas: 0 })).toBe(
      'MIGRACION aplicada.\n  Trabajadores con datos en claro: 0.\n  Trabajadores cambiados: 0 (NAF cifrados 0; discapacidades cifradas 0).\n',
    );
  });

  it('con errores: no dice «aplicada», dice que hay errores y que se vuelva a lanzar', () => {
    const texto = resumenMigracionEmpleados({ ...base, registrosCambiados: 7, errores: [ERROR] });
    expect(texto.split('\n')[0]).toBe('MIGRACION con errores: revisa las lineas ERROR y vuelve a lanzarla.');
    expect(texto).not.toContain('MIGRACION aplicada.');
    // El resto del resumen sigue igual.
    expect(texto).toContain('  Trabajadores con datos en claro: 8.\n');
    expect(texto).toContain('  Trabajadores cambiados: 7 (NAF cifrados 5; discapacidades cifradas 4).\n');
    expect(texto).toContain('  ERROR Empleado emp-1: cambio mientras se migraba: volver a ejecutar.\n');
  });

  it('simulacion: sigue diciendo que no se ha escrito nada, con o sin errores', () => {
    expect(resumenMigracionEmpleados({ ...base, simulado: true }).split('\n')[0]).toBe('SIMULACION (no se ha escrito nada).');
    const conErrores = resumenMigracionEmpleados({ ...base, simulado: true, errores: [ERROR] });
    expect(conErrores.split('\n')[0]).toBe('SIMULACION (no se ha escrito nada).');
    expect(conErrores).toContain('  ERROR Empleado emp-1: ');
  });
});
