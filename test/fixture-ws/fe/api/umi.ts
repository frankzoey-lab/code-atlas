import { request } from 'umi';

const BASE = process.env.NEXT_PUBLIC_API_URL;

export async function createOrderUmi() {
  return request.post(`${BASE}/orders`, { data: { item: 'x', qty: 1 }, params: { page: 1 } });
}
