export interface OrderView { id: string; total: number; items: string[]; note?: string }
export type OrderRow = { id: string; total: number; items: string[]; note?: number };
export interface OrderSummary { id: string; total: number; items: string[]; note: string; status: string }

export interface BaseEntity { id: string; createdAt: string; updatedAt: string; deletedAt?: string }
export interface Post extends BaseEntity { title: string }
export type PostCopy = { id: string; createdAt: string; updatedAt: string; deletedAt?: string; title: string };

export interface Tiny { id: string; total: number }
export interface TinyToo { id: string; total: number }

export interface Audited { id: string; createdAt: string; updatedAt: string; createdBy: string; updatedBy: string; version: number; tenant: string; deleted: boolean }
export interface Invoice extends Audited { amount: number }
export interface Shipment extends Audited { carrier: string }
