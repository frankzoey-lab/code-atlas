import { request } from 'umi';
import * as http from '../utils/http';

const BASE = process.env.NEXT_PUBLIC_API_URL;

export async function createOrderUmi() {
  return request.post(`${BASE}/orders`, { data: { item: 'x', qty: 1 }, params: { page: 1 } });
}

export async function createOrderAxiosNamedRequest() {
  return http.request.post(`${BASE}/orders`, { data: 1 });
}
