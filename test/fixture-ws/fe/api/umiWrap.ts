import request from '../utils/umiRequest';

const BASE = process.env.NEXT_PUBLIC_API_URL;

export async function createOrderWrapped() {
  return request.post(`${BASE}/orders`, { data: { item: 'x', qty: 1 } });
}
