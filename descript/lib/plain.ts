/**
 * plain.ts — a value out of the document being edited, as plain data.
 *
 *   in      any value, perhaps part of an immer draft
 *   out     the same data with no draft around it, as it is NOW: edits already made are in it
 *
 * Reading tens of thousands of words through a draft's proxies costs most of an edit. A part no
 * edit has touched comes back as the object it started as, without a copy.
 */
import { current, isDraft } from "immer";

export const plainOf = <T>(value: T): T => (isDraft(value) ? (current(value as object) as T) : value);
