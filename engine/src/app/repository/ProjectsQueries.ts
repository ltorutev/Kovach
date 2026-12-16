import type { Pool } from 'pg';

export async function projectExists(pool: Pool, projectId: string): Promise<boolean> {
  const { rows } = await pool.query<{ found: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM projects WHERE id = $1) AS found',
    [projectId],
  );
  return rows[0]?.found === true;
}
