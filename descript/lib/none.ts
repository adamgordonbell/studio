/** none.ts — the fields one member of a union does not have, said so that no other member's can be put on it. */
export type None<K extends PropertyKey> = { [P in K]?: undefined };
