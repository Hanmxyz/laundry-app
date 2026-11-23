/**
 * Shared type aliases used across all modules. Types only — no runtime code and
 * no Prisma import, so a usecase can depend on this file freely.
 */

/** Anything JSON.stringify can produce. */
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = Record<string, JsonValue>;

/** Primary key of every entity in this API. */
export type Id = number;

export type Nullable<T> = T | null;

export type SortDirection = 'asc' | 'desc';

/**
 * Effective branch scope resolved from the session (never from the client).
 * `null` means "no branch filter" and is only ever produced for a central-office
 * (`scope_type = ALL`) user in the consolidated view.
 */
export interface ScopeFilter {
  branchId?: number | null;
}

/** CRUD action checked against the RBAC menu grants. */
export type MenuAction = 'create' | 'read' | 'update' | 'delete';

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};
