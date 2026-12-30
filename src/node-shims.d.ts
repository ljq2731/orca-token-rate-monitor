// Minimal Node built-in declarations for trusted-worker type checking without @types/node.

declare module 'node:fs' {
  export interface Stats {
    mtimeMs: number
    size: number
    isDirectory(): boolean
    isFile(): boolean
  }
  export interface Dirent {
    name: string
    isDirectory(): boolean
    isFile(): boolean
  }
  export function existsSync(path: string): boolean
  export function statSync(path: string): Stats
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function readdirSync(path: string, options: { withFileTypes: true }): Dirent[]
  export function readdirSync(path: string): string[]
}

declare module 'node:path' {
  export function join(...paths: string[]): string
  export function basename(path: string, suffix?: string): string
  export function normalize(path: string): string
}

declare module 'node:os' {
  export function homedir(): string
  export function platform(): string
}

declare module 'node:process' {
  export const env: Record<string, string | undefined>
}

declare module 'node:sqlite' {
  export interface StatementSync {
    all(...params: unknown[]): Record<string, unknown>[]
    get(...params: unknown[]): Record<string, unknown> | undefined
  }
  export class DatabaseSync {
    constructor(location: string, options?: { readOnly?: boolean; open?: boolean })
    prepare(sql: string): StatementSync
    close(): void
  }
}

declare module 'bun:sqlite' {
  export interface Statement {
    all(...params: unknown[]): Record<string, unknown>[]
    get(...params: unknown[]): Record<string, unknown> | undefined
  }
  export class Database {
    constructor(location: string, options?: { readonly?: boolean; create?: boolean })
    query(sql: string): Statement
    close(): void
  }
}
