// Schema lookup for tables referencing users(id), used when moving an entry's rows on join (keyholes.ts).
import { type Db, all } from "./db.ts";

/** users(id) を持つ全ての列。表の定義から引くので、後から足した表も漏れない。 */
export function userColumns(db: Db): [table: string, column: string][] {
  const found = new Map<string, [string, string]>();
  for (const { name } of all<{ name: string }>(db, "select name from sqlite_master where type = 'table' and name not like 'sqlite_%'")) {
    for (const column of all<{ name: string }>(db, `select name from pragma_table_info('${name}')`)) {
      if (column.name === "user_id" || column.name === "link_user_id") found.set(`${name}.${column.name}`, [name, column.name]);
    }
    for (const fk of all<{ from: string; table: string }>(db, `select "from", "table" from pragma_foreign_key_list('${name}')`)) {
      if (fk.table === "users") found.set(`${name}.${fk.from}`, [name, fk.from]);
    }
  }
  found.delete("users.id");
  return [...found.values()];
}
