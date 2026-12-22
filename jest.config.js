/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/tests/**/*.test.ts'],
  setupFiles: ['<rootDir>/src/tests/jest.setup.ts'],
  // Cierra el cliente Prisma de cada fichero al acabarlo (ver jest.cerrar-bd.ts).
  setupFilesAfterEnv: ['<rootDir>/src/tests/jest.cerrar-bd.ts'],
  clearMocks: true,
  // Sin forceExit (CAL-16): jest.cerrar-bd.ts cierra Prisma al acabar cada fichero y
  // la suite termina sola. Si vuelve a quedarse colgada, buscar el handle con
  // `npx jest --detectOpenHandles <ficheros>` en vez de taparlo con forceExit.
  // Timeout por test: 30s (las operaciones de BD pueden tardar en CI).
  testTimeout: 30000,
};
