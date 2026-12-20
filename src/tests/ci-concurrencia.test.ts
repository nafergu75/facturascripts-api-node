// CFG-10 (revision): el grupo de concurrency del CI no debe borrar ejecuciones de main.
// En un grupo de GitHub solo cabe una ejecucion en marcha y una pendiente; al llegar otra,
// la pendiente se cancela aunque cancel-in-progress sea false. Fuera de los PR el grupo
// tiene que ser unico por commit (github.sha) para que cada push a main tenga resultado.
import { readFileSync } from 'fs';
import { join } from 'path';

describe('CFG-10 concurrency de tests.yml', () => {
  const yml = readFileSync(join(__dirname, '..', '..', '.github', 'workflows', 'tests.yml'), 'utf8');
  const grupo = /^\s*group:\s*(.+?)\s*$/m.exec(yml)?.[1] ?? '';

  it('el grupo es unico por commit fuera de los PR', () => {
    expect(grupo).toContain("github.event_name == 'pull_request'");
    expect(grupo).toContain('github.sha');
  });

  it('solo se cancela la ejecucion anterior en los PR', () => {
    expect(yml).toMatch(/cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/);
  });
});
