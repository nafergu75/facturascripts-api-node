/**
 * AUT-11: la lista local de contrasenas comunes tiene que ser amplia (unos
 * miles de bases, sin llamadas a servicios de fuera) y la comprobacion seguir
 * siendo rapida e insensible a mayusculas, tildes, simbolos y anos pegados.
 */
import { CONTRASENAS_COMUNES, esContrasenaComun } from '../data/contrasenas-comunes';

describe('contrasenas comunes (AUT-11)', () => {
  it('la lista tiene al menos 1.000 bases y como mucho unas miles', () => {
    expect(CONTRASENAS_COMUNES.size).toBeGreaterThanOrEqual(1000);
    expect(CONTRASENAS_COMUNES.size).toBeLessThanOrEqual(10000);
  });

  it('todas las bases estan ya normalizadas (minusculas, sin simbolos ni cifras en los extremos)', () => {
    for (const base of CONTRASENAS_COMUNES) {
      expect(`${base}:${/^[a-z0-9]+$/.test(base) && !/^\d|\d$/.test(base)}`).toBe(`${base}:true`);
    }
  });

  it('rechaza ejemplos tipicos en castellano e ingles, con anos, mayusculas y simbolos', () => {
    const comunes = [
      'dragonball2024', 'Manchester2024', 'liverpool1234', 'Chocolate2026!', 'mariposa2025',
      'Pikachu12345', 'michael12345', 'Tesoro123456', 'Corazón2026!', 'Realmadrid1902',
      'ATLETICO-1903', 'Valencia-CF-1919', 'Barcelona1899', 'Juventus2026', 'BayernMunich1',
      'asdfghjkl123', 'Zxcvbnm12345', '1q2w3e4r5t6y', 'zaq12wsx2026', 'qweasdzxc123',
      'Contraseña2026', 'contrasenya2026', 'Conta2026!!!', 'Empresa-2026', 'Facturas2026!',
      'iloveyou2026', 'tequieromucho', 'Superman2026', 'harrypotter1', 'Minecraft2026',
      'Fortnite2026', 'Samsung12345', 'Ferrari12345', 'Princesa2026', 'Familia12345',
      'Trustno1-2026', 'P@ssw0rd2026', 'Welcome2026!', 'Changeme2026', 'Football2026',
      'Gestoria2026', 'Hacienda2026', 'Madrid123456', 'Sevillafc1890', 'Benfica12345',
    ];
    for (const c of comunes) expect(`${c} ${esContrasenaComun(c)}`).toBe(`${c} true`);
  });

  it('no rechaza frases o claves aleatorias', () => {
    for (const c of ['k7Qp-v2Lm-x9Rt-h4Wz', 'una-frase-larga-2026', 'mi perro toby come pienso', 'Tren-azul-de-las-nueve', 'gT5#wq9!LmZ2']) {
      expect(`${c} ${esContrasenaComun(c)}`).toBe(`${c} false`);
    }
  });

  it('la comprobacion es rapida (10.000 consultas en menos de 1 s)', () => {
    const inicio = Date.now();
    for (let i = 0; i < 10000; i++) esContrasenaComun(`Frase-distinta-${i}-xyz`);
    expect(Date.now() - inicio).toBeLessThan(1000);
  });
});
