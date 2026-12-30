declare module 'node:sqlite' {
  export type SQLInputValue = null | number | bigint | string | Uint8Array | Buffer
  export type SQLOutputValue = null | number | bigint | string | Uint8Array

  export interface StatementSync {
    all(...params: SQLInputValue[]): Record<string, SQLOutputValue>[]
    get(...params: SQLInputValue[]): Record<string, SQLOutputValue> | undefined
    run(...params: SQLInputValue[]): { changes: number | bigint; lastInsertRowid: number | bigint }
    columns(): { name: string; column: string | null; table: string | null; database: string | null; type: string | null }[]
  }

  export interface DatabaseSyncOptions {
    open?: boolean
    readOnly?: boolean
    enableForeignKeyConstraints?: boolean
  }

  export class DatabaseSync {
    constructor(location: string, options?: DatabaseSyncOptions)
    exec(sql: string): void
    prepare(sql: string): StatementSync
    close(): void
  }
}
